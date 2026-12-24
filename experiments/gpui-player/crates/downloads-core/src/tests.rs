use super::*;
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};
use tempfile::TempDir;

const FAKE: &str = r#"
import json
import os
from pathlib import Path
import sys
import time

mode, root = sys.argv[1:]
root = Path(root)
root.mkdir(parents=True, exist_ok=True)
events = root / 'events'
previous = events.read_text().splitlines() if events.exists() else []
instance = previous.count('spawn') + 1

def event(value):
    with events.open('a', newline='\n') as log:
        log.write(value + '\n')

event('spawn')
if mode == 'startup-crash' and instance == 1:
    os._exit(3)

for line in sys.stdin:
    request = json.loads(line)
    op = request['op']
    event(op)
    data = None
    version = 1
    if op == 'hello':
        data = {'protocol': 1, 'sourceStamp': 'a' * 64, 'commands': [
            'hello', 'queue', 'status', 'inspect', 'start', 'pause', 'resume',
            'cancel', 'remove', 'consume', 'shutdown']}
        if mode == 'wrong-version' or (mode == 'failed-reconnect' and instance == 2):
            version = 320
    elif op == 'queue':
        if mode == 'crash-always' or (mode == 'crash-queue' and instance == 1):
            os._exit(5)
        if mode == 'hang-queue' and instance == 1:
            time.sleep(20)
        if mode == 'big-reply':
            print('0' * (1024 * 1024 + 1), flush=True)
            continue
        data = {'paused': instance > 1, 'downloads': []}
    elif op == 'cancel':
        assert set(request) == {'op', 'id', 'v', 'release', 'index'} if 'release' in request else (
            set(request) == {'op', 'id', 'v'})
        if mode in ('crash-cancel', 'failed-reconnect') and instance == 1:
            os._exit(6)
    elif op == 'consume':
        path = root / 'imports' / '12345-0' / 'first.flac'
        if mode == 'unsafe-consume':
            path = root / '../outside.flac'
        data = {'path': str(path), 'name': 'first.flac',
                'size': 4, 'release': '12345', 'index': 0}
    elif op == 'shutdown':
        if mode == 'hang-shutdown':
            time.sleep(20)
        data = {}
    print(json.dumps({'v': version, 'id': request['id'], 'ok': True, 'data': data}), flush=True)
    if op == 'shutdown':
        break
"#;

fn python() -> PathBuf {
    let executable = if cfg!(windows) {
        "python.exe"
    } else {
        "python3"
    };
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|location| location.join(executable))
        .find(|path| path.is_absolute() && path.is_file())
        .expect("Python 3 on PATH for the fake torrent helper")
}

fn fixture(mode: &'static str) -> (TempDir, EngineClient) {
    let scratch = tempfile::tempdir().unwrap();
    let root = native_root_path(scratch.path().canonicalize().unwrap())
        .unwrap()
        .join("queue");
    let python = python();
    let mut client = EngineClient::new(python.clone(), root);
    client.launch = Box::new(move |root| {
        let mut command = Command::new(&python);
        command.args(["-u", "-c", FAKE, mode]).arg(root);
        command
    });
    client.command_deadline = Duration::from_secs(2);
    client.shutdown_deadline = Duration::from_millis(150);
    (scratch, client)
}

fn events(client: &EngineClient, event: &str) -> usize {
    fs::read_to_string(client.root.join("events"))
        .unwrap()
        .lines()
        .filter(|value| *value == event)
        .count()
}

#[test]
fn restarts_a_crashed_helper_once_and_recovers_paused_queue() {
    let (_scratch, mut client) = fixture("crash-queue");
    assert!(client.queue().unwrap().paused);
    assert!(client.take_restart_notice());
    assert!(!client.take_restart_notice());
    assert_eq!(events(&client, "spawn"), 2);
    assert_eq!(events(&client, "hello"), 2);
    assert_eq!(events(&client, "queue"), 2);
    assert_eq!(events(&client, "resume"), 0);
    client.shutdown();
}

#[test]
fn a_second_crash_in_the_same_action_is_not_retried() {
    let (_scratch, mut client) = fixture("crash-always");
    assert!(matches!(client.queue(), Err(Error::Transport(_))));
    assert_eq!(events(&client, "spawn"), 2);
    assert_eq!(events(&client, "queue"), 2);
    assert!(client.session.is_none());
}

#[test]
fn an_initial_hello_crash_gets_one_retry() {
    let (_scratch, mut client) = fixture("startup-crash");
    assert!(client.queue().unwrap().paused);
    assert_eq!(events(&client, "spawn"), 2);
    assert!(client.take_restart_notice());
}

#[test]
fn does_not_replay_a_mutation_after_losing_its_reply() {
    let (_scratch, mut client) = fixture("crash-cancel");
    assert!(matches!(client.cancel(None), Err(Error::Interrupted)));
    assert!(client.take_restart_notice());
    assert!(client.queue().unwrap().paused);
    assert_eq!(events(&client, "cancel"), 1);
    assert_eq!(events(&client, "spawn"), 2);
    assert!(client.cancel(Some(("12345", 2))).unwrap().is_none());
}

#[test]
fn a_failed_reconnect_preserves_the_uncertain_write_and_later_restart_notice() {
    let (_scratch, mut client) = fixture("failed-reconnect");
    assert!(matches!(client.cancel(None), Err(Error::Interrupted)));
    assert_eq!(events(&client, "spawn"), 2);
    assert!(!client.take_restart_notice());
    assert!(client.queue().unwrap().paused);
    assert!(client.take_restart_notice());
    assert_eq!(events(&client, "spawn"), 3);
    assert_eq!(events(&client, "cancel"), 1);
}

#[test]
fn kills_a_helper_that_misses_the_command_deadline() {
    let (_scratch, mut client) = fixture("hang-queue");
    client.command_deadline = Duration::from_millis(100);
    let start = Instant::now();
    assert!(client.queue().unwrap().paused);
    assert!(start.elapsed() < Duration::from_secs(3));
    assert!(client.take_restart_notice());
    assert_eq!(events(&client, "spawn"), 2);
}

#[test]
fn version_mismatch_disables_the_helper_and_oversized_replies_are_rejected() {
    let (_scratch, mut unsupported) = fixture("wrong-version");
    assert!(matches!(unsupported.queue(), Err(Error::Unavailable)));
    assert_eq!(events(&unsupported, "hello"), 1);
    assert_eq!(events(&unsupported, "queue"), 0);
    assert!(unsupported.session.is_none());
    let (_scratch, mut oversized) = fixture("big-reply");
    assert!(matches!(oversized.queue(), Err(Error::Protocol)));
    assert!(oversized.session.is_none());
}

#[test]
fn metadata_and_selection_are_checked_before_the_process_starts() {
    let (_scratch, mut client) = fixture("normal");
    assert!(Metadata::from_base64("ZA==").is_ok());
    assert!(matches!(
        Metadata::from_base64("YQ=="),
        Err(Error::InvalidMetadata)
    ));
    assert!(matches!(
        Metadata::from_base64("ZA=A"),
        Err(Error::InvalidMetadata)
    ));
    assert!(matches!(
        Metadata::from_bytes(vec![b'd'; METADATA_LIMIT + 1]),
        Err(Error::InvalidMetadata)
    ));
    assert!(matches!(
        client.start("../123", 0),
        Err(Error::InvalidSelection)
    ));
    assert!(matches!(
        client.start("123", 25000),
        Err(Error::InvalidSelection)
    ));
    assert!(!client.root.exists());
}

#[test]
fn consume_validates_the_returned_file_and_rejects_traversal() {
    let (_scratch, mut client) = fixture("normal");
    let path = client.root.join("imports/12345-0/first.flac");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"song").unwrap();
    let file = client.consume("12345", 0).unwrap();
    assert_eq!(file.path, path);
    assert_eq!(file.size, 4);
    assert_eq!(fs::read(path).unwrap(), b"song");
    let (_scratch, mut unsafe_client) = fixture("unsafe-consume");
    assert!(matches!(
        unsafe_client.consume("12345", 0),
        Err(Error::UnsafePath)
    ));
}

#[cfg(unix)]
#[test]
fn resolves_aliases_above_storage_but_rejects_a_linked_retained_file() {
    use std::os::unix::fs::symlink;
    let (scratch, mut client) = fixture("normal");
    let actual = scratch.path().join("relocated");
    let visible = scratch.path().join("visible");
    fs::create_dir(&actual).unwrap();
    symlink(&actual, &visible).unwrap();
    client.root = visible.join("new-parent/queue");
    assert!(!client.queue().unwrap().paused);
    assert_eq!(
        client.root,
        actual.canonicalize().unwrap().join("new-parent/queue")
    );
    let path = client.root.join("imports/12345-0/first.flac");
    let outside = scratch.path().join("outside.flac");
    fs::write(&outside, b"song").unwrap();
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    symlink(outside, path).unwrap();
    assert!(matches!(client.consume("12345", 0), Err(Error::UnsafePath)));
}

#[test]
fn drop_sends_shutdown_and_reaps_even_a_helper_that_ignores_it() {
    struct Monitor(Arc<Mutex<Vec<ExitStatus>>>);
    impl ChildRegistration for Monitor {
        fn try_wait(&mut self, child: &mut Child) -> io::Result<Option<ExitStatus>> {
            let status = child.try_wait()?;
            if let Some(status) = status {
                self.0.lock().unwrap().push(status);
            }
            Ok(status)
        }

        fn wait(&mut self, child: &mut Child) -> io::Result<ExitStatus> {
            let status = child.wait()?;
            self.0.lock().unwrap().push(status);
            Ok(status)
        }
    }

    for mode in ["normal", "hang-shutdown"] {
        let (_scratch, client) = fixture(mode);
        let root = client.root.clone();
        let exits = Arc::new(Mutex::new(Vec::new()));
        let observed = exits.clone();
        let mut client = client.with_registration(move |_| Ok(Box::new(Monitor(observed.clone()))));
        client.queue().unwrap();
        let start = Instant::now();
        drop(client);
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(
            fs::read_to_string(root.join("events"))
                .unwrap()
                .ends_with("shutdown\n")
        );
        let statuses = exits.lock().unwrap();
        assert_eq!(statuses.len(), 1);
        assert_eq!(statuses[0].success(), mode == "normal");
    }
}
