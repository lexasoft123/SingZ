//! One-time, read-only adoption of the Electron download queue. The engine is
//! the sole queue reader and validates a private staged copy before publication.
use anyhow::{Context, Result, ensure};
use downloads_core::{ChildRegistration, DownloadState, EngineClient};
use serde::{Deserialize, Serialize};
use std::{
    ffi::{CStr, CString, OsStr},
    fs::{self, DirBuilder, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{
            ffi::OsStrExt,
            fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
        },
    },
    path::{Path, PathBuf},
    process::{Child, ExitStatus},
};

const QUEUE: &str = "queue.bencode";
const RECEIPT: &str = "handover-receipt.json";
const DOWNLOADS: &str = "torrent-downloads";
const WORK: &str = ".torrent-handover-work";
const STAGE_PREFIX: &str = ".torrent-handover-";
const QUEUE_LIMIT: u64 = 1024 * 1024;
const METADATA_LIMIT: u64 = 16 * QUEUE_LIMIT;
const IMPORT_LIMIT: u64 = 5 * 1024 * QUEUE_LIMIT;

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Receipt {
    version: u8,
    entries: usize,
    ready: usize,
    missing_ready: usize,
}

#[derive(Debug, PartialEq)]
enum Outcome {
    AlreadyPresent,
    NoSource,
    Quarantined,
    Adopted(Receipt),
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Stamp {
    device: u64,
    inode: u64,
    len: u64,
    change: (i64, i64),
    modified: (i64, i64),
    directory: bool,
}

impl Stamp {
    fn new(info: &Metadata) -> Result<Self> {
        ensure!(
            info.is_dir() || info.is_file(),
            "Linked or special torrent migration member"
        );
        Ok(Self {
            device: info.dev(),
            inode: info.ino(),
            len: info.len(),
            change: (info.ctime(), info.ctime_nsec()),
            modified: (info.mtime(), info.mtime_nsec()),
            directory: info.is_dir(),
        })
    }
}

#[derive(Debug, Eq, PartialEq)]
struct Member {
    relative: PathBuf,
    stamp: Stamp,
}

fn stat(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn safe_name(name: &OsStr) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 255
        && !matches!(bytes.last(), Some(b' ' | b'.'))
        && !bytes
            .iter()
            .any(|byte| byte.is_ascii_control() || b"<>:\"/\\|?*".contains(byte))
}

fn collect(
    source: &Path,
    relative: &Path,
    limit: u64,
    levels: usize,
    output: &mut Vec<Member>,
) -> Result<()> {
    let path = source.join(relative);
    let stamp = Stamp::new(&fs::symlink_metadata(&path)?)?;
    if stamp.directory {
        ensure!(levels > 0, "Unexpected torrent migration directory");
        ensure!(
            path.canonicalize()? == path,
            "Linked torrent migration directory"
        );
        for entry in fs::read_dir(&path)? {
            let name = entry?.file_name();
            ensure!(safe_name(&name), "Unsafe torrent migration file name");
            collect(source, &relative.join(name), limit, levels - 1, output)?;
        }
    } else {
        ensure!(stamp.len <= limit, "Torrent migration file is too large");
    }
    output.push(Member {
        relative: relative.to_owned(),
        stamp,
    });
    Ok(())
}

fn inventory(source: &Path) -> Result<Vec<Member>> {
    let mut files = Vec::new();
    collect(source, Path::new(QUEUE), QUEUE_LIMIT, 0, &mut files)?;
    for (name, limit, levels) in [
        ("metadata", METADATA_LIMIT, 1),
        ("imports", IMPORT_LIMIT, 2),
    ] {
        if stat(&source.join(name))?.is_some() {
            collect(source, Path::new(name), limit, levels, &mut files)?;
        }
    }
    files[1..].sort_by(|left, right| left.relative.cmp(&right.relative));
    Ok(files)
}

fn available_bytes(path: &Path) -> Result<u64> {
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut capacity = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // The parent already exists; statvfs reads volume counters, not file data.
    if unsafe { libc::statvfs(path.as_ptr(), capacity.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error()).context("Could not check torrent migration space");
    }
    let capacity = unsafe { capacity.assume_init() };
    Ok(u64::from(capacity.f_bavail).saturating_mul(capacity.f_frsize))
}

fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().mode(0o700).create(path)
}

struct Staging(PathBuf);

impl Staging {
    fn create(parent: &Path) -> Result<Self> {
        let mut bytes = [0; 16];
        getrandom::fill(&mut bytes)
            .map_err(|_| anyhow::anyhow!("Could not allocate torrent staging ID"))?;
        let name = format!("{STAGE_PREFIX}{:032x}", u128::from_ne_bytes(bytes));
        let path = parent.join(name);
        private_dir(&path)?;
        Ok(Self(path))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = remove_staging(&self.0);
    }
}

fn open_member(source: &Path, member: &Member) -> Result<File> {
    let origin = source.join(&member.relative);
    let input = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&origin)?;
    let mut actual = [0 as libc::c_char; libc::PATH_MAX as usize];
    // Verify the descriptor's path before reading, even if a parent changed
    // between directory enumeration and the no-follow open of the final file.
    ensure!(
        unsafe { libc::fcntl(input.as_raw_fd(), libc::F_GETPATH, actual.as_mut_ptr()) } != -1,
        "Could not verify the torrent migration file location"
    );
    let name = unsafe { CStr::from_ptr(actual.as_ptr()) };
    ensure!(
        Path::new(OsStr::from_bytes(name.to_bytes())) == origin
            && Stamp::new(&input.metadata()?)? == member.stamp,
        "Torrent source changed while opening"
    );
    Ok(input)
}

fn copy_member(source: &Path, stage: &Path, member: &Member) -> Result<()> {
    let destination = stage.join(&member.relative);
    if member.stamp.directory {
        private_dir(&destination)?;
        return Ok(());
    }
    let mut input = open_member(source, member)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&destination)?;
    let copied = io::copy(&mut (&mut input).take(member.stamp.len + 1), &mut output)?;
    ensure!(
        copied == member.stamp.len && Stamp::new(&input.metadata()?)? == member.stamp,
        "Torrent source changed while copying"
    );
    output.sync_all()?;
    Ok(())
}

impl ChildRegistration for crate::process_registry::Registration {
    fn try_wait(&mut self, child: &mut Child) -> io::Result<Option<ExitStatus>> {
        Self::try_wait(self, child)
    }

    fn wait(&mut self, child: &mut Child) -> io::Result<ExitStatus> {
        Self::wait(self, child)
    }
}

fn private_work(parent: &Path) -> Result<(PathBuf, crate::file_lease::Lease)> {
    let work = parent.join(WORK);
    if let Err(error) = private_dir(&work)
        && error.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(error.into());
    }
    let metadata = fs::symlink_metadata(&work)?;
    ensure!(
        metadata.is_dir()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o077 == 0,
        "Unsafe torrent migration work directory"
    );
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(work.join("migration.lock"))?;
    let metadata = lock.metadata()?;
    ensure!(
        metadata.is_file() && metadata.nlink() == 1 && metadata.uid() == unsafe { libc::geteuid() },
        "Unsafe torrent migration lease"
    );
    let lease =
        crate::file_lease::Lease::acquire(lock).context("Torrent migration is in progress")?;
    Ok((work, lease))
}

fn clear_abandoned_stages(work: &Path) -> Result<()> {
    for entry in fs::read_dir(work)? {
        let entry = entry?;
        let name = entry.file_name();
        let is_stage = name
            .to_str()
            .and_then(|name| name.strip_prefix(STAGE_PREFIX))
            .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()));
        if !is_stage {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        ensure!(
            metadata.is_dir() && metadata.uid() == unsafe { libc::geteuid() },
            "Unsafe abandoned torrent staging directory"
        );
        remove_staging(&path)?;
    }
    Ok(())
}

fn quarantined_file(parent: &Path, queue: &[u8]) -> PathBuf {
    let hash = crate::project_store::fingerprint(queue);
    parent
        .join("torrent-handover-quarantine")
        .join(format!("{hash}.bencode"))
}

fn already_quarantined(parent: &Path, queue: &[u8]) -> Result<bool> {
    let file = quarantined_file(parent, queue);
    let dir = file.parent().expect("quarantine directory");
    let Some(directory) = stat(dir)? else {
        return Ok(false);
    };
    ensure!(directory.is_dir(), "Invalid torrent migration quarantine");
    let Some(info) = stat(&file)? else {
        return Ok(false);
    };
    ensure!(
        info.is_file() && info.len() == queue.len() as u64,
        "Invalid quarantined torrent queue"
    );
    let input = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(file)?;
    let mut saved = Vec::new();
    input.take(QUEUE_LIMIT + 1).read_to_end(&mut saved)?;
    ensure!(saved == queue, "Quarantined torrent queue changed");
    Ok(true)
}

fn quarantine(parent: &Path, copy: &Path, queue: &[u8]) -> Result<()> {
    let file = quarantined_file(parent, queue);
    let dir = file.parent().expect("quarantine directory");
    if let Err(error) = private_dir(dir) {
        if error.kind() != io::ErrorKind::AlreadyExists {
            return Err(error.into());
        }
        super::source::ordinary_path(dir)?;
        ensure!(dir.is_dir(), "Invalid torrent migration quarantine");
    }
    match fs::hard_link(copy, &file) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            ensure!(
                already_quarantined(parent, queue)?,
                "Invalid quarantined torrent queue"
            );
        }
        Err(error) => return Err(error.into()),
    }
    File::open(dir)?.sync_all()?;
    Ok(())
}

fn acquire_validation_lock(path: &Path) -> Result<File> {
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let metadata = lock.metadata()?;
    ensure!(
        metadata.is_file() && metadata.nlink() == 1,
        "Invalid torrent validation lock"
    );
    // A killed helper can still hold its root while kernel I/O unwinds.
    ensure!(
        unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
        "Torrent validation helper still owns its staging directory"
    );
    Ok(lock)
}

fn release_validation_lock(stage: &Path) -> Result<()> {
    let path = stage.join("engine.lock");
    let _lock = acquire_validation_lock(&path)?;
    fs::remove_file(path)?;
    Ok(())
}

fn remove_staging(stage: &Path) -> Result<()> {
    let path = stage.join("engine.lock");
    let _lock = if stat(&path)?.is_some() {
        Some(acquire_validation_lock(&path)?)
    } else {
        None
    };
    fs::remove_dir_all(stage)?;
    Ok(())
}

fn handover(source: &Path, parent: &Path, helper: &Path) -> Result<Outcome> {
    let destination = parent.join(DOWNLOADS);
    if stat(&destination)?.is_some() {
        return Ok(Outcome::AlreadyPresent);
    }
    if stat(&source.join(QUEUE))?.is_none() {
        return Ok(Outcome::NoSource);
    }
    super::source::ordinary_path(source)?;
    let source = source.canonicalize()?;
    fs::create_dir_all(parent)?;
    let parent = parent.canonicalize()?;
    let destination = parent.join(DOWNLOADS);
    ensure!(
        !source.starts_with(&parent) && !parent.starts_with(&source),
        "Torrent migration source overlaps its destination"
    );
    crate::project_publish::writable_filesystem(&parent)?;
    let (work, _lease) = private_work(&parent)?;
    clear_abandoned_stages(&work)?;
    if stat(&destination)?.is_some() {
        return Ok(Outcome::AlreadyPresent);
    }
    let probe = Member {
        relative: PathBuf::from(QUEUE),
        stamp: Stamp::new(&fs::symlink_metadata(source.join(QUEUE))?)?,
    };
    ensure!(
        !probe.stamp.directory && probe.stamp.len <= QUEUE_LIMIT,
        "Invalid torrent migration queue"
    );
    let mut original = Vec::new();
    let mut input = open_member(&source, &probe)?;
    (&mut input)
        .take(QUEUE_LIMIT + 1)
        .read_to_end(&mut original)?;
    ensure!(
        original.len() as u64 == probe.stamp.len && Stamp::new(&input.metadata()?)? == probe.stamp,
        "Torrent source changed while reading"
    );
    // Retry a quarantined source only after Electron changes the queue bytes.
    if already_quarantined(&parent, &original)? {
        return Ok(Outcome::Quarantined);
    }
    let members = inventory(&source)?;
    ensure!(
        members.first() == Some(&probe),
        "Torrent queue changed before migration"
    );
    let needed = members
        .iter()
        .filter(|member| !member.stamp.directory)
        .try_fold(QUEUE_LIMIT, |amount, member| {
            amount.checked_add(member.stamp.len)
        })
        .context("Torrent migration is too large")?;
    ensure!(
        available_bytes(&parent)? >= needed,
        "Insufficient free space for torrent migration"
    );
    let stage = Staging::create(&work)?;
    for member in &members {
        copy_member(&source, &stage.0, member)?;
    }
    ensure!(
        inventory(&source)? == members,
        "Torrent source changed during migration"
    );

    let queue_path = stage.0.join(QUEUE);
    ensure!(
        fs::read(&queue_path)? == original,
        "Torrent queue changed during migration"
    );
    let mut engine =
        EngineClient::new(helper.to_owned(), stage.0.clone()).with_registration(|child| {
            Ok(Box::new(crate::process_registry::Registration::new(child)?))
        });
    let queue = engine.queue();
    engine.shutdown();
    let corrupt = stage.0.join("queue.bencode.corrupt");
    if corrupt.is_file() {
        release_validation_lock(&stage.0)?;
        quarantine(&parent, &corrupt, &original)?;
        return Ok(Outcome::Quarantined);
    }
    let queue = queue.context("Could not validate the staged torrent queue")?;
    release_validation_lock(&stage.0)?;

    let receipt = Receipt {
        version: 1,
        entries: queue.downloads.len(),
        ready: queue
            .downloads
            .iter()
            .filter(|job| job.state == DownloadState::Complete)
            .count(),
        missing_ready: queue
            .downloads
            .iter()
            .filter(|job| {
                job.state == DownloadState::Error
                    && job.error == "The downloaded file is missing or incomplete"
            })
            .count(),
    };
    // The engine may persist its paused state during validation shutdown. The
    // published queue remains the original bytes for the normal first open.
    let mut raw = OpenOptions::new()
        .write(true)
        .truncate(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(queue_path)?;
    raw.write_all(&original)?;
    raw.sync_all()?;
    super::publish(&stage.0.join(RECEIPT), &receipt)?;
    for member in members.iter().filter(|member| member.stamp.directory).rev() {
        File::open(stage.0.join(&member.relative))?.sync_all()?;
    }
    File::open(&stage.0)?.sync_all()?;
    crate::project_library::publish_directory(&stage.0, &destination)?;
    File::open(work)?.sync_all()?;
    File::open(parent)?.sync_all()?;
    Ok(Outcome::Adopted(receipt))
}

pub(super) fn run(parent: &Path, profiles: &[PathBuf]) -> Result<()> {
    if stat(&parent.join(WORK))?.is_some() {
        crate::project_publish::writable_filesystem(parent)?;
        let (work, _lease) = private_work(parent)?;
        clear_abandoned_stages(&work)?;
    }
    let helper = std::env::current_exe()?.with_file_name("singz-gpui-torrent");
    if !helper.is_file() {
        return Ok(());
    }
    if stat(&parent.join(DOWNLOADS))?.is_some() {
        return Ok(());
    }
    for profile in profiles {
        if !super::source::profile_exists(profile)? {
            continue;
        }
        super::source::ordinary_path(profile)?;
        match handover(&profile.join(DOWNLOADS), parent, &helper)? {
            Outcome::NoSource => continue,
            Outcome::AlreadyPresent => {}
            Outcome::Quarantined => {
                log::warn!("Downloads handover quarantined a corrupt queue copy")
            }
            Outcome::Adopted(receipt) => log::info!(
                "Downloads handover adopted {} entries, {} ready and {} missing",
                receipt.entries,
                receipt.ready,
                receipt.missing_ready
            ),
        }
        // Choose one Electron profile. A quarantined queue does not authorize
        // importing a different profile in its place.
        break;
    }
    Ok(())
}

#[cfg(test)]
#[path = "migrate_downloads_tests.rs"]
mod tests;
