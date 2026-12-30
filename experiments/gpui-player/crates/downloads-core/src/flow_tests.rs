use super::*;
use serde::Deserialize;
use std::collections::VecDeque;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cases {
    song_names: Vec<SongName>,
    batches: Batches,
    flow: Vec<Transition>,
}
#[derive(Deserialize)]
struct SongName {
    name: String,
    title: String,
    matches: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transition {
    connected: bool,
    queued: bool,
    initial: String,
    connected_view: String,
    logged_out_view: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batches {
    artist: String,
    title: String,
    query: String,
    offsets: Vec<u32>,
    pages: Vec<Batch>,
    files: Vec<TorrentFile>,
    expected_checked: Vec<usize>,
    expected_inspections: Vec<String>,
    expected_match_order: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    ids: Vec<u32>,
    next_offset: u32,
    has_more: bool,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!(
        "../../../../../tests/shared/torrent/flow-cases.json"
    ))
    .unwrap()
}

#[derive(Default)]
struct Fake {
    connected: bool,
    queue: Queue,
    pages: VecDeque<SearchPage>,
    search: Vec<(String, u32)>,
    files: Vec<TorrentFile>,
    inspections: Vec<String>,
    starts: usize,
    file_error: Option<&'static str>,
    check_result: Option<Result<bool>>,
    check_titles: Vec<String>,
}
impl Transport for Fake {
    fn account(&mut self) -> Result<bool> {
        Ok(self.connected)
    }
    fn connect(&mut self, _: &Cancellation) -> Result<bool> {
        self.connected = true;
        Ok(true)
    }
    fn open_check(&mut self, title: &str, _: &Cancellation) -> Result<bool> {
        self.check_titles.push(title.into());
        self.check_result.take().unwrap_or(Ok(self.connected))
    }
    fn logout(&mut self) -> Result<()> {
        self.connected = false;
        Ok(())
    }
    fn search(&mut self, query: &str, offset: u32, _: &Cancellation) -> Result<SearchPage> {
        self.search.push((query.to_owned(), offset));
        Ok(self.pages.pop_front().unwrap())
    }
    fn files(&mut self, release: &str, _: &Cancellation) -> Result<Inspection> {
        self.inspections.push(release.to_owned());
        if let Some(code) = self.file_error {
            return Err(rejected(code));
        }
        Ok(Inspection {
            name: "Release".into(),
            total: 0,
            files: self.files.clone(),
        })
    }
    fn queue(&mut self) -> Result<Queue> {
        Ok(self.queue.clone())
    }
    fn start(&mut self, _: &Selection) -> Result<()> {
        self.starts += 1;
        Ok(())
    }
    fn pause(&mut self) -> Result<()> {
        Ok(())
    }
    fn resume(&mut self) -> Result<()> {
        Ok(())
    }
    fn cancel(&mut self, _: &Selection) -> Result<()> {
        Ok(())
    }
    fn remove(&mut self, _: &Selection) -> Result<()> {
        Ok(())
    }
    fn open(&mut self, _: &Selection) -> Result<ReadyFile> {
        panic!("No fixture calls consume")
    }
}
fn release(id: u32) -> Release {
    Release {
        id: id.to_string(),
        title: "Release".into(),
        seeders: id,
        size: 0,
    }
}
fn job() -> Download {
    Download {
        release: "7".into(),
        index: 0,
        name: "Song.wav".into(),
        size: 12,
        done: 0,
        speed: 0,
        state: DownloadState::Paused,
        error: String::new(),
    }
}
fn page_name(page: Page) -> &'static str {
    match page {
        Page::Account => "account",
        Page::Search => "search",
        Page::Downloads => "download",
    }
}

#[test]
fn opening_clears_the_previous_search_and_sign_in_warning_but_keeps_the_queue() {
    let task = job();
    let mut flow = TorrentFlow::new(Fake {
        connected: true,
        queue: Queue { paused: true, downloads: vec![task.clone()] },
        ..Fake::default()
    });
    flow.state.page = Page::Account;
    flow.state.kind = SearchKind::Releases;
    flow.state.format = Format::Mp3;
    flow.state.sign_in_unfinished = true;
    flow.state.restarted = true;
    flow.state.searched = true;
    flow.state.releases.push(release(7));
    flow.state.listing = Some((release(7), Inspection { name: "Fixture".into(), files: vec![], total: 0 }));
    flow.state.selected = Some(0);
    flow.query = "old query".into();
    flow.offset = 10;

    flow.dispatch(Action::Initialize { downloads: false }, &Cancellation::default(), |_| {});

    assert_eq!(flow.state.page, Page::Downloads);
    assert_eq!(flow.state.queue.downloads, [task]);
    assert!(flow.state.queue.paused && flow.state.connected);
    assert!(flow.state.restarted, "Reopening hid the engine restart notice");
    assert!(!flow.state.sign_in_unfinished && !flow.state.searched);
    assert_eq!(flow.state.kind, SearchKind::Songs);
    assert_eq!(flow.state.format, Format::All);
    assert!(flow.state.listing.is_none() && flow.state.releases.is_empty() && flow.state.selected.is_none());
    assert!(flow.query.is_empty());
    assert_eq!(flow.offset, 0);

    flow.transport.connected = false;
    let mut before_account = None;
    flow.dispatch(Action::Initialize { downloads: false }, &Cancellation::default(), |state| {
        before_account = Some((state.connected, state.restarted));
    });
    assert_eq!(before_account, Some((true, true)), "The queue snapshot lost the known account or restart state");
    assert!(!flow.state.connected, "The account reply did not replace the previous sign-in state");
}

#[test]
fn shared_song_names() {
    for input in cases().song_names {
        assert_eq!(
            song_matches(&input.name, &input.title),
            input.matches,
            "{}",
            input.name
        );
    }
}

#[test]
fn shared_song_batches_preserve_order_and_cursor() {
    let case = cases().batches;
    let pages = case
        .pages
        .into_iter()
        .map(|page| SearchPage {
            releases: page.ids.into_iter().map(release).collect(),
            next_offset: page.next_offset,
            has_more: page.has_more,
        })
        .collect();
    let mut fake = Fake {
        pages,
        files: case.files,
        ..Fake::default()
    };
    let mut finder = SongFinder::new(&case.artist, &case.title, Format::Mp3).unwrap();
    for checked in case.expected_checked {
        finder
            .next(&mut fake, &Cancellation::default(), |_| {})
            .unwrap();
        assert_eq!(finder.progress.checked, checked);
    }
    assert!(!finder.progress.has_more);
    assert_eq!(
        fake.search,
        case.offsets
            .into_iter()
            .map(|offset| (case.query.clone(), offset))
            .collect::<Vec<_>>()
    );
    assert_eq!(fake.inspections, case.expected_inspections);
    assert_eq!(
        finder
            .progress
            .matches
            .iter()
            .map(|song| &song.release.id)
            .collect::<Vec<_>>(),
        case.expected_match_order.iter().collect::<Vec<_>>()
    );
    assert!(
        finder
            .progress
            .matches
            .iter()
            .all(|song| song.file.index == 1)
    );
    assert_eq!(fake.starts, 0);
}

#[test]
fn shared_account_transitions() {
    for case in cases().flow {
        let fake = Fake {
            connected: case.connected,
            queue: Queue {
                paused: true,
                downloads: case.queued.then(job).into_iter().collect(),
            },
            ..Fake::default()
        };
        let mut flow = TorrentFlow::new(fake);
        let cancel = Cancellation::default();
        flow.dispatch(Action::Initialize { downloads: false }, &cancel, |_| {});
        assert_eq!(page_name(flow.state.page), case.initial);
        assert_eq!(flow.state.format, Format::All);
        assert_eq!(flow.state.kind, SearchKind::Songs);
        flow.dispatch(Action::Connect, &cancel, |_| {});
        assert_eq!(page_name(flow.state.page), case.connected_view);
        flow.dispatch(Action::Logout, &cancel, |_| {});
        assert_eq!(page_name(flow.state.page), case.logged_out_view);
        assert!(!flow.state.connected);
    }
}

#[test]
fn open_check_updates_the_account_without_repeating_the_stopped_request() {
    for (result, connected, error) in [
        (Ok(true), true, None),
        (Ok(false), false, Some("sessionExpired")),
        (Err(rejected("check-not-finished")), true, Some("checkNotFinished")),
    ] {
        let mut flow = TorrentFlow::new(Fake {
            connected: true,
            pages: [SearchPage {
                releases: vec![release(7)],
                next_offset: 50,
                has_more: false,
            }]
            .into(),
            file_error: Some("challenge"),
            check_result: Some(result),
            ..Fake::default()
        });
        let cancel = Cancellation::default();
        flow.dispatch(Action::Initialize { downloads: false }, &cancel, |_| {});
        flow.dispatch(
            Action::SongSearch { artist: "Artist".into(), title: "Song".into() },
            &cancel,
            |_| {},
        );
        assert_eq!(
            flow.state.error.as_ref().map(|issue| issue.key),
            Some("challenge")
        );
        let progress = flow.state.songs.clone();
        assert_eq!(flow.transport.search.len(), 1);
        assert_eq!(flow.transport.inspections, ["7"]);

        flow.dispatch(Action::OpenCheck { title: "Fixture check".into() }, &cancel, |_| {});
        assert_eq!(flow.transport.check_titles, ["Fixture check"]);
        assert_eq!(flow.state.connected, connected);
        assert_eq!(flow.state.error.as_ref().map(|issue| issue.key), error);
        assert_eq!(flow.state.page, Page::Search);
        assert_eq!(flow.state.songs, progress);
        assert_eq!(flow.transport.search.len(), 1);
        assert_eq!(flow.transport.inspections, ["7"]);
        assert_eq!(flow.transport.starts, 0);
    }
}

#[test]
fn stopped_or_failed_inspection_stays_at_the_cursor() {
    let mut transport = Fake {
        pages: [SearchPage {
            releases: vec![release(1)],
            next_offset: 50,
            has_more: false,
        }]
        .into(),
        file_error: Some("load-failed"),
        ..Fake::default()
    };
    let mut finder = SongFinder::new("Artist", "Song", Format::All).unwrap();
    let cancel = Cancellation::default();
    assert!(finder.next(&mut transport, &cancel, |_| {}).is_err());
    assert_eq!(finder.progress.checked, 0);
    assert_eq!(transport.inspections, ["1"]);
    transport.file_error = None;
    finder
        .next(&mut transport, &cancel, |progress| {
            if progress.stage == SongStage::Files {
                cancel.cancel();
            }
        })
        .unwrap();
    assert_eq!(finder.progress.checked, 0);
    assert!(finder.progress.stopped);
    finder
        .next(&mut transport, &Cancellation::default(), |_| {})
        .unwrap();
    assert_eq!(finder.progress.checked, 1);
    assert!(!finder.progress.has_more);
}

#[test]
fn changed_selection_cannot_start_a_different_song() {
    let files = cases().batches.files;
    let song = SongMatch {
        release: release(7),
        file: files[1].clone(),
    };
    let mut flow = TorrentFlow::new(Fake {
        files,
        ..Fake::default()
    });
    flow.transport.files[1].size += 1;
    flow.dispatch(
        Action::AddSong(song.clone()),
        &Cancellation::default(),
        |_| {},
    );
    assert_eq!(flow.state.error.as_ref().unwrap().key, "releaseChanged");
    assert_eq!(flow.transport.starts, 0);
    flow.transport.files[1] = song.file.clone();
    flow.dispatch(Action::AddSong(song), &Cancellation::default(), |_| {});
    assert_eq!(flow.transport.starts, 1);
    assert_eq!(flow.state.page, Page::Downloads);
}
