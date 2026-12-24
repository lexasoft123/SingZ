//! Private, independent copies for the ordinary player source-import path.
//! Every method runs on the downloads worker.
use anyhow::Result;
#[cfg(target_os = "macos")]
use anyhow::{Context, ensure};
use downloads_core::{ReadyFile, site::Cancellation};
use std::path::Path;
#[cfg(target_os = "macos")]
use std::path::PathBuf;

#[cfg(target_os = "macos")]
use std::{
    ffi::{CStr, OsStr},
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        },
    },
};

#[cfg(target_os = "macos")]
struct CopyDirectory {
    path: PathBuf,
    _lease: crate::file_lease::Lease,
}
#[cfg(target_os = "macos")]
impl Drop for CopyDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

pub(super) struct Copies {
    #[cfg(target_os = "macos")]
    root: PathBuf,
    #[cfg(target_os = "macos")]
    owned: Vec<CopyDirectory>,
}

impl Copies {
    pub(super) fn new(config: &Path) -> Self {
        #[cfg(not(target_os = "macos"))]
        let _ = config;
        #[cfg(target_os = "macos")]
        let root = config.join("torrent-imports");
        #[cfg(target_os = "macos")]
        if let Ok(entries) = check_private(&root).and_then(|_| Ok(fs::read_dir(&root)?)) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let path = entry.path();
                if name.to_str().is_some_and(|id| {
                    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
                }) && check_private(&path).is_ok()
                {
                    // A directory can outlive a crash, but a second instance
                    // may also still have its own import open in the player.
                    if let Ok(lease) = lease(&path) {
                        drop(CopyDirectory {
                            path,
                            _lease: lease,
                        });
                    }
                }
            }
        }
        Self {
            #[cfg(target_os = "macos")]
            root,
            #[cfg(target_os = "macos")]
            owned: Vec::new(),
        }
    }

    #[cfg(not(target_os = "macos"))]
    pub(super) fn copy(&mut self, _ready: ReadyFile, _cancel: &Cancellation) -> Result<ReadyFile> {
        anyhow::bail!("Downloads import is unavailable on this platform")
    }

    #[cfg(target_os = "macos")]
    pub(super) fn copy(&mut self, ready: ReadyFile, cancel: &Cancellation) -> Result<ReadyFile> {
        ensure!(!cancel.cancelled(), "Cancelled downloads import");
        ensure!(
            Path::new(&ready.name).file_name() == Some(OsStr::new(&ready.name)),
            "Invalid download name"
        );
        let input = secure_open(&ready.path)?;
        let original = input.metadata()?;
        ensure!(
            original.is_file() && original.len() == ready.size,
            "Download changed before import"
        );
        create_private(&self.root)?;
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes)
            .map_err(|_| anyhow::anyhow!("Could not allocate downloads import ID"))?;
        let path = self
            .root
            .join(format!("{:032x}", u128::from_ne_bytes(bytes)));
        DirBuilder::new().mode(0o700).create(&path)?;
        let _lease = match lease(&path) {
            Ok(lease) => lease,
            Err(error) => {
                let _ = fs::remove_dir_all(&path);
                return Err(error);
            }
        };
        let directory = CopyDirectory { path, _lease };
        let path = directory.path.join(&ready.name);
        let output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        copy_exact(input, &output, &original, cancel)?;
        output.sync_all()?;
        self.owned.push(directory);
        Ok(ReadyFile { path, ..ready })
    }
}

#[cfg(target_os = "macos")]
fn check_private(directory: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(directory)?;
    ensure!(
        meta.is_dir() && meta.mode() & 0o077 == 0 && meta.uid() == unsafe { libc::geteuid() },
        "Unsafe downloads import directory"
    );
    Ok(())
}

#[cfg(target_os = "macos")]
fn create_private(directory: &Path) -> Result<()> {
    if let Err(error) = DirBuilder::new().mode(0o700).create(directory)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    check_private(directory)
}

#[cfg(target_os = "macos")]
fn lease(directory: &Path) -> Result<crate::file_lease::Lease> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join("owner.lock"))?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.nlink() == 1 && meta.uid() == unsafe { libc::geteuid() },
        "Unsafe downloads import lease"
    );
    Ok(crate::file_lease::Lease::acquire(file)?)
}

#[cfg(target_os = "macos")]
fn secure_open(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let mut buffer = [0 as libc::c_char; libc::PATH_MAX as usize];
    let result = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPATH, buffer.as_mut_ptr()) };
    if result < 0 {
        return Err(io::Error::last_os_error()).context("Could not check the download descriptor");
    }
    // The engine client already gave us a canonical path inside its root.
    let actual = unsafe { CStr::from_ptr(buffer.as_ptr()) };
    ensure!(
        Path::new(OsStr::from_bytes(actual.to_bytes())) == path,
        "Download path changed before import"
    );
    Ok(file)
}

#[cfg(target_os = "macos")]
fn copy_exact(
    mut input: File,
    mut output: &File,
    original: &fs::Metadata,
    cancel: &Cancellation,
) -> Result<()> {
    let mut bytes = vec![0; 1024 * 1024];
    let mut remaining = original.len();
    while remaining > 0 {
        ensure!(!cancel.cancelled(), "Cancelled downloads import");
        let read = remaining.min(bytes.len() as u64) as usize;
        input.read_exact(&mut bytes[..read])?;
        output.write_all(&bytes[..read])?;
        remaining -= read as u64;
    }
    let after = input.metadata()?;
    ensure!(
        original.len() == after.len()
            && original.modified()? == after.modified()?
            && original.ctime() == after.ctime()
            && original.ctime_nsec() == after.ctime_nsec(),
        "Download changed during import"
    );
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn copies_and_cleans_up_without_mutating_the_ready_original() {
        let path =
            std::env::temp_dir().join(format!("singz-downloads-copy-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let path = path.canonicalize().unwrap();
        let ready = path.join("retained.wav");
        fs::write(&ready, b"fixture sound").unwrap();
        let original = fs::metadata(&ready).unwrap().modified().unwrap();
        let mut copies = Copies::new(&path);
        let output = copies
            .copy(
                ReadyFile {
                    path: ready.clone(),
                    size: 13,
                    name: "retained.wav".into(),
                },
                &Cancellation::default(),
            )
            .unwrap();
        assert_ne!(output.path, ready);
        assert_eq!(fs::read(&output.path).unwrap(), b"fixture sound");
        drop(Copies::new(&path));
        assert!(
            output.path.is_file(),
            "another app cannot delete the active import"
        );
        drop(copies);
        assert!(!output.path.exists());
        assert_eq!(fs::read(&ready).unwrap(), b"fixture sound");
        assert_eq!(fs::metadata(&ready).unwrap().modified().unwrap(), original);
        fs::remove_dir_all(path).unwrap();
    }
}
