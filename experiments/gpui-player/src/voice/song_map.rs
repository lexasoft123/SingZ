//! Profile-local take ownership across project folder changes.
use crate::directory_identity::{self, RenameIdentity};
use crate::project_publish::same_directory_spelling;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const MAP: &str = "voice-song-map.json";
const BACKUP: &str = "voice-song-map.last-good.json";
const LOCK: &str = "voice-song-map.lock";
const LIMIT: u64 = 8 * 1024 * 1024;
const VERSION: u32 = 1;

#[derive(Clone)]
pub(crate) struct Store(PathBuf);

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Map {
    version: u32,
    folders: BTreeMap<PathBuf, Entry>,
    pending: Vec<Publication>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Entry {
    Owner {
        id: String,
    },
    Reserved {
        id: String,
        directory: Option<RenameIdentity>,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Publication {
    token: String,
    writer_pid: Option<u32>,
    from: PathBuf,
    to: PathBuf,
    kind: Kind,
    id: String,
    directory: Option<RenameIdentity>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Move,
    FirstSave,
    CopyBackedMove,
    Copy,
}

#[derive(PartialEq, Eq)]
enum PublicationState {
    Published { to: PathBuf, alias: bool },
    Missing,
    Unverified,
}

#[derive(Debug)]
enum MapProblem {
    Damaged,
    Newer,
}
impl std::fmt::Display for MapProblem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Damaged => "Damaged voice song map",
            Self::Newer => "Voice song map is from a newer app",
        })
    }
}
impl std::error::Error for MapProblem {}

pub(crate) struct Transfer {
    store: Store,
    publication: Option<Publication>,
}

impl Transfer {
    pub(crate) fn published(transfer: Option<Self>) {
        if let Some(mut transfer) = transfer {
            let publication = transfer.publication.take().unwrap();
            if let Err(error) = transfer.store.confirm(&publication) {
                report("Could not confirm voice song publication", &error);
            }
        }
    }
}

impl Drop for Transfer {
    fn drop(&mut self) {
        if let Some(publication) = self.publication.take()
            && let Err(error) = self.store.abandon(&publication)
        {
            report("Could not clear a failed voice song publication", &error);
        }
    }
}

pub(crate) fn resolve(path: &Path) -> Option<String> {
    let path = path.canonicalize().ok()?;
    let path_text = path.to_str()?;
    let Some(store) = Store::profile() else {
        return Some(legacy(path_text));
    };
    match store.resolve(&path) {
        Ok(id) => Some(id),
        Err(error) => {
            report("Could not resolve a reserved voice song path", &error);
            None
        }
    }
}

pub(crate) fn published_owner(path: &Path) -> Option<String> {
    let path = path.canonicalize().ok()?;
    let mut map = Store::profile()?.read_for_lookup().ok()?;
    map.project(&path);
    match map.folders.remove(&path) {
        Some(Entry::Owner { id }) => Some(id),
        _ => None,
    }
}

pub(crate) fn recover() {
    if let Some(store) = Store::profile()
        && let Err(error) = store.recover()
    {
        report("Could not recover pending voice song ownership", &error);
    }
}

pub(crate) fn prepare_transfer(
    from: &Path,
    staged: &Path,
    to: &Path,
    known_owner: Option<&str>,
) -> Result<Option<Transfer>> {
    prepare(from, staged, to, Kind::Move, known_owner)
}

pub(crate) fn prepare_first_save(
    from: &Path,
    staged: &Path,
    to: &Path,
    known_owner: Option<&str>,
) -> Result<Option<Transfer>> {
    prepare(from, staged, to, Kind::FirstSave, known_owner)
}

pub(crate) fn prepare_import_copy(
    from: &Path,
    staged: &Path,
    to: &Path,
    move_requested: bool,
    known_owner: Option<&str>,
) -> Result<Option<Transfer>> {
    let kind = if move_requested {
        Kind::CopyBackedMove
    } else {
        Kind::Copy
    };
    prepare(from, staged, to, kind, known_owner)
}

fn prepare(
    from: &Path,
    staged: &Path,
    to: &Path,
    kind: Kind,
    known_owner: Option<&str>,
) -> Result<Option<Transfer>> {
    let (Some(store), Some(from_text)) = (Store::profile(), from.to_str()) else {
        return Ok(None);
    };
    if from == to {
        return Ok(None);
    }
    match store.begin(from, staged, to, kind) {
        Ok(transfer) => Ok(Some(transfer)),
        Err(error) => {
            let fallback = legacy(from_text);
            let saved = store
                .read_for_lookup()
                .ok()
                .and_then(|map| match map.folders.get(from) {
                    Some(Entry::Owner { id }) => Some(id.clone()),
                    _ => None,
                });
            let owner = known_owner.or(saved.as_deref()).unwrap_or(&fallback);
            if matches!(kind, Kind::Move | Kind::CopyBackedMove)
                && store.has_take_or_capture(owner).unwrap_or(true)
            {
                report(
                    &format!("Folder operation refused to protect takes for {owner}"),
                    &error,
                );
                return Err(anyhow::anyhow!(crate::project_publish::publish_error(to)));
            }
            report(
                &format!("Folder operation continued without updating take ownership for {owner}"),
                &error,
            );
            Ok(None)
        }
    }
}

fn legacy(path: &str) -> String {
    super::song_id::stable_song_id(path, Some(path))
}

fn legacy_path(path: &Path) -> Result<String> {
    Ok(legacy(
        path.to_str().context("Unsupported voice song path")?,
    ))
}

fn fresh() -> Result<String> {
    Ok(format!("song-{}", crate::drive_http::random_id()?))
}

fn report(message: &str, error: &anyhow::Error) {
    crate::diagnostics::failure(
        "voice-take",
        crate::diagnostics::Level::Warn,
        message,
        error,
    );
}

fn canonical_folder(path: &Path) -> Result<Option<PathBuf>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(Some(path.canonicalize()?)),
        Ok(_) => Ok(None),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn mounted_parent(path: &Path) -> bool {
    path.parent().is_some_and(Path::is_dir)
}

fn identity(path: &Path) -> Option<RenameIdentity> {
    directory_identity::read(path).ok()?.rename_identity()
}

impl Publication {
    fn writer_alive(&self) -> bool {
        self.writer_pid.is_some_and(crate::source_jobs::legacy_owner_alive)
    }

    fn state(&self, writer_confirmed: bool) -> Result<PublicationState> {
        let Some(actual) = canonical_folder(&self.to)? else {
            return Ok(
                if mounted_parent(&self.to)
                    && fs::symlink_metadata(&self.to)
                        .is_err_and(|e| e.kind() == ErrorKind::NotFound)
                {
                    PublicationState::Missing
                } else {
                    PublicationState::Unverified
                },
            );
        };
        let matches = self.directory.as_ref().map_or(writer_confirmed, |saved| {
            identity(&actual).as_ref() == Some(saved)
        });
        if !same_directory_spelling(&actual, &self.to) || !matches {
            return Ok(PublicationState::Unverified);
        }
        let from = if self.kind == Kind::Move {
            canonical_folder(&self.from)?
        } else {
            None
        };
        Ok(if from.as_ref().is_none_or(|from| from == &actual) {
            PublicationState::Published {
                alias: from.as_ref() == Some(&actual),
                to: actual,
            }
        } else {
            PublicationState::Unverified
        })
    }

    fn announce(&self) {
        if self.kind == Kind::Copy {
            crate::diagnostics::info(
                "voice-take",
                format!(
                    "Project copy starts with its own takes: {} → {}",
                    crate::diagnostics::short_path(&self.from),
                    crate::diagnostics::short_path(&self.to)
                ),
            );
        } else {
            crate::diagnostics::info("voice-take", "Confirmed voice song folder move");
        }
    }
}

impl Map {
    fn new() -> Self {
        Self {
            version: VERSION,
            folders: BTreeMap::new(),
            pending: Vec::new(),
        }
    }

    fn adopt(&mut self, publication: &Publication, to: PathBuf, alias: bool) {
        match publication.kind {
            Kind::Copy => (),
            Kind::FirstSave => {
                self.folders.remove(&publication.from);
            }
            Kind::Move if alias => {
                self.folders.remove(&publication.from);
            }
            Kind::Move | Kind::CopyBackedMove => {
                self.folders.insert(
                    publication.from.clone(),
                    Entry::Reserved {
                        id: publication.id.clone(),
                        directory: publication.directory.clone(),
                    },
                );
            }
        }
        self.folders.insert(
            to,
            Entry::Owner {
                id: publication.id.clone(),
            },
        );
    }

    fn project(&mut self, path: &Path) {
        for publication in std::mem::take(&mut self.pending) {
            if (publication.from == path || same_directory_spelling(&publication.to, path))
                && let Ok(PublicationState::Published { to, alias }) = publication.state(false)
            {
                self.adopt(&publication, to, alias);
            } else {
                self.pending.push(publication);
            }
        }
    }

    fn known(&self, path: &Path) -> Result<Option<String>> {
        match self.folders.get(path) {
            Some(Entry::Owner { id }) => Ok(Some(id.clone())),
            Some(Entry::Reserved { .. }) => Ok(None),
            None => Ok(Some(legacy_path(path)?)),
        }
    }

    fn copy_id(&self, path: &Path) -> Result<String> {
        let plain = legacy_path(path)?;
        let reserved = matches!(self.folders.get(path), Some(Entry::Reserved { .. }));
        if reserved || self.claimed_elsewhere(&plain, path) {
            fresh()
        } else {
            Ok(plain)
        }
    }

    fn claimed_elsewhere(&self, id: &str, path: &Path) -> bool {
        self.folders.iter().any(|(folder, entry)| {
            folder != path && matches!(entry, Entry::Owner { id: owner } if owner == id)
        }) || self.pending.iter().any(|p| {
            p.to != path && p.id == id
                && (p.kind != Kind::FirstSave || p.writer_alive()
                    || !matches!(p.state(false), Ok(PublicationState::Missing)))
        })
    }

    fn mint_or_return(&mut self, path: &Path) -> Result<String> {
        let returning = match self.folders.get(path) {
            Some(Entry::Reserved { id, directory })
                if directory.is_some() && *directory == identity(path) =>
            {
                self.folders.iter().find_map(|(old, entry)| {
                    if matches!(entry, Entry::Owner { id: owner } if owner == id)
                        && mounted_parent(old)
                        && fs::symlink_metadata(old).is_err_and(|e| e.kind() == ErrorKind::NotFound)
                    {
                        Some((old.clone(), id.clone()))
                    } else {
                        None
                    }
                })
            }
            _ => None,
        };
        let id = if let Some((old, id)) = returning {
            self.folders.insert(
                old,
                Entry::Reserved {
                    id: id.clone(),
                    directory: identity(path),
                },
            );
            id
        } else {
            fresh()?
        };
        self.folders
            .insert(path.to_owned(), Entry::Owner { id: id.clone() });
        Ok(id)
    }
}

#[cfg(test)]
thread_local! {
    static TEST_PROFILE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

impl Store {
    pub(crate) fn new(profile: PathBuf) -> Self {
        Self(profile)
    }

    #[cfg(not(test))]
    fn profile() -> Option<Self> {
        Some(Self::new(crate::audio_devices::directory()))
    }

    #[cfg(test)]
    fn profile() -> Option<Self> {
        TEST_PROFILE.with(|slot| slot.borrow().clone().map(Self::new))
    }

    #[cfg(test)]
    pub(crate) fn with_test_profile<T>(profile: PathBuf, run: impl FnOnce() -> T) -> T {
        struct Reset(Option<PathBuf>);
        impl Drop for Reset {
            fn drop(&mut self) {
                TEST_PROFILE.with(|slot| slot.replace(self.0.take()));
            }
        }
        let _reset = Reset(TEST_PROFILE.with(|slot| slot.replace(Some(profile))));
        run()
    }

    fn has_take_or_capture(&self, id: &str) -> Result<bool> {
        if fs::symlink_metadata(self.0.join("voice-takes"))
            .is_err_and(|error| error.kind() == ErrorKind::NotFound)
        {
            return Ok(false);
        }
        super::store::Store::new(&self.0)?.has_take_or_capture(id)
    }

    fn read(&self, name: &str) -> Result<Option<Map>> {
        let path = self.0.join(name);
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(meta) => ensure!(
                meta.is_file() && meta.len() <= LIMIT,
                "Unsafe voice song map"
            ),
            Err(error) => return Err(error.into()),
        }
        let mut bytes = vec![];
        File::open(path)?.take(LIMIT + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() as u64 <= LIMIT, "Voice song map is too large");
        let value: serde_json::Value =
            serde_json::from_slice(&bytes).context(MapProblem::Damaged)?;
        if value["version"]
            .as_u64()
            .is_some_and(|version| version > u64::from(VERSION))
        {
            return Err(MapProblem::Newer.into());
        }
        let map: Map = serde_json::from_value(value).context(MapProblem::Damaged)?;
        let valid_id = |id: &str| {
            let token = id.strip_prefix("song-").unwrap_or("");
            matches!(token.len(), 16 | 48)
                && token
                    .bytes()
                    .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        };
        ensure!(
            map.version == VERSION
                && map.folders.iter().all(|(path, entry)| path.is_absolute()
                    && match entry {
                        Entry::Owner { id } | Entry::Reserved { id, .. } => valid_id(id),
                    })
                && map.pending.iter().all(|p| p.from.is_absolute()
                    && p.to.is_absolute()
                    && p.from != p.to
                    && valid_id(&p.id)),
            MapProblem::Damaged
        );
        Ok(Some(map))
    }

    fn read_for_lookup(&self) -> Result<Map> {
        match self.read(MAP) {
            Ok(map) => Ok(map.unwrap_or_else(Map::new)),
            Err(error) if matches!(error.downcast_ref(), Some(MapProblem::Damaged)) => {
                report("Using last good voice song map during lookup", &error);
                Ok(self.read(BACKUP)?.unwrap_or_else(Map::new))
            }
            Err(error) => Err(error),
        }
    }

    fn read_for_write(&self) -> Result<Map> {
        match self.read(MAP) {
            Ok(map) => Ok(map.unwrap_or_else(Map::new)),
            Err(error) if matches!(error.downcast_ref(), Some(MapProblem::Damaged)) => {
                let ts = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
                let suffix = crate::drive_http::random_id()?;
                let aside = self
                    .0
                    .join(format!("voice-song-map.damaged-{ts}-{suffix}.json"));
                let map = match self.read(BACKUP) {
                    Ok(good) => {
                        fs::hard_link(self.0.join(MAP), aside)?;
                        report("Preserved damaged voice song map", &error);
                        good.unwrap_or_else(Map::new)
                    }
                    Err(backup_error)
                        if matches!(backup_error.downcast_ref(), Some(MapProblem::Damaged)) =>
                    {
                        let backup_aside = self.0.join(format!(
                            "voice-song-map.damaged-{ts}-{suffix}-last-good.json"
                        ));
                        // Neither file is usable. Move both out of the way so
                        // retries cannot keep archiving the same corrupt bytes.
                        fs::rename(self.0.join(BACKUP), backup_aside)?;
                        fs::rename(self.0.join(MAP), aside)?;
                        report(
                            "Preserved both damaged voice song maps; starting an empty map",
                            &backup_error,
                        );
                        Map::new()
                    }
                    Err(error) => return Err(error),
                };
                crate::updater_swap::sync_dir(&self.0)?;
                self.write(MAP, &serde_json::to_vec_pretty(&map)?)?;
                Ok(map)
            }
            Err(error) => Err(error),
        }
    }

    fn lock(&self) -> Result<crate::file_lease::Lease> {
        self.lock_with(cfg!(windows), |path| OpenOptions::new()
            .read(true).write(true).create(true).truncate(false).open(path))
    }

    fn lock_with(
        &self,
        windows: bool,
        mut open: impl FnMut(&Path) -> std::io::Result<File>,
    ) -> Result<crate::file_lease::Lease> {
        fs::create_dir_all(&self.0)?;
        let path = self.0.join(LOCK);
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            ensure!(
                !wait.is_zero(),
                "Timed out waiting for the voice song map lock"
            );
            ensure!(
                !fs::symlink_metadata(&path).is_ok_and(|meta| !meta.is_file()),
                "Unsafe voice song map lock"
            );
            match open(&path) {
                Ok(file) => match crate::file_lease::Lease::acquire(file) {
                    Ok(lease) => return Ok(lease),
                    Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                    Err(error) => return Err(error.into()),
                },
                // Windows can deny the open before we can acquire a range lock.
                Err(error) if windows && error.raw_os_error() == Some(32) => {}
                Err(error) => return Err(error.into()),
            }
            std::thread::sleep(
                deadline.saturating_duration_since(Instant::now()).min(Duration::from_millis(20)),
            );
        }
    }

    fn write(&self, name: &str, bytes: &[u8]) -> Result<()> {
        ensure!(bytes.len() as u64 <= LIMIT, "Voice song map is too large");
        let temp = self
            .0
            .join(format!(".{name}.{}.tmp", crate::drive_http::random_id()?));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)?;
            file.write_all(bytes)?;
            file.sync_all()?;
            drop(file);
            super::sidecar::replace(&temp, &self.0.join(name))?;
            crate::updater_swap::sync_dir(&self.0)
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }

    fn change<T>(&self, update: impl FnOnce(&mut Map) -> Result<(T, bool)>) -> Result<T> {
        let _lease = self.lock()?;
        let mut map = self.read_for_write()?;
        let previous = serde_json::to_vec_pretty(&map)?;
        let (result, changed) = update(&mut map)?;
        if changed {
            self.write(BACKUP, &previous)?;
            self.write(MAP, &serde_json::to_vec_pretty(&map)?)?;
        }
        Ok(result)
    }

    fn recover(&self) -> Result<()> {
        let pending = match self.read(MAP) {
            Ok(Some(map)) if !map.pending.is_empty() => map.pending,
            Ok(_) => return Ok(()),
            Err(error) if matches!(error.downcast_ref(), Some(MapProblem::Damaged)) => self
                .read(BACKUP)
                .ok()
                .flatten()
                .map_or_else(Vec::new, |map| map.pending),
            Err(error) => return Err(error),
        };
        let mut verified = BTreeMap::new();
        for publication in pending {
            match publication.state(false) {
                Ok(PublicationState::Published { to, alias }) => match sync_destination(&to) {
                    Ok(()) => {
                        verified
                            .insert(publication.token, PublicationState::Published { to, alias });
                    }
                    Err(error) => {
                        report("Pending voice song publication is not durable yet", &error)
                    }
                },
                Ok(PublicationState::Missing)
                    if !publication.writer_alive() =>
                {
                    verified.insert(publication.token, PublicationState::Missing);
                }
                Ok(_) => (),
                Err(error) => report(
                    "Pending voice song publication could not be verified",
                    &error,
                ),
            }
        }
        let published = self.change(|map| {
            let mut confirmed = Vec::new();
            let pending = std::mem::take(&mut map.pending);
            let count = pending.len();
            for publication in pending {
                match verified.get(&publication.token).filter(|&prior| {
                    publication
                        .state(false)
                        .as_ref()
                        .is_ok_and(|state| state == prior)
                }) {
                    Some(PublicationState::Published { to, alias }) => {
                        map.adopt(&publication, to.clone(), *alias);
                        confirmed.push(publication);
                    }
                    Some(PublicationState::Missing) => crate::diagnostics::info(
                        "voice-take",
                        "Cleared unused voice song publication",
                    ),
                    _ => map.pending.push(publication),
                }
            }
            Ok((confirmed, map.pending.len() != count))
        })?;
        for publication in published {
            publication.announce();
        }
        Ok(())
    }

    fn resolve(&self, path: &Path) -> Result<String> {
        let mut map = match self.read_for_lookup() {
            Ok(map) => map,
            Err(error) => {
                report(
                    "Could not read voice song map; using the original take ID",
                    &error,
                );
                return legacy_path(path);
            }
        };
        map.project(path);
        if let Some(id) = map.known(path)? {
            return Ok(id);
        }
        self.recover()?;
        self.change(|map| {
            if let Some(id) = map.known(path)? {
                return Ok((id, false));
            }
            let id = map.mint_or_return(path)?;
            crate::diagnostics::info(
                "voice-take",
                "Assigned take ownership at a reserved song path",
            );
            Ok((id, true))
        })
    }

    fn begin(&self, from: &Path, staged: &Path, to: &Path, kind: Kind) -> Result<Transfer> {
        // Looking up the source can require its own reserved-path write.
        let source_id = if kind == Kind::Copy {
            None
        } else {
            Some(self.resolve(from)?)
        };
        let directory = identity(staged);
        let token = crate::drive_http::random_id()?;
        let publication = self.change(|map| {
            let id = match source_id {
                Some(id) if kind == Kind::FirstSave && map.claimed_elsewhere(&id, from) => fresh()?,
                Some(id) => id,
                None => map.copy_id(to)?,
            };
            let publication = Publication {
                token,
                writer_pid: Some(std::process::id()),
                from: from.to_owned(),
                to: to.to_owned(),
                kind,
                id,
                directory,
            };
            map.pending.push(publication.clone());
            Ok((publication, true))
        })?;
        if kind != Kind::Copy {
            crate::diagnostics::info("voice-take", "Prepared voice song folder move");
        }
        Ok(Transfer {
            store: self.clone(),
            publication: Some(publication),
        })
    }

    fn confirm(&self, publication: &Publication) -> Result<()> {
        let mut publication = publication.clone();
        publication.to = canonical_folder(&publication.to)?
            .context("Published voice song destination could not be verified")?;
        ensure!(
            matches!(publication.state(true)?, PublicationState::Published { .. }),
            "Published voice song destination could not be verified"
        );
        sync_destination(&publication.to)?;
        let changed = self.change(|map| {
            let PublicationState::Published { to, alias } = publication.state(true)? else {
                anyhow::bail!("Published voice song destination could not be verified");
            };
            // Startup may have settled this publication while the writer was
            // returning. If it only removed the pending record, use our copy.
            if matches!(map.folders.get(&publication.to), Some(Entry::Owner { id }) if id == &publication.id)
                && !map.pending.iter().any(|p| p.token == publication.token)
            {
                return Ok((false, false));
            }
            map.pending.retain(|p| p.token != publication.token);
            map.adopt(&publication, to, alias);
            Ok((true, true))
        })?;
        if changed {
            publication.announce();
        }
        Ok(())
    }

    fn abandon(&self, publication: &Publication) -> Result<()> {
        // If publication actually crossed the filesystem boundary before the
        // caller failed, keep the journal so recovery can still attach it.
        if matches!(
            publication.state(false)?,
            PublicationState::Published { .. }
        ) {
            return Ok(());
        }
        self.change(|map| {
            let before = map.pending.len();
            map.pending.retain(|p| p.token != publication.token);
            Ok(((), before != map.pending.len()))
        })
    }
}

fn sync_destination(path: &Path) -> Result<()> {
    crate::updater_swap::sync_dir(path.parent().context("Missing publication parent")?)
}

#[cfg(test)]
#[path = "song_map_tests.rs"]
mod tests;
