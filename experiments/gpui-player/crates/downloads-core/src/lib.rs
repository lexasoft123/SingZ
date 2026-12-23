//! Blocking client for the standalone torrent helper. Drive it from a worker
//! thread so process I/O, metadata encoding, and shutdown stay off the UI.

pub mod flow;
mod process;
pub mod site;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    fmt, fs, io,
    path::{Component, Path, PathBuf},
    process::{Child, Command, ExitStatus},
    time::Duration,
};

use process::Session;

const METADATA_LIMIT: usize = 16 * 1024 * 1024;
const MAX_FILE_INDEX: u16 = 24_999;
const STARTUP_DEADLINE: Duration = Duration::from_secs(5);
// The engine holds its mutex during the completion copy. The DL1 5 GiB
// fixture paced at 64 MiB/s delayed queue and shutdown by about 80 seconds.
const ENGINE_DEADLINE: Duration = Duration::from_secs(120);

#[derive(Debug)]
pub enum Error {
    Unavailable,
    Timeout,
    Transport(io::Error),
    Protocol,
    Interrupted,
    Helper { code: String, message: String },
    InvalidMetadata,
    InvalidSelection,
    UnsafePath,
}

impl fmt::Display for Error {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(match self {
            Self::Unavailable => "The torrent helper is unavailable",
            Self::Timeout => "The torrent helper did not answer before its deadline",
            Self::Transport(_) => "The connection to the torrent helper ended",
            Self::Protocol => "The torrent helper returned an invalid reply",
            Self::Interrupted => "The torrent helper restarted during this operation",
            Self::Helper { .. } => "The torrent helper rejected the operation",
            Self::InvalidMetadata => "Invalid torrent metadata",
            Self::InvalidSelection => "Invalid torrent selection",
            Self::UnsafePath => "The torrent helper returned an unsafe file path",
        })
    }
}

impl std::error::Error for Error {}

type Result<T> = std::result::Result<T, Error>;

pub struct Metadata(Vec<u8>);

impl Metadata {
    pub fn from_bytes(bytes: Vec<u8>) -> Result<Self> {
        if bytes.len() > METADATA_LIMIT || bytes.first() != Some(&b'd') {
            return Err(Error::InvalidMetadata);
        }
        Ok(Self(bytes))
    }

    pub fn from_base64(value: &str) -> Result<Self> {
        if value.len() > METADATA_LIMIT.div_ceil(3) * 4 {
            return Err(Error::InvalidMetadata);
        }
        let bytes = STANDARD.decode(value).map_err(|_| Error::InvalidMetadata)?;
        Self::from_bytes(bytes)
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct Inspection {
    pub name: String,
    pub total: u64,
    pub files: Vec<TorrentFile>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct TorrentFile {
    pub index: u16,
    pub name: String,
    pub path: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum DownloadState {
    Queued,
    Paused,
    Downloading,
    Verifying,
    Complete,
    Error,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
pub struct Download {
    pub release: String,
    pub index: u16,
    pub name: String,
    pub size: u64,
    pub done: u64,
    pub speed: u64,
    pub state: DownloadState,
    pub error: String,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
pub struct Queue {
    pub paused: bool,
    pub downloads: Vec<Download>,
}

#[derive(Clone, Debug)]
pub struct ReadyFile {
    pub path: PathBuf,
    pub name: String,
    pub size: u64,
}

#[derive(Deserialize)]
struct ConsumedFile {
    path: PathBuf,
    name: String,
    size: u64,
    release: String,
    index: u16,
}

#[derive(Clone, Copy, Serialize)]
struct Selection<'a> {
    release: &'a str,
    index: u16,
}

impl<'a> Selection<'a> {
    fn new(release: &'a str, index: u16) -> Result<Self> {
        validate_release(release)?;
        if index > MAX_FILE_INDEX {
            return Err(Error::InvalidSelection);
        }
        Ok(Self { release, index })
    }
}

fn validate_release(release: &str) -> Result<()> {
    if release.is_empty()
        || release.len() > 12
        || release.starts_with('0')
        || !release.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(Error::InvalidSelection);
    }
    Ok(())
}

#[derive(Clone, Copy, Serialize)]
#[serde(tag = "op", rename_all = "kebab-case")]
enum Operation<'a> {
    Hello,
    Queue,
    Status,
    Inspect {
        release: &'a str,
        metadata: &'a str,
    },
    Start {
        #[serde(flatten)]
        file: Selection<'a>,
    },
    Pause,
    Resume,
    Cancel {
        #[serde(flatten)]
        file: Option<Selection<'a>>,
    },
    Remove {
        #[serde(flatten)]
        file: Selection<'a>,
    },
    Consume {
        #[serde(flatten)]
        file: Selection<'a>,
    },
    Shutdown,
    #[cfg(feature = "test-hooks")]
    TestConnect {
        port: u16,
    },
}

impl Operation<'_> {
    fn read_only(self) -> bool {
        matches!(self, Self::Queue | Self::Status | Self::Consume { .. })
    }
}

/// Keep the application's registration alive until the operation that reaps
/// the child. GPUI can wrap its own process registry with this interface.
pub trait ChildRegistration: Send {
    fn try_wait(&mut self, child: &mut Child) -> io::Result<Option<ExitStatus>>;
    fn wait(&mut self, child: &mut Child) -> io::Result<ExitStatus>;
}

struct Unregistered;

impl ChildRegistration for Unregistered {
    fn try_wait(&mut self, child: &mut Child) -> io::Result<Option<ExitStatus>> {
        child.try_wait()
    }

    fn wait(&mut self, child: &mut Child) -> io::Result<ExitStatus> {
        child.wait()
    }
}

type Register = dyn FnMut(&Child) -> io::Result<Box<dyn ChildRegistration>> + Send;
type Launcher = dyn Fn(&Path) -> Command + Send;

/// One lazily started helper, serialized by the mutable client borrow.
pub struct EngineClient {
    root: PathBuf,
    launch: Box<Launcher>,
    register: Box<Register>,
    session: Option<Session>,
    startup_deadline: Duration,
    command_deadline: Duration,
    shutdown_deadline: Duration,
    recovery_pending: bool,
    restarted: bool,
}

impl EngineClient {
    pub fn new(executable: PathBuf, root: PathBuf) -> Self {
        Self {
            root,
            launch: Box::new(move |root| {
                let mut command = Command::new(&executable);
                command.arg("--root").arg(root);
                command
            }),
            register: Box::new(|_| Ok(Box::new(Unregistered))),
            session: None,
            startup_deadline: STARTUP_DEADLINE,
            command_deadline: ENGINE_DEADLINE,
            shutdown_deadline: ENGINE_DEADLINE,
            recovery_pending: false,
            restarted: false,
        }
    }

    pub fn with_registration(
        mut self,
        register: impl FnMut(&Child) -> io::Result<Box<dyn ChildRegistration>> + Send + 'static,
    ) -> Self {
        self.register = Box::new(register);
        self
    }

    /// A recovered process opens the queue paused. The caller can display a
    /// notice and let the user choose whether to resume the queue.
    pub fn take_restart_notice(&mut self) -> bool {
        std::mem::take(&mut self.restarted)
    }

    pub fn inspect(&mut self, release: &str, metadata: &Metadata) -> Result<Inspection> {
        validate_release(release)?;
        self.call(Operation::Inspect {
            release,
            metadata: &STANDARD.encode(&metadata.0),
        })
    }

    pub fn start(&mut self, release: &str, index: u16) -> Result<Option<Download>> {
        self.call(Operation::Start {
            file: Selection::new(release, index)?,
        })
    }

    pub fn status(&mut self) -> Result<Option<Download>> {
        self.call(Operation::Status)
    }

    pub fn queue(&mut self) -> Result<Queue> {
        self.call(Operation::Queue)
    }

    /// The native test operation always connects to 127.0.0.1.
    #[cfg(feature = "test-hooks")]
    pub fn test_connect(&mut self, port: u16) -> Result<()> {
        if port == 0 {
            return Err(Error::InvalidSelection);
        }
        self.call::<serde_json::Value>(Operation::TestConnect { port })
            .map(|_| ())
    }

    pub fn pause(&mut self) -> Result<Option<Download>> {
        self.call(Operation::Pause)
    }

    pub fn resume(&mut self) -> Result<Option<Download>> {
        self.call(Operation::Resume)
    }

    pub fn cancel(&mut self, target: Option<(&str, u16)>) -> Result<Option<Download>> {
        let file = target
            .map(|(release, index)| Selection::new(release, index))
            .transpose()?;
        self.call(Operation::Cancel { file })
    }

    pub fn remove(&mut self, release: &str, index: u16) -> Result<Option<Download>> {
        self.call(Operation::Remove {
            file: Selection::new(release, index)?,
        })
    }

    pub fn consume(&mut self, release: &str, index: u16) -> Result<ReadyFile> {
        let file = Selection::new(release, index)?;
        let consumed: ConsumedFile = self.call(Operation::Consume { file })?;
        check_ready_file(&self.root, file, consumed)
    }

    pub fn shutdown(&mut self) {
        if let Some(session) = self.session.take() {
            session.shutdown(self.shutdown_deadline);
        }
    }

    fn connect(&mut self) -> Result<()> {
        self.root = helper_root(&self.root)?;
        let command = (self.launch)(&self.root);
        let session = Session::launch(command, self.register.as_mut(), self.startup_deadline)?;
        self.restarted |= std::mem::take(&mut self.recovery_pending);
        self.session = Some(session);
        Ok(())
    }

    fn call<T: serde::de::DeserializeOwned>(&mut self, operation: Operation<'_>) -> Result<T> {
        let mut restarted = false;
        if self.session.is_none() {
            let startup = self.connect();
            if lost_connection(&startup) {
                self.recovery_pending = true;
                self.connect()?;
                restarted = true;
            } else {
                startup?;
            }
        }
        let result = self.exchange(operation);
        if matches!(result, Err(Error::Unavailable)) {
            self.terminate();
            return result;
        }
        if !lost_connection(&result) {
            return result;
        }
        self.recovery_pending = true;
        self.terminate();
        // A write might already have persisted. Replaying a default cancel or
        // a resume could change a different job or start it again after a crash.
        if !operation.read_only() {
            if !restarted {
                let _ = self.connect();
            }
            return Err(Error::Interrupted);
        }
        if restarted {
            return result;
        }
        self.connect()?;
        let retry = self.exchange(operation);
        if lost_connection(&retry) {
            self.recovery_pending = true;
            self.terminate();
        } else if matches!(retry, Err(Error::Unavailable)) {
            self.terminate();
        }
        retry
    }

    fn exchange<T: serde::de::DeserializeOwned>(&mut self, operation: Operation<'_>) -> Result<T> {
        self.session
            .as_mut()
            .expect("connected before sending a request")
            .exchange(operation, self.command_deadline)
    }

    fn terminate(&mut self) {
        if let Some(session) = self.session.take() {
            session.terminate();
        }
    }
}

fn helper_root(root: &Path) -> Result<PathBuf> {
    if !root.is_absolute() || root.components().any(|part| part == Component::ParentDir) {
        return Err(Error::UnsafePath);
    }
    let name = root.file_name().ok_or(Error::UnsafePath)?;
    let mut existing = root.parent().ok_or(Error::UnsafePath)?;
    let mut missing = vec![name];
    let resolved = loop {
        match fs::canonicalize(existing) {
            Ok(path) => break path,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(existing.file_name().ok_or(Error::UnsafePath)?);
                existing = existing.parent().ok_or(Error::UnsafePath)?;
            }
            Err(_) => return Err(Error::UnsafePath),
        }
    };
    // Resolve OS-managed aliases above storage, such as a relocated home. The
    // final root stays unresolved so the helper can reject it if it's a link.
    let mut path = native_root_path(resolved)?;
    path.extend(missing.into_iter().rev());
    Ok(path)
}

#[cfg(not(windows))]
fn native_root_path(path: PathBuf) -> Result<PathBuf> {
    Ok(path)
}

#[cfg(windows)]
fn native_root_path(path: PathBuf) -> Result<PathBuf> {
    use std::path::Prefix;
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return Err(Error::UnsafePath);
    };
    match prefix.kind() {
        Prefix::Disk(_) => Ok(path),
        Prefix::VerbatimDisk(drive) => {
            let mut plain = PathBuf::from(format!("{}:\\", char::from(drive)));
            if parts.next() != Some(Component::RootDir) {
                return Err(Error::UnsafePath);
            }
            for part in parts {
                plain.push(part.as_os_str());
            }
            Ok(plain)
        }
        _ => Err(Error::UnsafePath),
    }
}

impl Drop for EngineClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn lost_connection<T>(result: &Result<T>) -> bool {
    matches!(
        result,
        Err(Error::Timeout | Error::Transport(_) | Error::Protocol)
    )
}

fn portable_file_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let numbered_device = stem.len() == 4
        && (stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(stem.as_bytes()[3], b'1'..=b'9');
    !name.is_empty()
        && name.len() <= 240
        && !name.ends_with([' ', '.'])
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !numbered_device
        && !name
            .bytes()
            .any(|byte| byte.is_ascii_control() || b"<>:\"/\\|?*".contains(&byte))
}

fn check_ready_file(root: &Path, file: Selection<'_>, consumed: ConsumedFile) -> Result<ReadyFile> {
    if consumed.release != file.release
        || consumed.index != file.index
        || !portable_file_name(&consumed.name)
        || !(1..=5 * 1024 * 1024 * 1024).contains(&consumed.size)
    {
        return Err(Error::UnsafePath);
    }
    let directory = root
        .join("imports")
        .join(format!("{}-{}", file.release, file.index));
    let expected = directory.join(&consumed.name);
    if consumed.path != expected {
        return Err(Error::UnsafePath);
    }
    for path in [root, root.join("imports").as_path(), directory.as_path()] {
        let metadata = fs::symlink_metadata(path).map_err(|_| Error::UnsafePath)?;
        if is_link(&metadata) || !metadata.is_dir() {
            return Err(Error::UnsafePath);
        }
    }
    let metadata = fs::symlink_metadata(&expected).map_err(|_| Error::UnsafePath)?;
    if is_link(&metadata) || !metadata.is_file() || metadata.len() != consumed.size {
        return Err(Error::UnsafePath);
    }
    Ok(ReadyFile {
        path: expected,
        name: consumed.name,
        size: consumed.size,
    })
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    metadata.is_symlink()
}

#[cfg(test)]
mod tests;
