//! Platform-neutral downloads flow. A caller serializes actions on a worker
//! and can cancel the current action without queueing behind helper I/O.
use crate::site::{Cancellation, Release, SearchPage, SiteClient, cancelled};
use crate::{
    Download, DownloadState, EngineClient, Error, Inspection, Queue, ReadyFile, Result, TorrentFile,
};
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

pub const VISIBLE_MATCHES: usize = 100;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Page {
    Account,
    #[default]
    Search,
    Downloads,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SearchKind {
    #[default]
    Songs,
    Releases,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Format {
    #[default]
    All,
    Mp3,
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SongStage {
    #[default]
    Idle,
    Releases,
    Files,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SongMatch {
    pub release: Release,
    pub file: TorrentFile,
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SongProgress {
    pub matches: Vec<SongMatch>,
    pub match_count: usize,
    pub checked: usize,
    pub known: usize,
    pub has_more: bool,
    pub stopped: bool,
    pub stage: SongStage,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub page: Page,
    pub connected: bool,
    pub sign_in_unfinished: bool,
    pub kind: SearchKind,
    pub format: Format,
    pub queue: Queue,
    pub restarted: bool,
    pub releases: Vec<Release>,
    pub searched: bool,
    pub more_releases: bool,
    pub listing: Option<(Release, Inspection)>,
    pub selected: Option<u16>,
    pub songs: Option<SongProgress>,
    pub error: Option<Issue>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Issue {
    /// A locale-catalog key suffix. No request or response body is logged.
    pub key: &'static str,
    pub detail: String,
}

impl Issue {
    pub fn engine_message(message: &str) -> Self {
        let lower = message.to_ascii_lowercase();
        let key = if lower.contains("missing or incomplete") {
            "fileMissing"
        } else if lower == "queued torrent metadata has changed"
            || lower.contains("saved") && (lower.contains("data") || lower.contains("torrent"))
        {
            "savedDataBroken"
        } else if lower.contains("cannot write")
            || lower.contains("cannot finish")
            || lower.contains("cannot save the torrent download")
        {
            "diskSpace"
        } else if lower.contains("download failed") {
            "transferFailed"
        } else if lower.contains("could not start") || lower.contains("cannot start") {
            "cannotStart"
        } else {
            "generic"
        };
        Self {
            key,
            detail: message
                .chars()
                .filter(|ch| !ch.is_control())
                .take(200)
                .collect(),
        }
    }

    pub fn from_error(error: Error) -> Self {
        match error {
            Error::Helper { code, message } => match code.as_str() {
                "engine" => Self::engine_message(&message),
                "session-expired" | "login-required" => issue("sessionExpired"),
                "challenge" => issue("challenge"),
                "check-not-finished" => issue("checkNotFinished"),
                "unfamiliar-page" | "search-failed" => issue("unfamiliarPage"),
                "load-failed" | "load-timeout" | "timeout" => issue("unreachable"),
                "blocked-origin" => issue("redirected"),
                "invalid-search-chars" => issue("unsupportedChars"),
                "release-changed" => issue("releaseChanged"),
                "no-mp3" => issue("noMp3"),
                "select-one" => issue("selectOne"),
                "root-busy" => issue("rootBusy"),
                "unavailable" => issue("engineMissing"),
                "webview2-missing" => issue("webview2Missing"),
                "invalid-search" => issue("invalidSearch"),
                "search-stalled" => issue("searchStalled"),
                // Site error codes are allowed, but page text is never shown
                // as a trusted error from an unrecognized response.
                _ => issue("unknown"),
            },
            Error::Unavailable => issue("engineMissing"),
            Error::Timeout => issue("helperTimeout"),
            Error::Interrupted => issue("restarted"),
            Error::InvalidMetadata => issue("cannotStart"),
            Error::InvalidSelection => issue("invalidSearch"),
            Error::UnsafePath | Error::Transport(_) | Error::Protocol => issue("unknown"),
        }
    }
}

fn issue(key: &'static str) -> Issue {
    Issue {
        key,
        detail: String::new(),
    }
}
fn rejected(code: &str) -> Error {
    Error::Helper {
        code: code.into(),
        message: String::new(),
    }
}
fn was_cancelled(error: &Error) -> bool {
    matches!(error, Error::Helper { code, .. } if code == "cancelled")
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub release: String,
    pub index: u16,
}
impl From<&Download> for Selection {
    fn from(job: &Download) -> Self {
        Self {
            release: job.release.clone(),
            index: job.index,
        }
    }
}

#[derive(Clone, Debug)]
pub enum Action {
    Initialize { downloads: bool },
    Poll,
    Account,
    Connect,
    OpenCheck { title: String },
    Logout,
    Browse,
    Downloads,
    Kind(SearchKind),
    Format(Format),
    SongSearch { artist: String, title: String },
    MoreSongs,
    ReleaseSearch(String),
    MoreReleases,
    Choose(Release),
    Select(u16),
    AddSelected,
    AddSong(SongMatch),
    Pause,
    Resume,
    Cancel(Selection),
    Remove(Selection),
    Open(Selection),
}

pub trait Transport {
    fn account(&mut self) -> Result<bool>;
    fn connect(&mut self, cancel: &Cancellation) -> Result<bool>;
    fn open_check(&mut self, title: &str, cancel: &Cancellation) -> Result<bool>;
    fn logout(&mut self) -> Result<()>;
    fn search(&mut self, query: &str, offset: u32, cancel: &Cancellation) -> Result<SearchPage>;
    fn files(&mut self, release: &str, cancel: &Cancellation) -> Result<Inspection>;
    fn queue(&mut self) -> Result<Queue>;
    fn start(&mut self, file: &Selection) -> Result<()>;
    fn pause(&mut self) -> Result<()>;
    fn resume(&mut self) -> Result<()>;
    fn cancel(&mut self, file: &Selection) -> Result<()>;
    fn remove(&mut self, file: &Selection) -> Result<()>;
    fn open(&mut self, file: &Selection) -> Result<ReadyFile>;
    fn take_restart_notice(&mut self) -> bool {
        false
    }
}

pub struct Helpers {
    pub engine: EngineClient,
    pub site: SiteClient,
}
impl Transport for Helpers {
    fn account(&mut self) -> Result<bool> {
        self.site.account()
    }
    fn connect(&mut self, cancel: &Cancellation) -> Result<bool> {
        self.site.connect(cancel)
    }
    fn open_check(&mut self, title: &str, cancel: &Cancellation) -> Result<bool> {
        self.site.open_check(title, cancel)
    }
    fn logout(&mut self) -> Result<()> {
        self.site.logout()
    }
    fn search(&mut self, query: &str, offset: u32, cancel: &Cancellation) -> Result<SearchPage> {
        self.site.search(query, offset, cancel)
    }
    fn files(&mut self, release: &str, cancel: &Cancellation) -> Result<Inspection> {
        let metadata = self.site.metadata(release, cancel)?;
        if cancel.cancelled() {
            return Err(cancelled());
        }
        self.engine.inspect(release, &metadata)
    }
    fn queue(&mut self) -> Result<Queue> {
        self.engine.queue()
    }
    fn start(&mut self, file: &Selection) -> Result<()> {
        self.engine.start(&file.release, file.index).map(|_| ())
    }
    fn pause(&mut self) -> Result<()> {
        self.engine.pause().map(|_| ())
    }
    fn resume(&mut self) -> Result<()> {
        self.engine.resume().map(|_| ())
    }
    fn cancel(&mut self, file: &Selection) -> Result<()> {
        self.engine
            .cancel(Some((&file.release, file.index)))
            .map(|_| ())
    }
    fn remove(&mut self, file: &Selection) -> Result<()> {
        self.engine.remove(&file.release, file.index).map(|_| ())
    }
    fn open(&mut self, file: &Selection) -> Result<ReadyFile> {
        self.engine.consume(&file.release, file.index)
    }
    fn take_restart_notice(&mut self) -> bool {
        self.engine.take_restart_notice()
    }
}

pub struct TorrentFlow<T> {
    pub state: State,
    pub transport: T,
    finder: Option<SongFinder>,
    query: String,
    offset: u32,
}

impl<T: Transport> TorrentFlow<T> {
    pub fn new(transport: T) -> Self {
        Self {
            state: State::default(),
            transport,
            finder: None,
            query: String::new(),
            offset: 0,
        }
    }

    pub fn dispatch(
        &mut self,
        action: Action,
        cancel: &Cancellation,
        mut update: impl FnMut(&State),
    ) -> Option<ReadyFile> {
        let poll = matches!(action, Action::Poll);
        if !poll {
            self.state.error = None;
        }
        let result = self.apply(action, cancel, &mut update);
        self.state.restarted |= self.transport.take_restart_notice();
        match result {
            Ok(file) => file,
            Err(error) => {
                if !was_cancelled(&error) && !cancel.cancelled() {
                    let issue = Issue::from_error(error);
                    if issue.key == "sessionExpired" {
                        self.state.connected = false;
                    }
                    self.state.error = Some(issue);
                }
                None
            }
        }
    }

    fn apply(
        &mut self,
        action: Action,
        cancel: &Cancellation,
        update: &mut impl FnMut(&State),
    ) -> Result<Option<ReadyFile>> {
        match action {
            Action::Initialize { downloads } => {
                self.state = State {
                    queue: std::mem::take(&mut self.state.queue),
                    connected: self.state.connected,
                    restarted: self.state.restarted,
                    ..State::default()
                };
                self.clear_search();
                self.state.queue = self.transport.queue()?;
                if downloads || !self.state.queue.downloads.is_empty() {
                    self.state.page = Page::Downloads;
                    update(&self.state);
                }
                self.state.connected = self.transport.account()?;
                if self.state.page != Page::Downloads {
                    self.browse();
                }
            }
            Action::Poll => self.state.queue = self.transport.queue()?,
            Action::Account => self.state.page = Page::Account,
            Action::Connect => {
                self.state.sign_in_unfinished = false;
                self.state.connected = self.transport.connect(cancel)?;
                self.state.sign_in_unfinished = !self.state.connected;
                if self.state.connected && !self.state.queue.downloads.is_empty() {
                    self.state.page = Page::Downloads;
                } else {
                    self.browse();
                }
            }
            Action::OpenCheck { title } => {
                self.state.connected = self.transport.open_check(&title, cancel)?;
                if !self.state.connected {
                    self.state.error = Some(issue("sessionExpired"));
                }
            }
            Action::Logout => {
                self.transport.logout()?;
                self.state.connected = false;
                self.state.sign_in_unfinished = false;
                self.clear_search();
                self.state.page = Page::Account;
            }
            Action::Browse => self.browse(),
            Action::Downloads => self.state.page = Page::Downloads,
            Action::Kind(kind) => {
                if kind != self.state.kind {
                    self.state.kind = kind;
                    self.clear_search();
                }
            }
            Action::Format(format) => {
                if format != self.state.format {
                    self.state.format = format;
                    self.clear_search();
                }
            }
            Action::SongSearch { artist, title } => {
                let finder = SongFinder::new(&artist, &title, self.state.format)?;
                self.state.songs = None;
                self.finder = Some(finder);
                self.find_songs(cancel, update)?;
            }
            Action::MoreSongs => self.find_songs(cancel, update)?,
            Action::ReleaseSearch(query) => self.search(&query, false, cancel)?,
            Action::MoreReleases => self.search(&self.query.clone(), true, cancel)?,
            Action::Choose(release) => {
                let mut listing = self.transport.files(&release.id, cancel)?;
                if cancel.cancelled() {
                    return Err(cancelled());
                }
                if self.state.format == Format::Mp3 {
                    listing.files.retain(is_mp3);
                    if listing.files.is_empty() {
                        return Err(rejected("no-mp3"));
                    }
                }
                self.state.listing = Some((release, listing));
                self.state.selected = None;
            }
            Action::Select(index) => {
                if self.state.listing.as_ref().is_some_and(|(_, listing)| {
                    listing.files.iter().any(|file| file.index == index)
                }) {
                    self.state.selected = Some(index);
                }
            }
            Action::AddSelected => {
                let (release, listing) = self
                    .state
                    .listing
                    .as_ref()
                    .ok_or_else(|| rejected("select-one"))?;
                let index = self.state.selected.ok_or_else(|| rejected("select-one"))?;
                let file = listing
                    .files
                    .iter()
                    .find(|file| file.index == index)
                    .ok_or_else(|| rejected("select-one"))?;
                self.add_song(
                    SongMatch {
                        release: release.clone(),
                        file: file.clone(),
                    },
                    cancel,
                )?;
            }
            Action::AddSong(song) => self.add_song(song, cancel)?,
            Action::Pause => {
                self.transport.pause()?;
                self.refresh_downloads()?;
            }
            Action::Resume => {
                self.transport.resume()?;
                self.refresh_downloads()?;
            }
            Action::Cancel(file) => {
                self.transport.cancel(&file)?;
                self.refresh_downloads()?;
            }
            Action::Remove(file) => {
                self.transport.remove(&file)?;
                self.refresh_downloads()?;
            }
            Action::Open(file) => return self.transport.open(&file).map(Some),
        }
        Ok(None)
    }

    fn browse(&mut self) {
        self.state.page = if self.state.connected {
            Page::Search
        } else {
            Page::Account
        };
    }

    fn clear_search(&mut self) {
        self.finder = None;
        self.query.clear();
        self.offset = 0;
        self.state.songs = None;
        self.state.releases.clear();
        self.state.searched = false;
        self.state.more_releases = false;
        self.state.listing = None;
        self.state.selected = None;
    }

    fn find_songs(&mut self, cancel: &Cancellation, update: &mut impl FnMut(&State)) -> Result<()> {
        let Some(finder) = self.finder.as_mut() else {
            return Ok(());
        };
        finder.next(&mut self.transport, cancel, |progress| {
            self.state.songs = Some(progress.clone());
            update(&self.state);
        })
    }

    fn search(&mut self, query: &str, more: bool, cancel: &Cancellation) -> Result<()> {
        let query = query.trim();
        let sent = query_for_format(query, self.state.format)?;
        let offset = if more { self.offset } else { 0 };
        let page = self.transport.search(&sent, offset, cancel)?;
        if cancel.cancelled() {
            return Err(cancelled());
        }
        validate_advance(&page, offset)?;
        if !more {
            self.state.releases.clear();
        }
        for release in page.releases {
            if let Some(old) = self
                .state
                .releases
                .iter_mut()
                .find(|entry| entry.id == release.id)
            {
                *old = release;
            } else {
                self.state.releases.push(release);
            }
        }
        self.state
            .releases
            .sort_by_key(|release| std::cmp::Reverse(release.seeders));
        self.query = query.to_owned();
        self.offset = page.next_offset;
        self.state.more_releases = page.has_more;
        self.state.searched = true;
        self.state.listing = None;
        self.state.selected = None;
        self.state.page = Page::Search;
        Ok(())
    }

    fn add_song(&mut self, song: SongMatch, cancel: &Cancellation) -> Result<()> {
        let file = Selection {
            release: song.release.id,
            index: song.file.index,
        };
        if already_queued(&self.state.queue, &file) {
            return self.refresh_downloads();
        }
        // Metadata may have changed since inspection or been replaced by a
        // different search. Never start a remembered index on its own.
        let fresh = self.transport.files(&file.release, cancel)?;
        if cancel.cancelled() {
            return Err(cancelled());
        }
        if !fresh.files.contains(&song.file) {
            return Err(rejected("release-changed"));
        }
        self.transport.start(&file)?;
        self.refresh_downloads()
    }

    fn refresh_downloads(&mut self) -> Result<()> {
        self.state.queue = self.transport.queue()?;
        self.state.page = Page::Downloads;
        Ok(())
    }
}

pub fn already_queued(queue: &Queue, selection: &Selection) -> bool {
    queue.downloads.iter().any(|job| {
        job.release == selection.release
            && job.index == selection.index
            && job.state != DownloadState::Error
    })
}

fn is_mp3(file: &TorrentFile) -> bool {
    file.name
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("mp3"))
}

fn query_for_format(value: &str, format: Format) -> Result<String> {
    let limit = if format == Format::Mp3 { 195 } else { 200 };
    if value.trim().is_empty() || value.encode_utf16().count() > limit {
        return Err(rejected("invalid-search"));
    }
    Ok(match format {
        Format::All => value.to_owned(),
        Format::Mp3 => format!("{value} mp3"),
    })
}

fn words(value: &str) -> Vec<String> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+").expect("valid word pattern"));
    let value = value.nfkd().collect::<String>().to_lowercase();
    let value: String = value.chars().filter(|ch| !is_combining_mark(*ch)).collect();
    WORD.find_iter(&value)
        .map(|item| item.as_str().to_owned())
        .collect()
}

fn basename_matches(name: &str, wanted: &[String]) -> bool {
    let basename = name
        .rsplit_once('.')
        .filter(|(_, suffix)| !suffix.is_empty())
        .map_or(name, |(basename, _)| basename);
    let present: HashSet<_> = words(basename).into_iter().collect();
    !wanted.is_empty() && wanted.iter().all(|word| present.contains(word))
}

pub fn song_matches(name: &str, title: &str) -> bool {
    basename_matches(name, &words(title))
}

struct SongFinder {
    query: String,
    title: Vec<String>,
    format: Format,
    releases: Vec<Release>,
    seen: HashSet<String>,
    offset: u32,
    more_pages: bool,
    progress: SongProgress,
}

impl SongFinder {
    fn new(artist: &str, title: &str, format: Format) -> Result<Self> {
        let artist = artist.trim();
        let normalized = words(title.trim());
        if artist.encode_utf16().count() > 195
            || normalized.is_empty()
            || title.trim().encode_utf16().count() > 200
        {
            return Err(rejected("invalid-search"));
        }
        Ok(Self {
            query: query_for_format(artist, format)?,
            title: normalized,
            format,
            releases: Vec::new(),
            seen: HashSet::new(),
            offset: 0,
            more_pages: true,
            progress: SongProgress {
                has_more: true,
                ..SongProgress::default()
            },
        })
    }

    fn next(
        &mut self,
        transport: &mut impl Transport,
        cancel: &Cancellation,
        mut update: impl FnMut(&SongProgress),
    ) -> Result<()> {
        self.progress.stopped = false;
        let result = self.batch(transport, cancel, &mut update);
        self.progress.stopped = cancel.cancelled();
        self.progress.stage = SongStage::Idle;
        update(&self.progress);
        result
    }

    fn batch(
        &mut self,
        transport: &mut impl Transport,
        cancel: &Cancellation,
        update: &mut impl FnMut(&SongProgress),
    ) -> Result<()> {
        let stop = self.progress.checked + 10;
        let mut pages = 0;
        while !cancel.cancelled() && self.progress.checked < stop {
            if self.progress.checked == self.releases.len() {
                if !self.more_pages || pages == 2 {
                    break;
                }
                self.progress.stage = SongStage::Releases;
                update(&self.progress);
                let mut result = transport.search(&self.query, self.offset, cancel)?;
                if cancel.cancelled() {
                    break;
                }
                validate_advance(&result, self.offset)?;
                self.offset = result.next_offset;
                self.more_pages = result.has_more;
                result
                    .releases
                    .sort_by_key(|release| std::cmp::Reverse(release.seeders));
                self.releases.extend(
                    result
                        .releases
                        .into_iter()
                        .filter(|release| self.seen.insert(release.id.clone())),
                );
                self.progress.known = self.releases.len();
                self.progress.has_more =
                    self.progress.checked < self.progress.known || self.more_pages;
                pages += 1;
                update(&self.progress);
                continue;
            }
            self.progress.stage = SongStage::Files;
            update(&self.progress);
            let release = &self.releases[self.progress.checked];
            let files = match transport.files(&release.id, cancel) {
                Ok(listing) => listing.files,
                Err(Error::Helper { code, message })
                    if code == "engine"
                        && message
                            .to_ascii_lowercase()
                            .contains("no supported audio files") =>
                {
                    Vec::new()
                }
                Err(error) => return Err(error),
            };
            if cancel.cancelled() {
                break;
            }
            for file in files {
                if (self.format == Format::All || is_mp3(&file))
                    && basename_matches(&file.name, &self.title)
                {
                    self.progress.match_count += 1;
                    self.progress.matches.push(SongMatch {
                        release: release.clone(),
                        file,
                    });
                }
            }
            self.progress.matches.sort_by(|left, right| {
                right
                    .release
                    .seeders
                    .cmp(&left.release.seeders)
                    .then_with(|| left.release.id.cmp(&right.release.id))
                    .then_with(|| {
                        left.file
                            .path
                            .to_lowercase()
                            .cmp(&right.file.path.to_lowercase())
                    })
            });
            self.progress.matches.truncate(VISIBLE_MATCHES);
            self.progress.checked += 1;
            self.progress.has_more = self.progress.checked < self.progress.known || self.more_pages;
            update(&self.progress);
        }
        Ok(())
    }
}

fn validate_advance(page: &SearchPage, offset: u32) -> Result<()> {
    if page.has_more && page.next_offset <= offset {
        return Err(rejected("search-stalled"));
    }
    Ok(())
}

#[cfg(test)]
#[path = "flow_tests.rs"]
mod tests;
