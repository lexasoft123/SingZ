use super::*;
use downloads_core::Metadata as TorrentMetadata;
use std::collections::BTreeMap;

const METADATA: &[u8] =
    b"d4:infod6:lengthi4e4:name10:first.flac12:piece lengthi16384e6:pieces20:abcdefghijklmnopqrstee";

fn helper() -> PathBuf {
    PathBuf::from(
        std::env::var_os("SINGZ_GPUI_TORRENT_TEST_HELPER")
            .expect("Set SINGZ_GPUI_TORRENT_TEST_HELPER to the release helper from DL2"),
    )
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, (Vec<u8>, std::time::SystemTime)> {
    fn scan(
        root: &Path,
        path: &Path,
        rows: &mut BTreeMap<PathBuf, (Vec<u8>, std::time::SystemTime)>,
    ) {
        let info = path.metadata().unwrap();
        let data = if info.is_dir() {
            for entry in path.read_dir().unwrap() {
                scan(root, &entry.unwrap().path(), rows);
            }
            Vec::new()
        } else {
            fs::read(path).unwrap()
        };
        rows.insert(
            path.strip_prefix(root).unwrap().to_owned(),
            (data, info.modified().unwrap()),
        );
    }
    let mut rows = BTreeMap::new();
    scan(root, root, &mut rows);
    rows
}

struct Fixture {
    _scratch: Staging,
    electron: PathBuf,
    gpui: PathBuf,
    helper: PathBuf,
}

impl Fixture {
    fn create() -> Self {
        let scratch = Staging::create(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
        let electron = scratch.0.join("electron").join(DOWNLOADS);
        let gpui = scratch.0.join("gpui");
        let helper = helper();
        let ready_dir = electron.join("imports/12345-0");
        fs::create_dir_all(&ready_dir).unwrap();
        fs::create_dir_all(electron.join("metadata")).unwrap();
        fs::write(ready_dir.join("first.flac"), b"song").unwrap();
        fs::write(electron.join("metadata/12345.torrent"), METADATA).unwrap();
        let mut engine = EngineClient::new(helper.clone(), electron.clone());
        let existing = engine.queue().unwrap();
        assert_eq!(existing.downloads.len(), 1);
        assert_eq!(existing.downloads[0].state, DownloadState::Complete);
        let metadata = TorrentMetadata::from_bytes(METADATA.to_vec()).unwrap();
        engine.inspect("12346", &metadata).unwrap();
        engine.start("12346", 0).unwrap();
        engine.inspect("12347", &metadata).unwrap();
        engine.start("12347", 0).unwrap();
        engine.shutdown();
        let partial = electron.join("partial/12346");
        fs::create_dir_all(&partial).unwrap();
        fs::write(partial.join("0.payload"), b"unpublished test payload").unwrap();
        fs::write(
            electron.join("resume.bencode"),
            b"unpublished test resume bytes",
        )
        .unwrap();
        Self {
            _scratch: scratch,
            electron,
            gpui,
            helper,
        }
    }

    fn adopt(&self) -> Result<Outcome> {
        handover(&self.electron, &self.gpui, &self.helper)
    }

    fn live(&self) -> PathBuf {
        self.gpui.join(DOWNLOADS)
    }
}

#[test]
#[ignore = "requires the release torrent helper from DL2 and loopback-only process sandbox"]
fn copies_active_pending_and_ready_once_without_rewriting_queue_bytes() {
    let fixture = Fixture::create();
    let source = snapshot(&fixture.electron);
    assert_eq!(
        fixture.adopt().unwrap(),
        Outcome::Adopted(Receipt {
            version: 1,
            entries: 3,
            ready: 1,
            missing_ready: 0
        })
    );
    let live = fixture.live();
    assert_eq!(
        fs::read(live.join(QUEUE)).unwrap(),
        source[Path::new(QUEUE)].0
    );
    assert_eq!(
        fs::read(live.join("metadata/12346.torrent")).unwrap(),
        METADATA
    );
    assert_eq!(
        fs::read(live.join("imports/12345-0/first.flac")).unwrap(),
        b"song"
    );
    for excluded in ["partial", "resume.bencode", "engine.lock", "job.bencode"] {
        assert!(!live.join(excluded).exists());
    }
    assert!(live.join(RECEIPT).is_file());
    let before = snapshot(&live);
    assert_eq!(fixture.adopt().unwrap(), Outcome::AlreadyPresent);
    assert_eq!(snapshot(&live), before);
    assert_eq!(snapshot(&fixture.electron), source);
    let mut opened = EngineClient::new(fixture.helper.clone(), live);
    let queue = opened.queue().unwrap();
    assert!(queue.paused);
    assert_eq!(
        queue
            .downloads
            .iter()
            .map(|job| job.state)
            .collect::<Vec<_>>(),
        [
            DownloadState::Paused,
            DownloadState::Queued,
            DownloadState::Complete
        ]
    );
    assert_eq!(queue.downloads[0].done, 0);
}

#[test]
#[ignore = "requires the release torrent helper from DL2 and loopback-only process sandbox"]
fn corrupt_queue_is_quarantined_once_without_creating_the_live_root() {
    let fixture = Fixture::create();
    let malformed = b"d6:formati2e";
    fs::write(fixture.electron.join(QUEUE), malformed).unwrap();
    let source = snapshot(&fixture.electron);
    fs::create_dir(&fixture.gpui).unwrap();
    fs::write(fixture.gpui.join("sentinel"), b"unchanged").unwrap();
    for engine in [&fixture.helper, &fixture.gpui.join("absent-helper")] {
        assert_eq!(
            handover(&fixture.electron, &fixture.gpui, engine).unwrap(),
            Outcome::Quarantined
        );
        assert!(!fixture.live().exists());
        let files = fs::read_dir(fixture.gpui.join("torrent-handover-quarantine"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        assert_eq!(fs::read(&files[0]).unwrap(), malformed);
    }
    assert_eq!(snapshot(&fixture.electron), source);
    assert_eq!(
        fs::read(fixture.gpui.join("sentinel")).unwrap(),
        b"unchanged"
    );
}

#[test]
fn abandoned_stages_are_cleaned_under_the_lease_without_touching_live_validation() {
    let scratch = Staging::create(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
    let (work, lease) = private_work(&scratch.0).unwrap();
    assert!(private_work(&scratch.0).is_err());
    let stage = Staging::create(&work).unwrap();
    let abandoned = stage.0.clone();
    let lock = abandoned.join("engine.lock");
    let validation = OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .open(lock)
        .unwrap();
    validation.try_lock().unwrap();
    fs::write(abandoned.join("staged-payload"), b"fixture").unwrap();
    fs::write(work.join("unrelated"), b"keep").unwrap();
    drop(stage);
    assert!(abandoned.join("staged-payload").is_file());
    assert!(clear_abandoned_stages(&work).is_err());
    assert!(abandoned.join("staged-payload").is_file());
    validation.unlock().unwrap();
    drop(validation);
    clear_abandoned_stages(&work).unwrap();
    assert!(!abandoned.exists());
    assert_eq!(fs::read(work.join("unrelated")).unwrap(), b"keep");
    drop(lease);
    assert!(private_work(&scratch.0).is_ok());
}

#[test]
#[ignore = "requires the release torrent helper from DL2 and loopback-only process sandbox"]
fn missing_ready_item_is_reported_by_the_engine_as_removable_error() {
    let fixture = Fixture::create();
    fs::remove_file(fixture.electron.join("imports/12345-0/first.flac")).unwrap();
    let source = snapshot(&fixture.electron);
    assert_eq!(
        fixture.adopt().unwrap(),
        Outcome::Adopted(Receipt {
            version: 1,
            entries: 3,
            ready: 0,
            missing_ready: 1
        })
    );
    assert_eq!(snapshot(&fixture.electron), source);
    let mut client = EngineClient::new(fixture.helper.clone(), fixture.live());
    let queue = client.queue().unwrap();
    let missing = queue
        .downloads
        .iter()
        .find(|job| job.release == "12345")
        .unwrap();
    assert_eq!(missing.state, DownloadState::Error);
    assert_eq!(
        missing.error,
        "The downloaded file is missing or incomplete"
    );
    client.remove("12345", 0).unwrap();
    assert!(
        client
            .queue()
            .unwrap()
            .downloads
            .iter()
            .all(|job| job.release != "12345")
    );
    assert_eq!(snapshot(&fixture.electron), source);
}

#[test]
fn existing_destination_and_linked_import_sources_do_not_get_copied() {
    use std::os::unix::fs::symlink;
    let scratch = Staging::create(&std::env::temp_dir().canonicalize().unwrap()).unwrap();
    let electron = scratch.0.join("electron");
    let gpui = scratch.0.join("gpui");
    fs::create_dir(&electron).unwrap();
    fs::create_dir(&gpui).unwrap();
    fs::write(electron.join(QUEUE), b"fixture").unwrap();
    let outside = scratch.0.join("outside");
    fs::create_dir(&outside).unwrap();
    symlink(outside, electron.join("imports")).unwrap();
    let helper = scratch.0.join("unused-helper");
    assert!(handover(&electron, &gpui, &helper).is_err());
    assert!(!gpui.join(DOWNLOADS).exists());
    fs::create_dir(gpui.join(DOWNLOADS)).unwrap();
    let before = snapshot(&gpui);
    assert_eq!(
        handover(&electron, &gpui, &helper).unwrap(),
        Outcome::AlreadyPresent
    );
    assert_eq!(snapshot(&gpui), before);
}
