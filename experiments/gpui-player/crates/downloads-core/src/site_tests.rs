use super::*;

const FAKE: &str = r#"
import json, sys
from pathlib import Path
root, mode = Path(sys.argv[1]), sys.argv[2]
pending = None

def reply(request, data, version=1):
    print(json.dumps({'v': version, 'id': request['id'], 'ok': True, 'data': data}), flush=True)

def fail(request, code):
    print(json.dumps({'v': 1, 'id': request['id'], 'ok': False, 'error': {'code': code, 'message': code}}), flush=True)

for line in sys.stdin:
    request = json.loads(line)
    op = request['op']
    if op == 'hello':
        reply(request, {'protocol': 1, 'sourceStamp': 'a' * 64, 'commands': ['hello', 'account', 'connect', 'logout', 'search', 'metadata', 'abort', 'shutdown']}, 2 if mode == 'wrong-version' else 1)
    elif op == 'account':
        reply(request, {'connected': True})
    elif op == 'search':
        if mode in ('abort', 'bad-abort'):
            pending = request
            root.touch()
            continue
        title = 'z' * (1024 * 1024) if mode == 'oversized' else 'Release'
        release = {'id': '../1' if mode == 'invalid-id' else '123', 'seeders': 5, 'title': title, 'size': 0}
        reply(request, {'releases': [release] * (51 if mode == 'too-many' else 1), 'hasMore': mode == 'stalled', 'nextOffset': 0 if mode == 'stalled' else 50})
    elif op == 'metadata':
        reply(request, {'metadata': 'not base64' if mode == 'bad-metadata' else 'ZGU='})
    elif op == 'abort':
        assert pending is not None
        fail(pending, 'cancelled')
        reply(request, {'aborted': mode != 'bad-abort'})
        pending = None
    elif op == 'shutdown':
        reply(request, {})
        break
"#;

fn fixture(mode: &'static str) -> (tempfile::TempDir, PathBuf, SiteClient) {
    let scratch = tempfile::tempdir().unwrap();
    let marker = scratch.path().join("received");
    let root = crate::native_root_path(scratch.path().canonicalize().unwrap())
        .unwrap()
        .join("queue");
    let name = if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    };
    let python = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|location| location.join(name))
        .find(|path| path.is_absolute() && path.is_file())
        .expect("Python 3 on PATH for the fake site helper");
    let mut client = SiteClient::new(python.clone(), root);
    let event = marker.clone();
    client.launch = Box::new(move |_| {
        let mut command = Command::new(&python);
        command
            .env_clear()
            .args(["-u", "-c", FAKE])
            .arg(&event)
            .arg(mode);
        command
    });
    (scratch, marker, client)
}

#[test]
fn validates_version_pages_and_metadata() {
    let cancel = Cancellation::default();
    let (_scratch, _, mut normal) = fixture("normal");
    assert!(normal.account().unwrap());
    assert_eq!(
        normal.search("Song", 0, &cancel).unwrap().releases[0].id,
        "123"
    );
    assert_eq!(normal.metadata("123", &cancel).unwrap().0, b"de");
    let (_scratch, _, mut version) = fixture("wrong-version");
    assert!(matches!(version.account(), Err(Error::Unavailable)));
    for input in ["invalid-id", "oversized", "too-many"] {
        let (_scratch, _, mut client) = fixture(input);
        assert!(
            matches!(client.search("Song", 0, &cancel), Err(Error::Protocol)),
            "{input}"
        );
    }
    let (_scratch, _, mut stalled) = fixture("stalled");
    assert!(
        matches!(stalled.search("Song", 0, &cancel), Err(Error::Helper { code, .. }) if code == "search-stalled")
    );
    let (_scratch, _, mut metadata) = fixture("bad-metadata");
    assert!(matches!(
        metadata.metadata("123", &cancel),
        Err(Error::InvalidMetadata)
    ));
}

#[test]
fn abort_drains_both_ids_and_preserves_a_healthy_session() {
    for mode in ["abort", "bad-abort"] {
        let (_scratch, marker, mut client) = fixture(mode);
        let cancel = Cancellation::default();
        let worker_cancel = cancel.clone();
        let worker = thread::spawn(move || {
            let error = client.search("Song", 0, &worker_cancel).unwrap_err();
            (error, client)
        });
        let until = Instant::now() + Duration::from_secs(3);
        while !marker.is_file() && Instant::now() < until {
            thread::sleep(Duration::from_millis(5));
        }
        cancel.cancel();
        assert!(marker.is_file());
        let (error, mut client) = worker.join().unwrap();
        if mode == "abort" {
            assert!(matches!(error, Error::Helper { code, .. } if code == "cancelled"));
            assert!(client.session.is_some());
            assert!(client.account().unwrap());
        } else {
            assert!(matches!(error, Error::Protocol));
            assert!(client.session.is_none());
        }
    }
}

#[test]
fn idle_retirement_releases_a_spawned_site_helper() {
    let (_scratch, _, mut client) = fixture("normal");
    assert!(client.account().unwrap());
    assert!(client.session.is_some());
    client.idle_since = Instant::now() - IDLE;
    client.retire_if_idle();
    assert!(client.session.is_none());
}
