//! Blocking, duplex client for the system webview helper. Only abort may be
//! sent while a search or metadata request is pending.
use crate::process::{ChildOwner, Hello, decode_reply, disconnected, read_frame};
use crate::{
    ChildRegistration, Error, Metadata, Register, Result, Unregistered, helper_root,
    validate_release,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::{
    io::{self, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

const REQUEST_LIMIT: usize = 64 * 1024;
const REPLY_LIMIT: usize = 1024 * 1024;
const METADATA_FRAME_LIMIT: usize = 24 * REPLY_LIMIT;
const DEADLINE: Duration = Duration::from_secs(45);
// Browser startup, a held-page probe, two body attempts, a stamp and one gate load.
const SITE_REQUEST_DEADLINE: Duration = Duration::from_secs(335);
const CONNECT_DEADLINE: Duration = Duration::from_secs(31 * 60);
const STARTUP_DEADLINE: Duration = Duration::from_secs(15);
const ABORT_DEADLINE: Duration = Duration::from_secs(5);
const IDLE: Duration = Duration::from_secs(60);
const CANCEL_CHECK: Duration = Duration::from_millis(25);

#[derive(Clone, Debug, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }
    pub fn cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub id: String,
    pub title: String,
    pub size: u64,
    pub seeders: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchPage {
    pub releases: Vec<Release>,
    pub next_offset: u32,
    pub has_more: bool,
}

impl SearchPage {
    fn validate(&self, offset: u32) -> Result<()> {
        if self.releases.len() > 50
            || self.next_offset > 10_050
            || self.releases.iter().any(|entry| {
                validate_release(&entry.id).is_err()
                    || entry.title.trim().is_empty()
                    || entry.title.len() > 4096
                    || entry.title.chars().any(char::is_control)
                    || entry.size > 9_007_199_254_740_991
            })
        {
            return Err(Error::Protocol);
        }
        if self.has_more && self.next_offset <= offset {
            return Err(Error::Helper {
                code: "search-stalled".into(),
                message: "RuTracker did not advance the search page. Try again later.".into(),
            });
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
enum ConnectPurpose {
    SignIn,
    Check,
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
enum Op<'a> {
    Hello,
    Account,
    Connect {
        purpose: ConnectPurpose,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<&'a str>,
    },
    Logout,
    Search { query: &'a str, offset: u32 },
    Metadata { release: &'a str },
    Abort,
    Shutdown,
}

#[derive(Serialize)]
struct Request<'a> {
    v: u64,
    id: u64,
    #[serde(flatten)]
    op: Op<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Account {
    connected: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Encoded {
    metadata: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AbortReply {
    aborted: bool,
}

struct Session {
    child: ChildOwner,
    requests: Sender<Vec<u8>>,
    replies: Receiver<Result<Vec<u8>>>,
    next_id: u64,
}

impl Session {
    fn launch(command: Command, register: &mut Register) -> Result<Self> {
        let (child, mut stdin, stdout) = ChildOwner::launch(command, register)?;
        let (requests, outgoing) = mpsc::channel::<Vec<u8>>();
        let (incoming, replies) = mpsc::sync_channel(2);
        let writer = thread::Builder::new()
            .name("torrent-site-stdin".into())
            .spawn(move || {
                for frame in outgoing {
                    if stdin.write_all(&frame).and_then(|_| stdin.flush()).is_err() {
                        break;
                    }
                }
            });
        let reader = thread::Builder::new()
            .name("torrent-site-stdout".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let result = read_frame(&mut reader, METADATA_FRAME_LIMIT);
                    let failed = result.is_err();
                    if incoming.send(result).is_err() || failed {
                        break;
                    }
                }
            });
        if let Err(error) = writer.and(reader) {
            child.terminate();
            return Err(Error::Transport(error));
        }
        let mut session = Self {
            child,
            requests,
            replies,
            next_id: 1,
        };
        let hello = session.call::<Hello>(Op::Hello, Some(STARTUP_DEADLINE), None);
        match hello {
            Ok(hello)
                if hello.supports(&[
                    "hello", "account", "connect", "logout", "search", "metadata", "abort",
                    "shutdown",
                ]) =>
            {
                Ok(session)
            }
            result => {
                session.child.terminate();
                match result {
                    Ok(_) => Err(Error::Unavailable),
                    Err(Error::Helper { code, .. }) if code == "version-mismatch" => {
                        Err(Error::Unavailable)
                    }
                    Err(error) => Err(error),
                }
            }
        }
    }

    fn send(&mut self, op: Op<'_>) -> Result<u64> {
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or(Error::Protocol)?;
        let mut frame =
            serde_json::to_vec(&Request { v: 1, id, op }).map_err(|_| Error::Protocol)?;
        if frame.len() > REQUEST_LIMIT {
            return Err(Error::InvalidSelection);
        }
        frame.push(b'\n');
        self.requests.send(frame).map_err(|_| disconnected())?;
        Ok(id)
    }

    fn call<T: DeserializeOwned>(
        &mut self,
        op: Op<'_>,
        timeout: Option<Duration>,
        cancel: Option<&Cancellation>,
    ) -> Result<T> {
        let id = self.send(op)?;
        let deadline = timeout.map(|limit| Instant::now() + limit);
        let limit = if matches!(op, Op::Metadata { .. }) {
            METADATA_FRAME_LIMIT
        } else {
            REPLY_LIMIT
        };
        loop {
            if cancel.is_some_and(Cancellation::cancelled) {
                if matches!(op, Op::Search { .. } | Op::Metadata { .. }) {
                    self.abort::<T>(id, limit)?;
                    return Err(cancelled());
                }
                // The native login has no abort command. Ending the process is
                // reserved for a cancelled owner, and closes its login window.
                return Err(Error::Interrupted);
            }
            let delay = deadline.map_or(CANCEL_CHECK, |end| {
                end.saturating_duration_since(Instant::now())
                    .min(CANCEL_CHECK)
            });
            if delay.is_zero() {
                return Err(Error::Timeout);
            }
            match self.replies.recv_timeout(delay) {
                Ok(frame) => return decode_limited(&frame?, id, limit),
                Err(RecvTimeoutError::Disconnected) => return Err(disconnected()),
                Err(RecvTimeoutError::Timeout) => continue,
            }
        }
    }

    fn abort<T: DeserializeOwned>(&mut self, original: u64, limit: usize) -> Result<()> {
        #[derive(Deserialize)]
        struct ReplyId {
            id: u64,
        }
        let abort = self.send(Op::Abort)?;
        let end = Instant::now() + ABORT_DEADLINE;
        let mut original_cancelled = None;
        let mut aborted = None;
        for _ in 0..2 {
            let frame = self
                .replies
                .recv_timeout(end.saturating_duration_since(Instant::now()))
                .map_err(|error| match error {
                    RecvTimeoutError::Timeout => Error::Timeout,
                    RecvTimeoutError::Disconnected => disconnected(),
                })??;
            let ReplyId { id } = serde_json::from_slice(&frame).map_err(|_| Error::Protocol)?;
            if id == abort && aborted.is_none() {
                aborted = Some(decode_limited::<AbortReply>(&frame, abort, REPLY_LIMIT)?.aborted);
            } else if id == original && original_cancelled.is_none() {
                original_cancelled = Some(match decode_limited::<T>(&frame, original, limit) {
                    Ok(_) => false,
                    Err(Error::Helper { code, .. }) => code == "cancelled",
                    Err(error) => return Err(error),
                });
            } else {
                return Err(Error::Protocol);
            }
        }
        if aborted != original_cancelled {
            return Err(Error::Protocol);
        }
        Ok(())
    }
}

fn decode_limited<T: DeserializeOwned>(frame: &[u8], id: u64, limit: usize) -> Result<T> {
    if frame.len() > limit {
        return Err(Error::Protocol);
    }
    decode_reply(frame, id)
}

pub(crate) fn cancelled() -> Error {
    Error::Helper {
        code: "cancelled".into(),
        message: "The site request was cancelled".into(),
    }
}

/// The UI passes only the validated download root and an installed helper
/// executable. Neither passwords nor cookies cross this interface.
pub struct SiteClient {
    root: PathBuf,
    launch: Box<crate::Launcher>,
    register: Box<Register>,
    session: Option<Session>,
    idle_since: Instant,
}

impl SiteClient {
    pub fn new(executable: PathBuf, root: PathBuf) -> Self {
        Self {
            root,
            launch: Box::new(move |root| command(&executable, root)),
            register: Box::new(|_| Ok(Box::new(Unregistered))),
            session: None,
            idle_since: Instant::now(),
        }
    }

    #[cfg(feature = "test-hooks")]
    pub fn with_test_origin(
        mut self,
        executable: PathBuf,
        origin: String,
        challenge: Option<String>,
        temporary_home: PathBuf,
    ) -> Self {
        self.launch = Box::new(move |root| {
            let mut child = command(&executable, root);
            child.arg("--test-origin").arg(&origin);
            if let Some(challenge) = &challenge {
                child.arg("--test-challenge-origin").arg(challenge);
            }
            child.arg("--test-background");
            child
                .env("SINGZ_SITE_TEST_HOME", &temporary_home)
                .env("CFFIXED_USER_HOME", &temporary_home);
            child
        });
        self
    }

    pub fn with_registration(
        mut self,
        register: impl FnMut(&Child) -> io::Result<Box<dyn ChildRegistration>> + Send + 'static,
    ) -> Self {
        self.register = Box::new(register);
        self
    }

    pub fn account(&mut self) -> Result<bool> {
        self.call::<Account>(Op::Account, None)
            .map(|result| result.connected)
    }
    pub fn connect(&mut self, cancel: &Cancellation) -> Result<bool> {
        self.connect_with(ConnectPurpose::SignIn, None, cancel)
    }

    pub fn open_check(&mut self, title: &str, cancel: &Cancellation) -> Result<bool> {
        self.connect_with(ConnectPurpose::Check, Some(title), cancel)
    }

    fn connect_with(
        &mut self,
        purpose: ConnectPurpose,
        title: Option<&str>,
        cancel: &Cancellation,
    ) -> Result<bool> {
        self.call::<Account>(Op::Connect { purpose, title }, Some(cancel))
            .map(|result| result.connected)
    }
    pub fn logout(&mut self) -> Result<()> {
        self.call::<Account>(Op::Logout, None).map(|_| ())
    }

    pub fn search(
        &mut self,
        query: &str,
        offset: u32,
        cancel: &Cancellation,
    ) -> Result<SearchPage> {
        if query.trim().is_empty() || query.encode_utf16().count() > 200 || offset > 10_000 {
            return Err(Error::InvalidSelection);
        }
        let mut page = self.call::<SearchPage>(Op::Search { query, offset }, Some(cancel))?;
        page.validate(offset)?;
        page.has_more &= page.next_offset <= 10_000;
        Ok(page)
    }

    pub fn metadata(&mut self, release: &str, cancel: &Cancellation) -> Result<Metadata> {
        validate_release(release)?;
        let encoded = self.call::<Encoded>(Op::Metadata { release }, Some(cancel))?;
        Metadata::from_base64(&encoded.metadata)
    }

    pub fn retire_if_idle(&mut self) {
        if self.idle_since.elapsed() >= IDLE {
            self.shutdown();
        }
    }

    pub fn shutdown(&mut self) {
        if let Some(mut session) = self.session.take() {
            let deadline = Instant::now() + ABORT_DEADLINE;
            let _ = session.call::<serde_json::Value>(Op::Shutdown, Some(ABORT_DEADLINE), None);
            drop(session.requests);
            session.child.finish(deadline);
        }
    }

    fn call<T: DeserializeOwned>(
        &mut self,
        op: Op<'_>,
        cancel: Option<&Cancellation>,
    ) -> Result<T> {
        if cancel.is_some_and(Cancellation::cancelled) {
            return Err(cancelled());
        }
        if self.session.is_none() {
            let root = helper_root(&self.root)?;
            self.session = Some(Session::launch(
                (self.launch)(&root),
                self.register.as_mut(),
            )?);
        }
        let timeout = match op {
            Op::Connect { .. } => CONNECT_DEADLINE,
            Op::Search { .. } | Op::Metadata { .. } => SITE_REQUEST_DEADLINE,
            _ => DEADLINE,
        };
        let result = self
            .session
            .as_mut()
            .expect("site session")
            .call(op, Some(timeout), cancel);
        self.idle_since = Instant::now();
        if matches!(
            &result,
            Err(Error::Timeout
                | Error::Transport(_)
                | Error::Protocol
                | Error::Interrupted
                | Error::Unavailable)
        ) && let Some(session) = self.session.take()
        {
            drop(session.requests);
            session.child.terminate();
        }
        result
    }
}

impl Drop for SiteClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn command(executable: &Path, root: &Path) -> Command {
    let mut command = Command::new(executable);
    command.env_clear().arg("--root").arg(root);
    // The WebView2 child uses Windows' standard system and known-folder
    // locations even with an explicit browser data directory.
    #[cfg(windows)]
    for key in [
        "SystemRoot",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
        "ProgramData",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
    ] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    command
}

#[cfg(test)]
#[path = "site_tests.rs"]
mod tests;
