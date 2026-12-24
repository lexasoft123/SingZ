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
    fail_files: bool,
}
impl Transport for Fake {
    fn account(&mut self) -> Result<bool> {
        Ok(self.connected)
    }
    fn connect(&mut self, _: &Cancellation) -> Result<bool> {
        self.connected = true;
        Ok(true)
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
        if self.fail_files {
            return Err(rejected("load-failed"));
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
fn stopped_or_failed_inspection_stays_at_the_cursor() {
    let mut transport = Fake {
        pages: [SearchPage {
            releases: vec![release(1)],
            next_offset: 50,
            has_more: false,
        }]
        .into(),
        fail_files: true,
        ..Fake::default()
    };
    let mut finder = SongFinder::new("Artist", "Song", Format::All).unwrap();
    let cancel = Cancellation::default();
    assert!(finder.next(&mut transport, &cancel, |_| {}).is_err());
    assert_eq!(finder.progress.checked, 0);
    assert_eq!(transport.inspections, ["1"]);
    transport.fail_files = false;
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
