//! Read-only Electron voice take handover. All writes stay in the native store.
use super::{plan::VoiceCounts, source};
use crate::voice::{
    sidecar::{Sidecar, valid_id},
    store::{IMPORT_JOURNAL, IMPORT_PENDING, ImportSongBusy, SIDECAR_MAX, Store},
};
use anyhow::{Context, Result, ensure};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const STAGING: &str = ".import";
const COMPLETE: &str = "complete.json";
const SONG_LIMIT: usize = 4096;
const TAKE_LIMIT: usize = 1024;
const GIB: u64 = 1024 * 1024 * 1024;
const WAV_LIMIT: u64 = 4 * GIB;
pub(super) type Observe<'a> = dyn Fn(&str, &Path) -> Result<()> + 'a;

#[derive(Debug)]
struct SourceChanged;
impl std::fmt::Display for SourceChanged {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("Electron take changed or became unavailable")
    }
}
impl std::error::Error for SourceChanged {}

fn source_io<T>(result: Result<T>) -> Result<T> {
    result.map_err(|_| SourceChanged.into())
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

fn ordinary_directory(path: &Path) -> Result<bool> {
    let Some(meta) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(
        meta.is_dir() && !source::linked(&meta),
        "Unsafe take import directory"
    );
    Ok(true)
}

fn check_song_directory(path: &Path) -> Result<()> {
    ensure!(
        ordinary_directory(path)? && path.canonicalize()? == path,
        SourceChanged
    );
    Ok(())
}

fn input(path: &Path, before: &Metadata) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000);
    }
    let file = options.open(path)?;
    let opened = file.metadata()?;
    check_song_directory(path.parent().unwrap())?;
    ensure!(
        opened.is_file() && !source::linked(&opened) && source::same(&opened, before),
        SourceChanged
    );
    Ok(file)
}

fn unchanged(path: &Path, before: &Metadata) -> Result<()> {
    let current = fs::symlink_metadata(path)?;
    ensure!(
        !source::linked(&current) && source::same(&current, before),
        SourceChanged
    );
    Ok(())
}

fn ids(dir: &Path, limit: usize, songs: bool) -> Result<Option<BTreeSet<String>>> {
    let mut ids = BTreeSet::new();
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let id = if songs {
            name
        } else {
            let Some((id, "wav" | "json")) = name.rsplit_once('.') else {
                continue;
            };
            id
        };
        if valid_id(id) {
            ids.insert(id.to_owned());
            if ids.len() > limit {
                return Ok(None);
            }
        }
    }
    Ok(Some(ids))
}

struct Take {
    id: String,
    wav: Metadata,
    sidecar: Option<Metadata>,
}

struct Song {
    stamp: Metadata,
    takes: Vec<Take>,
    counts: VoiceCounts,
}

impl Song {
    fn bytes(&self) -> u64 {
        self.takes
            .iter()
            .map(|take| take.wav.len() + take.sidecar.as_ref().map_or(0, Metadata::len))
            .sum()
    }
}

fn member(meta: &Metadata, limit: u64) -> bool {
    meta.is_file() && !source::linked(meta) && meta.len() <= limit
}

fn occupied(dir: &Path, id: &str) -> Result<bool> {
    Ok(metadata(&dir.join(format!("{id}.wav")))?.is_some()
        || metadata(&dir.join(format!("{id}.json")))?.is_some())
}

fn inventory(origin: &Path, song: &str, native: &Path) -> Result<Song> {
    check_song_directory(origin)?;
    let stamp = fs::symlink_metadata(origin)?;
    let mut plan = Song {
        stamp,
        takes: Vec::new(),
        counts: VoiceCounts::default(),
    };
    let Some(ids) = ids(origin, TAKE_LIMIT, false)? else {
        plan.counts.skipped = TAKE_LIMIT as u32 + 1;
        return Ok(plan);
    };
    for id in ids {
        let wav_path = origin.join(format!("{id}.wav"));
        let Some(wav) = metadata(&wav_path)?.filter(|m| member(m, WAV_LIMIT)) else {
            plan.counts.skipped += 1;
            continue;
        };
        let sidecar_path = origin.join(format!("{id}.json"));
        let sidecar = metadata(&sidecar_path)?;
        if let Some(meta) = &sidecar {
            if !member(meta, SIDECAR_MAX) {
                plan.counts.skipped += 1;
                continue;
            }
            let mut raw = Vec::new();
            input(&sidecar_path, meta)?
                .take(meta.len() + 1)
                .read_to_end(&mut raw)?;
            ensure!(raw.len() as u64 == meta.len(), SourceChanged);
            unchanged(&sidecar_path, meta)?;
            if !Sidecar::parse(&raw).is_ok_and(|s| s.song_id() == song && s.take_id() == id) {
                plan.counts.skipped += 1;
                continue;
            }
        }
        if occupied(native, &id)? {
            plan.counts.kept_native += 1;
            continue;
        }
        plan.takes.push(Take { id, wav, sidecar });
    }
    check_song_directory(origin)?;
    unchanged(origin, &plan.stamp)?;
    plan.counts.takes = plan.takes.len() as u32;
    plan.counts.songs = u32::from(!plan.takes.is_empty());
    Ok(plan)
}

fn create_file(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn create_dir(path: &Path, observe: &Observe<'_>) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    observe("create-dir", path)
}

fn sync_dir(path: &Path, observe: &Observe<'_>) -> Result<()> {
    #[cfg(unix)]
    {
        File::open(path)?.sync_all()?;
        observe("sync-dir", path)?;
    }
    let _ = (path, observe);
    Ok(())
}

fn move_entry(from: &Path, to: &Path, observe: &Observe<'_>) -> Result<()> {
    crate::project_rename::exclusive_move(from, to)?;
    observe("rename", to)?;
    // The destination entry must survive before we can retire the journal.
    let to_parent = to.parent().unwrap();
    let from_parent = from.parent().unwrap();
    sync_dir(to_parent, observe)?;
    if from_parent != to_parent {
        sync_dir(from_parent, observe)?;
    }
    Ok(())
}

fn copy(origin: &Path, to: &Path, before: &Metadata, observe: &Observe<'_>) -> Result<()> {
    let input = source_io(input(origin, before))?;
    let mut reader = (&input).take(before.len() + 1);
    let mut output = create_file(to)?;
    observe("create-file", to)?;
    let mut buf = [0; 64 * 1024];
    let mut total = 0;
    loop {
        let n = source_io(reader.read(&mut buf).map_err(Into::into))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ensure!(total <= before.len(), SourceChanged);
        output.write_all(&buf[..n])?;
        observe("copy-write", to)?;
    }
    ensure!(total == before.len(), SourceChanged);
    ensure!(
        source::same(&source_io(input.metadata().map_err(Into::into))?, before),
        SourceChanged
    );
    source_io(unchanged(origin, before))?;
    output.set_modified(source_io(before.modified().map_err(Into::into))?)?;
    observe("set-modified", to)?;
    output.sync_all()?;
    observe("sync-file", to)
}

fn journal_counts(path: &Path) -> Result<VoiceCounts> {
    let raw = source::read(path, 4096)?.context("Missing voice import receipt")?;
    Ok(serde_json::from_value(raw)?)
}

fn replay(transaction: &Path, native: &Path, observe: &Observe<'_>) -> Result<VoiceCounts> {
    let pending = transaction.join(IMPORT_PENDING);
    let complete = transaction.join(COMPLETE);
    if metadata(&pending)?.is_none() {
        return journal_counts(&complete);
    }
    // Replay may begin just after a rename, before its directory sync ran.
    sync_dir(transaction.parent().unwrap(), observe)?;
    sync_dir(transaction, observe)?;
    let counts = journal_counts(&pending)?;
    let files = transaction.join("files");
    if counts.takes > 0 {
        let native_exists = ordinary_directory(native)?;
        if ordinary_directory(&files)? {
            if !native_exists {
                move_entry(&files, native, observe)?;
            } else {
                sync_dir(native, observe)?;
                // The journal retains the files still to be moved. A restart
                // can finish even if Electron is gone. The store fences this
                // song until the last move and the commit receipt are durable.
                for id in ids(&files, TAKE_LIMIT, false)?.context("Oversized take journal")? {
                    for ext in ["wav", "json"] {
                        let member = files.join(format!("{id}.{ext}"));
                        if metadata(&member)?.is_some() {
                            ensure!(
                                ext == "wav"
                                    || fs::symlink_metadata(native.join(format!("{id}.wav")))?
                                        .is_file(),
                                "Imported take WAV is missing"
                            );
                            move_entry(
                                &member,
                                &native.join(member.file_name().unwrap()),
                                observe,
                            )?;
                        }
                    }
                }
            }
        } else {
            // A whole-song rename may have completed before the receipt.
            ensure!(native_exists, "Missing published take directory");
            sync_dir(native.parent().unwrap(), observe)?;
        }
    }
    move_entry(&pending, &complete, observe)?;
    Ok(counts)
}

fn stage(
    root: &Path,
    origin: &Path,
    song: &str,
    plan: &Song,
    observe: &Observe<'_>,
) -> Result<PathBuf> {
    let staging = root.join(STAGING);
    if !ordinary_directory(&staging)? {
        create_dir(&staging, observe)?;
        sync_dir(root, observe)?;
    }
    let next = staging.join(song);
    create_dir(&next, observe)?;
    let files = next.join("files");
    create_dir(&files, observe)?;
    for take in &plan.takes {
        let wav = format!("{}.wav", take.id);
        copy(&origin.join(&wav), &files.join(wav), &take.wav, observe)?;
        if let Some(meta) = &take.sidecar {
            let json = format!("{}.json", take.id);
            copy(&origin.join(&json), &files.join(json), meta, observe)?;
        }
    }
    source_io(check_song_directory(origin))?;
    source_io(unchanged(origin, &plan.stamp))?;
    for take in &plan.takes {
        source_io(unchanged(
            &origin.join(format!("{}.wav", take.id)),
            &take.wav,
        ))?;
        if let Some(meta) = &take.sidecar {
            source_io(unchanged(&origin.join(format!("{}.json", take.id)), meta))?;
        }
    }
    Ok(next)
}

fn commit_song(
    root: &Path,
    song: &str,
    next: &Path,
    plan: &Song,
    native: &Path,
    observe: &Observe<'_>,
) -> Result<VoiceCounts> {
    ordinary_directory(native)?;
    let files = next.join("files");
    let mut counts = plan.counts;
    for take in &plan.takes {
        // A recording may have finished while the source was being staged.
        if occupied(native, &take.id)? {
            for ext in ["wav", "json"] {
                let path = files.join(format!("{}.{ext}", take.id));
                if metadata(&path)?.is_some() {
                    fs::remove_file(&path)?;
                    observe("remove-file", &path)?;
                }
            }
            counts.takes -= 1;
            counts.kept_native += 1;
        }
    }
    counts.songs = u32::from(counts.takes > 0);
    sync_dir(&files, observe)?;
    let receipt = next.join(IMPORT_PENDING);
    let mut output = create_file(&receipt)?;
    observe("create-file", &receipt)?;
    output.write_all(&serde_json::to_vec(&counts)?)?;
    observe("write-receipt", &receipt)?;
    output.sync_all()?;
    observe("sync-file", &receipt)?;
    drop(output);
    sync_dir(next, observe)?;
    let journal = root.join(IMPORT_JOURNAL);
    if !ordinary_directory(&journal)? {
        create_dir(&journal, observe)?;
        sync_dir(root, observe)?;
    }
    let transaction = journal.join(song);
    move_entry(next, &transaction, observe)?;
    replay(&transaction, native, observe)
}

fn remove_dir(path: &Path, observe: &Observe<'_>) -> Result<()> {
    if ordinary_directory(path)? {
        fs::remove_dir_all(path)?;
        observe("remove-dir", path)?;
        sync_dir(path.parent().unwrap(), observe)?;
    }
    Ok(())
}

pub(super) fn clean(store: &Store, observe: &Observe<'_>) -> Result<()> {
    let staging = store.root().join(STAGING);
    remove_dir(&staging, observe)?;
    let journal = store.root().join(IMPORT_JOURNAL);
    if ordinary_directory(&journal)? {
        // An interrupted recursive deletion must never leave a partial journal.
        move_entry(&journal, &staging, observe)?;
        remove_dir(&staging, observe)?;
    }
    Ok(())
}

pub(super) fn recover(
    store: &Store,
    observe: &Observe<'_>,
) -> Result<BTreeMap<String, VoiceCounts>> {
    remove_dir(&store.root().join(STAGING), observe)?;
    let journal = store.root().join(IMPORT_JOURNAL);
    let mut receipts = BTreeMap::new();
    if ordinary_directory(&journal)? {
        for id in ids(&journal, SONG_LIMIT, true)?.context("Oversized song journal")? {
            let transaction = journal.join(&id);
            ensure!(ordinary_directory(&transaction)?, "Missing take journal");
            let counts = if metadata(&transaction.join(IMPORT_PENDING))?.is_some() {
                store.with_song_lock(&id, |native| replay(&transaction, native, observe))?
            } else {
                journal_counts(&transaction.join(COMPLETE))?
            };
            receipts.insert(id, counts);
        }
    }
    Ok(receipts)
}

pub(super) fn run(
    store: &Store,
    profile: &Path,
    receipts: &BTreeMap<String, VoiceCounts>,
    space: &impl Fn(&Path) -> Result<u64>,
    observe: &Observe<'_>,
) -> Result<(VoiceCounts, Option<&'static str>)> {
    let mut counts = VoiceCounts::default();
    for receipt in receipts.values() {
        counts.add(*receipt);
    }
    let base = profile.join("voice-takes");
    if !ordinary_directory(profile)? {
        return Ok((counts, Some("source-profile-unavailable")));
    }
    if !ordinary_directory(&base)? {
        return Ok((counts, None));
    }
    let base = base.canonicalize()?;
    let Some(songs) = ids(&base, SONG_LIMIT, true)? else {
        counts.skipped += SONG_LIMIT as u32 + 1;
        return Ok((counts, None));
    };
    let mut retry = None;
    let mut plans = BTreeMap::new();
    for id in songs {
        if receipts.contains_key(&id) {
            continue;
        }
        if receipts.len() + plans.len() == SONG_LIMIT {
            counts.skipped += 1;
            break;
        }
        let origin = base.join(&id);
        let native = store.root().join(&id);
        match metadata(&origin) {
            Ok(Some(m)) if m.is_dir() && !source::linked(&m) => (),
            Ok(Some(_)) => {
                counts.skipped += 1;
                continue;
            }
            _ => {
                retry = Some("source-or-destination-unavailable");
                continue;
            }
        }
        match ordinary_directory(&native).and_then(|_| inventory(&origin, &id, &native)) {
            Ok(plan) => {
                plans.insert(id, plan.bytes());
            }
            Err(_) => retry = Some("source-or-destination-unavailable"),
        }
    }
    let budget = plans.values().copied().sum::<u64>();
    if budget > 0 && space(store.root())? <= budget + GIB {
        return Ok((counts, Some("insufficient-space")));
    }
    for (id, budget) in plans {
        let origin = base.join(&id);
        let result = (|| {
            let native = store.root().join(&id);
            ordinary_directory(&native)?;
            let plan = source_io(inventory(&origin, &id, &native))?;
            ensure!(plan.bytes() <= budget, SourceChanged);
            let next = stage(store.root(), &origin, &id, &plan, observe)?;
            store.with_song_lock(&id, |native| {
                commit_song(store.root(), &id, &next, &plan, native, observe)
            })
        })();
        match result {
            Ok(receipt) => counts.add(receipt),
            Err(error) if error.is::<SourceChanged>() => {
                remove_dir(&store.root().join(STAGING).join(&id), observe)?;
                retry = Some("source-changing");
            }
            Err(error) if error.is::<ImportSongBusy>() => {
                remove_dir(&store.root().join(STAGING).join(&id), observe)?;
                retry.get_or_insert("native-take-active");
            }
            Err(error) => return Err(error),
        }
    }
    Ok((counts, retry))
}

#[cfg(unix)]
pub(super) fn available_space(path: &Path) -> Result<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let path = CString::new(path.as_os_str().as_bytes())?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs initializes the output on success and the path is NUL terminated.
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    let stats = unsafe { stats.assume_init() };
    Ok((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

#[cfg(windows)]
pub(super) fn available_space(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let path: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0;
    // SAFETY: the UTF-16 path is NUL terminated and the output is writable.
    if unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error().into());
    }
    Ok(available)
}
