//! Cancellable native downloader and recoverable cache publication. curl/tar
//! are invoked directly (no shell, Node, Electron or downloaded code execution).
use super::model_catalog::{Config, Entry, FileKind, Flavor, Part};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use std::sync::Arc;
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant},
};
static SERIAL: AtomicU64 = AtomicU64::new(1);
pub fn cancelled(serial: &AtomicU64, generation: u64) -> Result<()> {
    ensure!(
        serial.load(Ordering::Acquire) == generation,
        "Model download cancelled"
    );
    Ok(())
}
fn token() -> String {
    format!(
        "{}-{}-{}",
        std::process::id(),
        super::training_store::now(),
        SERIAL.fetch_add(1, Ordering::Relaxed)
    )
}
fn sibling(path: &Path, id: &str, kind: &str) -> PathBuf {
    path.with_file_name(format!(
        ".{}.gpui-{id}.{kind}",
        path.file_name().unwrap().to_string_lossy()
    ))
}
fn remove(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            if m.is_dir() && !m.file_type().is_symlink() {
                fs::remove_dir_all(path)?;
            } else {
                fs::remove_file(path)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn sync_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(dir)?.sync_all()?;
    let _ = dir;
    Ok(())
}
fn regular(path: &Path, min: u64) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() >= min)
}
pub fn valid_part(path: &Path, part: &Part) -> bool {
    if !regular(path, part.min_bytes) {
        return false;
    }
    let mut magic = [0u8; 4];
    if File::open(path)
        .and_then(|mut f| f.read_exact(&mut magic))
        .is_err()
    {
        return false;
    }
    match part.kind {
        FileKind::Gguf => magic == *b"GGUF",
        FileKind::Archive => magic[0..2] == [0x1f, 0x8b],
        FileKind::Torch => magic[0..2] == *b"PK" || magic[0] == 0x80,
        FileKind::Onnx => true,
    }
}
pub fn pack_format_compatible(config: &Config, root: &Path) -> bool {
    pack_version(config, root).is_some_and(|version| version >= config.flavor.pack_format())
}
fn pack_version(config: &Config, root: &Path) -> Option<u64> {
    let raw = read_pack_manifest(root)?;
    if config.flavor == Flavor::Linux {
        let expected = if cfg!(target_arch = "aarch64") { "linux-arm64" } else if cfg!(target_arch = "x86_64") { "linux-x64" } else { return None; };
        if raw["target"].as_str() != Some(expected) {
            return None;
        }
    }
    raw["formatVersion"].as_u64()
}
fn read_pack_manifest(root: &Path) -> Option<serde_json::Value> {
    let path = root.join("python/pack.json");
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > 65536 {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path).ok()?.take(65537).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}
pub fn pack_complete(config: &Config, root: &Path) -> bool {
    pack_format_compatible(config, root) && pack_layout_complete(config, root)
}
fn pack_layout_complete(config: &Config, root: &Path) -> bool {
    let python = if config.flavor == Flavor::Windows {
        root.join("python/python.exe")
    } else {
        root.join("python/bin/python3")
    };
    if !regular(&python, 1) || !regular(&root.join("python/models/uvr/UVR_MDXNET_KARA_2.onnx"), 1) {
        return false;
    }
    if config.flavor == Flavor::AppleSilicon {
        return true;
    }
    let snapshots = root.join("python/model-cache/models--StemSplitio--htdemucs-6s-onnx/snapshots");
    fs::read_dir(snapshots).ok().is_some_and(|entries| {
        entries.take(10000).filter_map(Result::ok).any(|e| {
            regular(
                &e.path().join("htdemucs_6s_fp16weights.onnx"),
                if config.fixture { 1 } else { 100_000_001 },
            )
        })
    })
}
pub fn present(config: &Config, entry: &Entry) -> bool {
    if entry.archive {
        pack_complete(config, &config.pack)
    } else {
        entry
            .parts
            .iter()
            .all(|p| valid_part(&config.models.join(&p.file), p))
    }
}
pub fn missing_mb(config: &Config, entry: &Entry) -> u64 {
    if entry.archive {
        return entry.mb();
    }
    let mb = entry
        .parts
        .iter()
        .filter(|p| !valid_part(&config.models.join(&p.file), p))
        .map(|p| p.mb)
        .sum::<u64>();
    if mb == 0 { entry.mb() } else { mb }
}
// A child may exit while a descendant still owns its pipes. Readers must stay
// interruptible independently of the direct child's lifetime.
trait PipeRead: Read + Send {
    fn ready(&self) -> std::io::Result<bool>;
}
#[cfg(unix)]
impl<T: Read + Send + std::os::fd::AsRawFd> PipeRead for T {
    fn ready(&self) -> std::io::Result<bool> {
        #[repr(C)]
        struct PollFd {
            fd: i32,
            events: i16,
            revents: i16,
        }
        #[cfg(target_os = "macos")]
        type Nfds = u32;
        #[cfg(not(target_os = "macos"))]
        type Nfds = usize;
        unsafe extern "C" {
            fn poll(fds: *mut PollFd, nfds: Nfds, timeout: i32) -> i32;
        }
        let mut fd = PollFd {
            fd: self.as_raw_fd(),
            events: 1,
            revents: 0,
        };
        let result = unsafe { poll(&mut fd, 1, 0) };
        if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::Interrupted {
                Ok(false)
            } else {
                Err(error)
            }
        } else {
            Ok(result > 0)
        }
    }
}
#[cfg(windows)]
impl<T: Read + Send + std::os::windows::io::AsRawHandle> PipeRead for T {
    fn ready(&self) -> std::io::Result<bool> {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn PeekNamedPipe(
                pipe: *mut std::ffi::c_void,
                buffer: *mut std::ffi::c_void,
                size: u32,
                read: *mut u32,
                available: *mut u32,
                left: *mut u32,
            ) -> i32;
        }
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                self.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        } != 0
        {
            Ok(available > 0)
        } else {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() == Some(109) {
                Ok(true)
            } else {
                Err(error)
            }
        }
    }
}
struct Process {
    child: std::process::Child,
    retired: bool,
    #[cfg(unix)]
    pid_reserved: bool,
    #[cfg(unix)]
    group_gone: bool,
    #[cfg(all(test, unix))]
    last_waitid: Option<(i32, i32, i32)>,
}
impl Process {
    fn exit_status(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.child.id() as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            #[cfg(test)]
            {
                self.last_waitid = Some((unsafe { info.si_pid() }, info.si_code, unsafe {
                    info.si_status()
                }));
            }
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    return Ok(None);
                }
                if error.raw_os_error() == Some(libc::ECHILD) {
                    self.pid_reserved = false;
                }
                return Err(error);
            }
            if unsafe { info.si_pid() } == 0 {
                return Ok(None);
            }
            let code = unsafe { info.si_status() };
            let raw = match info.si_code {
                libc::CLD_EXITED => code << 8,
                libc::CLD_KILLED => code,
                libc::CLD_DUMPED => code | 0x80,
                _ => return Ok(None),
            };
            return Ok(Some(std::process::ExitStatus::from_raw(raw)));
        }
        #[cfg(not(unix))]
        self.child.try_wait()
    }
    fn retire(&mut self, budget: Duration) {
        #[cfg(unix)]
        {
            if !self.pid_reserved {
                return;
            }
            let deadline = Instant::now() + budget;
            while !self.group_gone {
                // WNOWAIT retains the direct child's PID throughout cleanup.
                // Stop revisiting the numeric group immediately after ESRCH.
                let result =
                    unsafe { libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL) };
                if result != 0
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                {
                    self.group_gone = true;
                    break;
                }
                if Instant::now() >= deadline {
                    break;
                }
                thread::sleep(
                    Duration::from_millis(5)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
            if !self.retired {
                let _ = self.child.kill();
            }
        }
        #[cfg(not(unix))]
        {
            let _ = budget;
            if !self.retired {
                let _ = self.child.kill();
            }
        }
        self.retired = true;
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        #[cfg(unix)]
        if !self.pid_reserved {
            return;
        }
        // A late fork can register after an earlier signal. Make the final
        // bounded group pass while the leader still reserves its PID, then reap.
        self.retire(Duration::from_millis(100));
        let _ = self.child.wait();
        #[cfg(unix)]
        {
            self.pid_reserved = false;
        }
    }
}
struct CapturedPipe<R> {
    input: R,
    bytes: Vec<u8>,
    limit: usize,
    fail_on_overflow: bool,
    diagnostics: Option<crate::diagnostics::ChildLog>,
    eof: bool,
}
impl<R: PipeRead> CapturedPipe<R> {
    fn new(input: R, limit: usize, fail_on_overflow: bool) -> Self {
        Self {
            input,
            bytes: Vec::new(),
            limit,
            fail_on_overflow,
            diagnostics: None,
            eof: false,
        }
    }
    fn drain(&mut self) -> Result<bool> {
        let mut received = false;
        let mut buffer = [0u8; 8192];
        // Fair bounded rounds keep both pipes flowing and cancellation/progress
        // callbacks live even when one stream writes continuously.
        for _ in 0..64 {
            if self.eof || !self.input.ready()? {
                break;
            }
            let n = match self.input.read(&mut buffer) {
                Ok(0) => {
                    self.eof = true;
                    break;
                }
                Ok(n) => n,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
                    ) =>
                {
                    continue;
                }
                Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => {
                    self.eof = true;
                    break;
                }
                Err(error) => return Err(error.into()),
            };
            received = true;
            if self.bytes.len() + n > self.limit {
                ensure!(
                    !self.fail_on_overflow,
                    "Native tool output exceeded its bound"
                );
                let keep = self.limit.saturating_sub(n);
                self.bytes.drain(..self.bytes.len().saturating_sub(keep));
            }
            self.bytes.extend_from_slice(&buffer[..n]);
            if let Some(diagnostics) = &mut self.diagnostics {
                diagnostics.push(&buffer[..n]);
            }
        }
        if self.eof {
            self.finish_diagnostics();
        }
        Ok(received)
    }
}
impl<R> CapturedPipe<R> {
    fn finish_diagnostics(&mut self) {
        if let Some(diagnostics) = &mut self.diagnostics {
            diagnostics.finish();
        }
    }
}
impl<R> Drop for CapturedPipe<R> {
    fn drop(&mut self) {
        self.finish_diagnostics();
    }
}
fn wait_for_pipes(
    stdout: &CapturedPipe<std::process::ChildStdout>,
    stderr: &CapturedPipe<std::process::ChildStderr>,
) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        // Small Linux pipes can become empty before the writer is scheduled
        // again. Wake on either stream instead of adding a fixed sleep to
        // every producer/consumer handoff. The cancellation bound stays 5 ms.
        let mut descriptors = [
            libc::pollfd {
                fd: if stdout.eof { -1 } else { stdout.input.as_raw_fd() },
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: if stderr.eof { -1 } else { stderr.input.as_raw_fd() },
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        if unsafe { libc::poll(descriptors.as_mut_ptr(), descriptors.len() as libc::nfds_t, 5) } < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (stdout, stderr);
        thread::sleep(Duration::from_millis(5));
    }
    Ok(())
}
fn command(
    command: Command,
    serial: &AtomicU64,
    generation: u64,
    timeout: Duration,
    poll: impl FnMut() -> Result<()>,
) -> Result<Vec<u8>> {
    command_observe_with_stderr(command, serial, generation, timeout, poll, |_, _| Ok(()),
        crate::diagnostics::ChildLog::engine("models"))
}
#[cfg(test)]
#[derive(Default)]
struct CommandTrace {
    rounds: u64,
    last_round: Option<Instant>,
    longest_round_gap: Duration,
    poll: Duration,
    stdout: Duration,
    stderr: Duration,
    observe: Duration,
    exit: Duration,
    retire: Duration,
}
#[cfg(test)]
fn command_timeout_detail(
    process: &Process,
    stdout_eof: bool,
    stderr_eof: bool,
    stdout_bytes: usize,
    stderr_bytes: usize,
    exit_seen: bool,
    trace: &CommandTrace,
) -> String {
    let mut state = String::from("unavailable");
    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>();
        if unsafe {
            libc::proc_pidinfo(
                process.child.id() as i32,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                size as i32,
            )
        } == size as i32
        {
            state = format!(
                "status:{} ppid:{} pgid:{}",
                info.pbi_status, info.pbi_ppid, info.pbi_pgid
            );
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(stat) = fs::read_to_string(format!("/proc/{}/stat", process.child.id())) {
            if let Some((_, fields)) = stat.rsplit_once(')') {
                let values = fields.split_whitespace().collect::<Vec<_>>();
                if values.len() >= 3 {
                    state = format!("status:{} ppid:{} pgid:{}", values[0], values[1], values[2]);
                }
            }
        }
    }
    #[cfg(unix)]
    let wait = format!("{:?}", process.last_waitid);
    #[cfg(not(unix))]
    let wait = String::from("owned process handle");
    format!(
        "Native download/extraction timed out (pid:{} exit_seen:{exit_seen} stdout_eof:{stdout_eof} stderr_eof:{stderr_eof} stdout_bytes:{stdout_bytes} stderr_bytes:{stderr_bytes} retired:{} rounds:{} longest_round_gap:{:?} poll:{:?} stdout_drain:{:?} stderr_drain:{:?} observe:{:?} exit_poll:{:?} retire:{:?} last_waitid:{wait} os:{state})",
        process.child.id(),
        process.retired,
        trace.rounds,
        trace.longest_round_gap,
        trace.poll,
        trace.stdout,
        trace.stderr,
        trace.observe,
        trace.exit,
        trace.retire
    )
}
#[derive(Debug)]
pub(super) struct CommandLaunch;

impl std::fmt::Display for CommandLaunch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Could not start the native download/extraction tool")
    }
}

impl std::error::Error for CommandLaunch {}

#[derive(Debug)]
pub(super) struct CommandExit {
    message: String,
    pub(super) status: std::process::ExitStatus,
}
impl CommandExit {
    pub(super) fn new(status: std::process::ExitStatus, message: impl Into<String>) -> Self {
        Self { message: message.into(), status }
    }
}

impl std::fmt::Display for CommandExit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CommandExit {}

/// Completion is the actual direct tool's exit status plus drained output, not
/// proof that a descriptor inherited by an escaped/unrelated process reached EOF.
/// Its currently buffered bytes are retained after owned descendants are retired.
pub(super) fn command_observe(
    command: Command,
    serial: &AtomicU64,
    generation: u64,
    timeout: Duration,
    poll: impl FnMut() -> Result<()>,
    observe: impl FnMut(&[u8], &[u8]) -> Result<()>,
) -> Result<Vec<u8>> {
    command_observe_with_stderr(command, serial, generation, timeout, poll, observe,
        crate::diagnostics::ChildLog::engine("engine"))
}

pub(super) fn command_observe_with_stderr(
    mut command: Command,
    serial: &AtomicU64,
    generation: u64,
    timeout: Duration,
    mut poll: impl FnMut() -> Result<()>,
    mut observe: impl FnMut(&[u8], &[u8]) -> Result<()>,
    diagnostics: crate::diagnostics::ChildLog,
) -> Result<Vec<u8>> {
    cancelled(serial, generation)?;
    let source = diagnostics.source();
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let child = command
        .spawn()
        .context(CommandLaunch)?;
    let mut process = Process {
        child,
        retired: false,
        #[cfg(unix)]
        pid_reserved: true,
        #[cfg(unix)]
        group_gone: false,
        #[cfg(all(test, unix))]
        last_waitid: None,
    };
    let mut stdout = CapturedPipe::new(
        process
            .child
            .stdout
            .take()
            .context("Native tool stdout missing")?,
        16 * 1024 * 1024,
        true,
    );
    let mut stderr = CapturedPipe::new(
        process
            .child
            .stderr
            .take()
            .context("Native tool stderr missing")?,
        64 * 1024,
        false,
    );
    stderr.diagnostics = Some(diagnostics);
    let deadline = Instant::now() + timeout;
    let mut exited = None;
    let mut exited_at = None;
    let mut quiet_since = None;
    #[cfg(test)]
    let mut trace = CommandTrace::default();
    macro_rules! phase {
        ($field:ident, $expression:expr) => {{
            #[cfg(test)]
            let began = Instant::now();
            let value = $expression;
            #[cfg(test)]
            {
                trace.$field += began.elapsed();
            }
            value
        }};
    }
    let status = loop {
        cancelled(serial, generation)?;
        #[cfg(test)]
        {
            trace.rounds += 1;
            if let Some(previous) = trace.last_round.replace(Instant::now()) {
                trace.longest_round_gap = trace.longest_round_gap.max(previous.elapsed());
            }
        }
        if Instant::now() >= deadline {
            #[cfg(test)]
            anyhow::bail!(
                "{}",
                command_timeout_detail(
                    &process,
                    stdout.eof,
                    stderr.eof,
                    stdout.bytes.len(),
                    stderr.bytes.len(),
                    exited.is_some(),
                    &trace
                )
            );
            #[cfg(not(test))]
            anyhow::bail!("Native download/extraction timed out");
        }
        phase!(poll, poll())?;
        let out = phase!(stdout, stdout.drain())?;
        let err = phase!(stderr, stderr.drain())?;
        phase!(observe, observe(&stdout.bytes, &stderr.bytes))?;
        if exited.is_none() {
            exited = phase!(exit, process.exit_status())?;
            if exited.is_some() {
                exited_at = Some(Instant::now());
            }
        }
        if let Some(status) = exited {
            if stdout.eof && stderr.eof {
                break status;
            }
            // Preserve tools which finish a last short-lived writer after the
            // direct process exits. The caller's existing deadline remains hard.
            if !process.retired
                && exited_at.is_some_and(|at| at.elapsed() >= Duration::from_millis(500))
            {
                phase!(
                    retire,
                    process.retire(
                        Duration::from_millis(100)
                            .min(deadline.saturating_duration_since(Instant::now())),
                    )
                );
                crate::diagnostics::info(source, "tool exited with inherited output still open; retained the output received during the 500 ms grace period");
            }
            if process.retired {
                if out || err {
                    quiet_since = None;
                } else {
                    let quiet = quiet_since.get_or_insert_with(Instant::now);
                    if quiet.elapsed() >= Duration::from_millis(20) {
                        break status;
                    }
                }
            }
        }
        if !out && !err {
            wait_for_pipes(&stdout, &stderr)?;
        }
    };
    stdout.finish_diagnostics();
    stderr.finish_diagnostics();
    observe(&stdout.bytes, &stderr.bytes)?;
    let error = String::from_utf8_lossy(&stderr.bytes)
        .chars()
        .rev()
        .take(2000)
        .collect::<String>()
        .chars()
        .rev()
        .collect::<String>();
    ensure!(
        status.success(),
        CommandExit::new(status, if error.trim().is_empty() {
            "Native download/extraction failed"
        } else {
            error.trim()
        })
    );
    Ok(std::mem::take(&mut stdout.bytes))
}
/// Read only the final response. Redirects and preliminary replies can
/// declare a length for their own bodies.
fn declared_length(headers: &str) -> Option<u64> {
    let response = headers.trim_end().rsplit("\r\n\r\n").next()?;
    let mut lines = response.lines();
    let status = lines.next()?.split_ascii_whitespace().nth(1)?;
    if status != "200" { return None; }
    lines.filter_map(|line| line.split_once(':')).find_map(|(name, value)| {
        name.eq_ignore_ascii_case("content-length")
            .then(|| value.trim().parse::<u64>().ok().filter(|length| *length > 0))
            .flatten()
    })
}

#[cfg(test)]
#[test]
fn progress_uses_only_the_successful_response_length() {
    let redirect = "HTTP/1.1 302 Found\r\ncontent-length: 20\r\n\r\n";
    assert_eq!(declared_length(&format!("{redirect}HTTP/2 200\r\nContent-Length: 1000000\r\n\r\n")), Some(1_000_000));
    assert_eq!(declared_length(&format!("{redirect}HTTP/2 200\r\nTransfer-Encoding: chunked\r\n\r\n")), None);
    assert_eq!(declared_length("HTTP/2 200\r\nContent-Length: 0\r\n\r\n"), None);
}

fn fetch(
    part: &Part,
    destination: &Path,
    fixture: bool,
    serial: &AtomicU64,
    generation: u64,
    progress: impl FnMut(f32),
) -> Result<()> {
    fetch_part(part, destination, fixture, serial, generation, progress).inspect_err(|error| {
        let artifact = crate::diagnostics::short_path(&part.file);
        if cancelled(serial, generation).is_err() {
            crate::diagnostics::info("models", format!("download cancelled: {artifact}"));
        } else {
            crate::diagnostics::failure("models", crate::diagnostics::Level::Error,
                &format!("download failed: {artifact}"), error);
        }
    })
}
fn fetch_part(
    part: &Part,
    destination: &Path,
    fixture: bool,
    serial: &AtomicU64,
    generation: u64,
    mut progress: impl FnMut(f32),
) -> Result<()> {
    let started = Instant::now();
    crate::diagnostics::info("models", format!("downloading {}", part.file.display()));
    let parent = destination.parent().context("Invalid model destination")?;
    fs::create_dir_all(parent)?;
    let headers = sibling(destination, &token(), "headers");
    OpenOptions::new().write(true).create_new(true).open(&headers)?;
    let mut curl = Command::new(if cfg!(windows) { "curl.exe" } else { "curl" });
    curl.args([
        "--location",
        "--fail",
        "--silent",
        "--show-error",
        "--connect-timeout",
        "20",
        "--max-time",
        "7200",
        "--retry",
        "2",
        "--retry-delay",
        "1",
        "--proto",
        if fixture { "=http,https" } else { "=https" },
        "--proto-redir",
        if fixture { "=http,https" } else { "=https" },
        "--output",
    ])
    .arg(destination)
    .arg("--dump-header")
    .arg(&headers)
    .args(["--write-out", "%{http_code}", "--url"])
    .arg(&part.url);
    let maximum = (part.mb * 1_000_000 * 3).max(part.min_bytes);
    let estimate = (part.mb * 1_000_000).max(1);
    let mut status = None;
    let result = command_observe_with_stderr(curl, serial, generation, Duration::from_secs(7250), || {
        let bytes = fs::metadata(destination).map_or(0, |m| m.len());
        ensure!(
            bytes <= maximum,
            "Model download exceeded its expected size"
        );
        let total = if bytes == 0 { None } else {
            let mut raw = String::new();
            File::open(&headers).and_then(|file| file.take(64 * 1024).read_to_string(&mut raw))
                .ok().and_then(|_| declared_length(&raw))
        }.unwrap_or(estimate);
        progress((bytes as f64 / total as f64 * 100.).min(99.) as f32);
        Ok(())
    }, |stdout, _| {
        status = std::str::from_utf8(stdout).ok().and_then(|code| code.parse::<u16>().ok());
        Ok(())
    }, crate::diagnostics::ChildLog::engine("models")).map_err(|error| {
        if let Some(status @ 400..=599) = status {
            error.context(crate::i18n::UserError::new("main.error.downloadFailedHttp", format!("Model download failed (HTTP {status})"))
                .with_vars(vec![("status", status.to_string())]))
        } else {
            error
        }
    });
    // Some curl builds report a short transfer on stderr but still exit
    // successfully. Compare the saved bytes to the final response length
    // before checking the file signature or publishing the download.
    let mut response_headers = String::new();
    let expected_size = File::open(&headers)
        .and_then(|file| file.take(64 * 1024).read_to_string(&mut response_headers))
        .ok()
        .and_then(|_| declared_length(&response_headers));
    let _ = remove(&headers);
    let result = result?;
    ensure!(
        result == b"200",
        match status {
            Some(status @ 100..=599) => anyhow::Error::from(crate::i18n::UserError::new(
                "main.error.downloadFailedHttp",
                "Unexpected HTTP response while downloading model"
            ).with_vars(vec![("status", status.to_string())])),
            _ => anyhow::anyhow!("Unexpected HTTP response while downloading model"),
        }
    );
    if let Some(expected_size) = expected_size {
        let actual_size = fs::metadata(destination)?.len();
        if actual_size != expected_size {
            let (key, fallback) = if actual_size < expected_size {
                ("main.error.downloadStoppedShort", "Model download ended before its declared length")
            } else {
                ("main.error.downloadOverran", "Model download exceeded its declared length")
            };
            anyhow::bail!(crate::i18n::UserError::new(key, fallback).with_vars(vec![
                ("got", format!("{:.1}", actual_size as f64 / 1e6)),
                ("total", format!("{:.1}", expected_size as f64 / 1e6)),
            ]));
        }
    }
    ensure!(
        valid_part(destination, part),
        "Downloaded model is incomplete or has an incompatible format"
    );
    // Flushing a completed file requires write access on Windows.
    OpenOptions::new()
        .write(true)
        .open(destination)?
        .sync_all()?;
    cancelled(serial, generation)?;
    crate::diagnostics::info("models", format!(
        "saved {} ({:.1} MB) · {:.1} ms", part.file.display(),
        fs::metadata(destination).map_or(0, |file| file.len()) as f64 / 1e6,
        crate::diagnostics::elapsed_ms(started),
    ));
    Ok(())
}
fn extract(
    archive: &Path,
    destination: &Path,
    serial: &AtomicU64,
    generation: u64,
    progress: &mut impl FnMut(f32),
) -> Result<()> {
    crate::diagnostics::info("models", "extracting model archive");
    let mut list = Command::new("tar");
    list.arg("-tzf").arg(archive);
    let entries = command(list, serial, generation, Duration::from_secs(600), || {
        progress(92.);
        Ok(())
    })?;
    let names = std::str::from_utf8(&entries).context("Invalid archive entry names")?;
    ensure!(!names.is_empty(), "Downloaded pack is empty");
    for name in names.lines() {
        let normalized = name.replace('\\', "/");
        ensure!(
            !normalized.contains(':')
                && Path::new(&normalized)
                    .components()
                    .all(|c| matches!(c, Component::Normal(_) | Component::CurDir)),
            "Pack contains a path outside its installation folder"
        );
    }
    fs::create_dir_all(destination)?;
    let mut tar = Command::new("tar");
    tar.arg("-xzf").arg(archive).arg("-C").arg(destination);
    command(tar, serial, generation, Duration::from_secs(1200), || {
        progress(92.);
        Ok(())
    })?;
    let root = destination.canonicalize()?;
    let mut stack = vec![root.clone()];
    let mut bytes = 0u64;
    let mut count = 0;
    while let Some(dir) = stack.pop() {
        cancelled(serial, generation)?;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            count += 1;
            ensure!(count <= 250_000, "Pack contains too many files");
            let meta = fs::symlink_metadata(entry.path())?;
            if meta.file_type().is_symlink() {
                ensure!(
                    entry.path().canonicalize()?.starts_with(&root),
                    "Pack contains a link outside its installation folder"
                );
            } else if meta.is_dir() {
                stack.push(entry.path());
            } else {
                ensure!(
                    meta.is_file(),
                    "Pack contains an unsupported filesystem entry"
                );
                bytes = bytes
                    .checked_add(meta.len())
                    .context("Pack size overflow")?;
                ensure!(bytes <= 20_000_000_000, "Expanded pack exceeds size limit");
            }
        }
    }
    Ok(())
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    file: PathBuf,
    old: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Journal {
    version: u8,
    id: String,
    committed: bool,
    changes: Vec<Change>,
}
fn location(config: &Config, entry: &Entry, file: &Path) -> PathBuf {
    if entry.archive {
        config.pack.clone()
    } else {
        config.models.join(file)
    }
}
fn journal_path(config: &Config, entry: &Entry) -> PathBuf {
    let parent = if entry.archive {
        config.pack.parent().unwrap()
    } else {
        &config.models
    };
    parent.join(format!(".gpui-model-{}.transaction.json", entry.id))
}
fn publish_journal(path: &Path, journal: &Journal) -> Result<()> {
    let temporary = sibling(path, &journal.id, "journal");
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)?;
    let result = (|| {
        file.write_all(&serde_json::to_vec(journal)?)?;
        file.sync_all()?;
        super::project_store::replace(&temporary, path)?;
        sync_dir(path.parent().unwrap())
    })();
    let _ = remove(&temporary);
    result
}
fn finish(config: &Config, entry: &Entry, journal: &Journal) -> Result<()> {
    if entry.archive {
        return finish_pack(config, entry, journal);
    }
    for change in &journal.changes {
        let dest = location(config, entry, &change.file);
        let previous = sibling(&dest, &journal.id, "previous");
        let incoming = sibling(&dest, &journal.id, "incoming");
        if !journal.committed {
            if previous.exists() {
                remove(&dest)?;
                fs::rename(&previous, &dest)?;
            } else if !change.old && !incoming.exists() {
                remove(&dest)?;
            }
        }
        remove(&incoming)?;
        remove(&previous)?;
        sync_dir(dest.parent().unwrap())?;
    }
    remove(&journal_path(config, entry))?;
    sync_dir(journal_path(config, entry).parent().unwrap())
}

fn path_present(path: &Path) -> std::io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

fn finish_pack(config: &Config, entry: &Entry, journal: &Journal) -> Result<()> {
    let dest = &config.pack;
    let previous = sibling(dest, &journal.id, "previous");
    let incoming = sibling(dest, &journal.id, "incoming");
    let old = journal.changes[0].old;
    if !(owned_pack(config, dest) && pack_complete(config, dest)) {
        let destination_present = path_present(dest)?;
        let previous_present = path_present(&previous)?;
        let incoming_present = path_present(&incoming)?;
        if !destination_present {
            if previous_present {
                move_pack(&previous, dest)?;
            }
        } else {
            // Before the first rename, discarding staging cannot affect the
            // old pack. In any ambiguous state retain both recovery copies.
            ensure!(
                !journal.committed && !previous_present && old && incoming_present,
                pack_folder_error(config, "The interrupted splitter swap could not be settled safely")
            );
        }
    }
    remove(&previous)?;
    sync_dir(dest.parent().unwrap())?;
    remove(&journal_path(config, entry))?;
    // At this point any remaining staging is an orphan the next cache owner
    // can sweep. This also makes rollback to a damaged old pack restartable.
    sync_dir(dest.parent().unwrap())?;
    discard_pack_staging(&incoming, remove);
    Ok(())
}

fn pack_transaction_id(id: &str) -> bool {
    let mut pieces = id.split('-');
    let number = |piece: &str| {
        piece.bytes().all(|byte| byte.is_ascii_digit())
            && (piece == "0" || !piece.starts_with('0'))
            && piece.parse::<u64>().is_ok()
    };
    pieces.next().is_some_and(|pid| number(pid) && pid.parse::<u32>().is_ok_and(|pid| pid != 0))
        && pieces.next().is_some_and(number)
        && pieces.next().is_some_and(number)
        && pieces.next().is_none()
}

/// Run only after recovery succeeded under the installer cache lock. No
/// active transaction can own these paths, and an unsettled journal blocks
/// the sweep. Previous copies may still be useful and are never swept.
fn sweep_pack_staging(config: &Config) {
    sweep_pack_staging_with(config, remove);
}

fn discard_pack_staging(path: &Path, remove_orphan: impl FnOnce(&Path) -> Result<()>) {
    if let Err(error) = remove_orphan(path) {
        crate::diagnostics::failure("models", crate::diagnostics::Level::Warn,
            "could not discard abandoned splitter staging", &error);
    }
}

fn sweep_pack_staging_with(config: &Config, remove_orphan: impl Fn(&Path) -> Result<()>) {
    let prefix = format!(".{}.gpui-", config.pack.file_name().unwrap().to_string_lossy());
    let read = fs::read_dir(config.pack.parent().unwrap());
    let scan_error = |error: std::io::Error| {
        crate::diagnostics::failure("models", crate::diagnostics::Level::Warn,
            "could not scan abandoned splitter staging", &error.into());
    };
    let entries = match read {
        Ok(entries) => entries,
        Err(error) => { scan_error(error); return; }
    };
    for candidate in entries {
        let candidate = match candidate {
            Ok(candidate) => candidate,
            Err(error) => { scan_error(error); continue; }
        };
        let name = candidate.file_name();
        let Some(suffix) = name.to_str().and_then(|name| name.strip_prefix(&prefix)) else { continue };
        let Some((id, kind)) = suffix.split_once('.') else { continue };
        if !pack_transaction_id(id) {
            continue;
        }
        let file_type = match candidate.file_type() {
            Ok(file_type) => file_type,
            Err(error) => { scan_error(error); continue; }
        };
        if (kind == "incoming" && file_type.is_dir()) || (kind == "tar.gz" && file_type.is_file()) {
            discard_pack_staging(&candidate.path(), &remove_orphan);
        }
    }
}
fn recover(config: &Config, entry: &Entry) -> Result<()> {
    let path = journal_path(config, entry);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    ensure!(meta.is_file(), "Invalid model transaction journal file");
    let file = File::open(&path)?;
    let mut bytes = vec![];
    file.take(16385).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 16384, "Invalid model transaction journal");
    let journal: Journal = serde_json::from_slice(&bytes)?;
    ensure!(
        journal.version == 1
            && !journal.id.is_empty()
            && journal.id.len() < 80
            && journal.id.bytes().all(|b| b.is_ascii_digit() || b == b'-')
            && !journal.changes.is_empty()
            && journal.changes.len() <= 3
            && (!entry.archive || journal.changes.len() == 1 && pack_transaction_id(&journal.id)),
        "Invalid model transaction identity"
    );
    let mut files = std::collections::BTreeSet::new();
    for change in &journal.changes {
        ensure!(
            entry.parts.iter().any(|p| p.file == change.file) && files.insert(&change.file),
            "Model transaction contains an unrelated path"
        );
    }
    finish(config, entry, &journal).inspect_err(|error| {
        crate::diagnostics::failure("models", crate::diagnostics::Level::Warn,
            "could not settle an interrupted model install", error);
    })?;
    crate::diagnostics::info("models", if journal.committed {
        "settled the committed model transaction and cleared superseded parts"
    } else { "restored model files from an interrupted install" });
    Ok(())
}
pub fn cache_lock(config: &Config, entry: &Entry) -> Result<crate::file_lease::Lease> {
    let dir = if entry.archive {
        config.pack.parent().unwrap()
    } else {
        &config.models
    };
    fs::create_dir_all(dir)?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(format!(".gpui-model-{}.lock", entry.id)))?;
    crate::file_lease::Lease::acquire(file)
        .context("Another SingZ instance is installing this model")
}
fn pack_use_file(config: &Config) -> Result<File> {
    let parent = config.pack.parent().context("Invalid splitter directory")?;
    fs::create_dir_all(parent)?;
    let mut name = std::ffi::OsString::from(".");
    name.push(config.pack.file_name().context("Invalid splitter directory")?);
    name.push(".gpui-use.lock");
    Ok(OpenOptions::new().read(true).write(true).create(true).truncate(false).open(parent.join(name))?)
}

/// The lease stays live until the process using the pack has exited or been
/// retired. It is separate from the installer's staging/cache ownership.
pub(crate) fn use_pack(config: &Config) -> Result<crate::file_lease::Lease> {
    crate::file_lease::Lease::shared(pack_use_file(config)?).map_err(|error| {
        if error.kind() == std::io::ErrorKind::WouldBlock {
            pack_busy("The splitter pack is being replaced").into()
        } else {
            error.into()
        }
    })
}

pub(crate) fn is_pack_busy(error: &anyhow::Error) -> bool {
    error.downcast_ref::<crate::i18n::UserError>()
        .is_some_and(|error| error.diagnostic_key() == PACK_BUSY_KEY)
}

fn replace_pack_lease(config: &Config) -> Result<crate::file_lease::Lease> {
    try_replace_pack(config)?.ok_or_else(|| pack_busy("The splitter pack is in use").into())
}

fn try_replace_pack(config: &Config) -> Result<Option<crate::file_lease::Lease>> {
    match crate::file_lease::Lease::acquire(pack_use_file(config)?) {
        Ok(lease) => Ok(Some(lease)),
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn wait_for_pack(
    config: &Config,
    serial: &AtomicU64,
    generation: u64,
    progress: &mut impl FnMut(InstallProgress),
) -> Result<crate::file_lease::Lease> {
    loop {
        cancelled(serial, generation)?;
        if let Some(lease) = try_replace_pack(config)? {
            cancelled(serial, generation)?;
            progress(InstallProgress::PublishingPack);
            return Ok(lease);
        }
        progress(InstallProgress::WaitingForPack);
        thread::sleep(Duration::from_millis(50));
    }
}

const PACK_BUSY_KEY: &str = "models.splitter.inUse";

fn pack_busy(detail: &'static str) -> crate::i18n::UserError {
    crate::i18n::UserError::new(PACK_BUSY_KEY, detail)
}

fn pack_folder_error(config: &Config, detail: &'static str) -> crate::i18n::UserError {
    crate::i18n::UserError::new("models.splitter.moveFolder", detail).with_vars(vec![
        ("folder", config.pack.to_string_lossy().into_owned()),
        ("button", crate::i18n::t("settings.wizard.tryAgainButton")),
    ])
}

/// Settles an interrupted install and says whether the entry is installed. An
/// error means an install is running or unsettled: its files prove nothing yet.
pub fn recover_entry(config: &Config, entry: &Entry) -> Result<bool> {
    let _lock = cache_lock(config, entry)?;
    let _pack_lease = (entry.archive && path_present(&journal_path(config, entry))?)
        .then(|| replace_pack_lease(config)).transpose()?;
    recover(config, entry)?;
    if entry.archive {
        sweep_pack_staging(config);
    }
    Ok(present(config, entry))
}
fn owned_pack(config: &Config, root: &Path) -> bool {
    fs::symlink_metadata(root).is_ok_and(|meta| meta.is_dir())
        && fs::symlink_metadata(root.join("python")).is_ok_and(|meta| meta.is_dir())
        && pack_version(config, root).is_some_and(|version| version > 0)
}

fn existing_pack(config: &Config) -> Result<bool> {
    let present = path_present(&config.pack)?;
    if present {
        ensure!(owned_pack(config, &config.pack), pack_folder_error(config, "The splitter pack could not be identified"));
    }
    Ok(present)
}

pub(crate) fn report_pack_refusal(config: &Config, root: &Path) {
    use crate::diagnostics::{event, Level};
    let manifest = read_pack_manifest(root);
    if config.flavor == Flavor::Linux {
        let expected = if cfg!(target_arch = "aarch64") { "linux-arm64" } else { "linux-x64" };
        let actual = manifest.as_ref().and_then(|value| value["target"].as_str());
        if actual != Some(expected) {
            let actual = match actual { Some("linux-arm64") => "linux-arm64", Some("linux-x64") => "linux-x64", _ => "unknown target" };
            event("models", format!("splitter pack targets {actual}, expected {expected}"), Level::Warn);
        }
    }
    let version = manifest.as_ref().and_then(|value| value["formatVersion"].as_u64()).unwrap_or(0);
    if version < config.flavor.pack_format() {
        event("models", format!("splitter pack is format v{version}, app needs v{}", config.flavor.pack_format()), Level::Warn);
    }
    if !regular(&root.join("python/models/uvr/UVR_MDXNET_KARA_2.onnx"), 1) {
        event("models", "splitter pack has no vocal model", Level::Warn);
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum InstallProgress {
    Percent(f32),
    WaitingForPack,
    PublishingPack,
}

pub fn install(
    config: &Config,
    entry: &Entry,
    serial: &AtomicU64,
    generation: u64,
    mut progress: impl FnMut(InstallProgress),
) -> Result<()> {
    install_entry(config, entry, serial, generation, &mut progress).inspect_err(|error| {
        if cancelled(serial, generation).is_ok() {
            crate::diagnostics::failure("models", crate::diagnostics::Level::Error, "install failed", error);
        }
    })
}
fn install_entry(
    config: &Config, entry: &Entry, serial: &AtomicU64, generation: u64,
    mut progress: impl FnMut(InstallProgress),
) -> Result<()> {
    let _lock = cache_lock(config, entry)?;
    {
        // Refuse immediately if a job already uses the pack. Once recovery
        // is done, readers may run while the new archive downloads.
        let _pack_lease = entry.archive.then(|| replace_pack_lease(config)).transpose()?;
        recover(config, entry)?;
    }
    cancelled(serial, generation)?;
    if entry.archive {
        sweep_pack_staging(config);
        ensure!(entry.parts.len() == 1, "Splitter pack requires one archive");
        existing_pack(config)?;
    }
    let id = token();
    let was_present = present(config, entry);
    let wanted: Vec<_> = entry
        .parts
        .iter()
        .filter(|p| entry.archive || was_present || !valid_part(&config.models.join(&p.file), p))
        .collect();
    let total = wanted.iter().map(|p| p.mb).sum::<u64>().max(1);
    let mut journal = Journal {
        version: 1,
        id,
        committed: false,
        changes: vec![],
    };
    let mut completed = 0u64;
    let mut archive_file = None;
    let mut pack_swap = None;
    let result = (|| {
        for part in wanted {
            cancelled(serial, generation)?;
            let dest = location(config, entry, &part.file);
            fs::create_dir_all(dest.parent().unwrap())?;
            let incoming = sibling(&dest, &journal.id, "incoming");
            if entry.archive {
                fs::create_dir(&incoming)?;
            }
            journal.changes.push(Change {
                file: part.file.clone(),
                old: dest.exists(),
            });
            if entry.archive {
                let archive = sibling(&dest, &journal.id, "tar.gz");
                archive_file = Some(archive.clone());
                fetch(part, &archive, config.fixture, serial, generation, |p| {
                    progress(InstallProgress::Percent(p * 0.9))
                })?;
                progress(InstallProgress::Percent(92.));
                extract(&archive, &incoming, serial, generation, &mut |p| {
                    progress(InstallProgress::Percent(p));
                })?;
                if !pack_complete(config, &incoming) {
                    report_pack_refusal(config, &incoming);
                    anyhow::bail!(crate::i18n::UserError::new("main.error.splitterPackIncompatible", "Downloaded splitter pack is incompatible with this build"));
                }
            } else {
                fetch(part, &incoming, config.fixture, serial, generation, |p| {
                    progress(InstallProgress::Percent(
                        ((completed as f64 + part.mb as f64 * p as f64 / 100.) / total as f64 * 99.)
                            as f32,
                    ))
                })?;
                completed += part.mb;
            }
        }
        cancelled(serial, generation)?;
        if journal.changes.is_empty() {
            return Ok(());
        }
        if entry.archive {
            pack_swap = Some(wait_for_pack(config, serial, generation, &mut progress)?);
        }
        commit_install(config, entry, &mut journal)
    })();
    // Only transaction-owned files are ever removed. A pre-publication error
    // leaves existing destinations intact; a published partial group rolls back.
    let cleanup = if journal_path(config, entry).exists() {
        recover(config, entry)
    } else {
        for change in &journal.changes {
            let _ = remove(&sibling(
                &location(config, entry, &change.file),
                &journal.id,
                "incoming",
            ));
        }
        Ok(())
    };
    if let Some(archive) = archive_file {
        let _ = remove(&archive);
    }
    drop(pack_swap);
    result?;
    cleanup?;
    for change in &journal.changes {
        crate::diagnostics::info("models", format!("{} part installed ({})", entry.id, crate::diagnostics::short_path(&change.file)));
    }
    if journal.committed {
        crate::diagnostics::info("models", format!("{} installed", entry.id));
    }
    progress(InstallProgress::Percent(100.));
    Ok(())
}

fn commit_install(config: &Config, entry: &Entry, journal: &mut Journal) -> Result<()> {
    if entry.archive {
        journal.changes[0].old = existing_pack(config)?;
    }
    let move_into_place = |from: &Path, to: &Path| {
        if entry.archive {
            move_pack(from, to)
        } else {
            fs::rename(from, to)
        }
    };
    let path = journal_path(config, entry);
    publish_journal(&path, journal)?;
    for change in &journal.changes {
        let dest = location(config, entry, &change.file);
        if change.old {
            move_into_place(&dest, &sibling(&dest, &journal.id, "previous"))?;
        }
        move_into_place(&sibling(&dest, &journal.id, "incoming"), &dest)?;
        sync_dir(dest.parent().unwrap())?;
    }
    journal.committed = true;
    publish_journal(&path, journal)
}

fn move_pack(from: &Path, to: &Path) -> std::io::Result<()> {
    move_pack_with(from, to, crate::project_rename::exclusive_move)
}

fn move_pack_with(
    from: &Path,
    to: &Path,
    exclusive: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    match exclusive(from, to) {
        Err(error) if exclusive_rename_unsupported(&error) => {
            if path_present(to)? {
                return Err(std::io::ErrorKind::AlreadyExists.into());
            }
            // Both native installer and pack-use leases are still held.
            fs::rename(from, to)
        }
        result => result,
    }
}

fn exclusive_rename_unsupported(error: &std::io::Error) -> bool {
    let raw = error.raw_os_error();
    #[cfg(target_os = "macos")]
    if raw == Some(libc::ENOTSUP) {
        return true;
    }
    #[cfg(target_os = "linux")]
    if matches!(raw, Some(libc::EINVAL | libc::ENOSYS | libc::EOPNOTSUPP)) {
        return true;
    }
    #[cfg(windows)]
    if matches!(raw, Some(1 | 50)) { // ERROR_INVALID_FUNCTION, ERROR_NOT_SUPPORTED
        return true;
    }
    error.kind() == std::io::ErrorKind::Unsupported
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(Config, Entry);
    impl Fixture {
        fn new() -> Self {
            Self::new_in(&std::env::temp_dir())
        }
        fn new_in(parent: &Path) -> Self {
            let root = parent.join(format!(
                "singz-model-install-{}-{}",
                std::process::id(),
                SERIAL.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(root.join("models")).unwrap();
            let parts = ["one.gguf", "two.gguf", "three.gguf"]
                .into_iter()
                .map(|file| Part {
                    file: file.into(),
                    url: format!("https://example.invalid/{file}"),
                    mb: 1,
                    min_bytes: 4,
                    kind: FileKind::Gguf,
                })
                .collect();
            let entry = Entry {
                id: "qwen-asr".into(),
                label: "Speech".into(),
                description: "Fixture".into(),
                optional: true,
                parts,
                archive: false,
            };
            let config = Config {
                models: root.join("models"),
                pack: root.join("pack"),
                flavor: Flavor::AppleSilicon,
                entries: vec![entry.clone()],
                fixture: true,
            };
            Self(config, entry)
        }
        fn journal(&self, id: &str) -> Journal {
            Journal {
                version: 1,
                id: id.into(),
                committed: false,
                changes: self
                    .1
                    .parts
                    .iter()
                    .map(|p| Change {
                        file: p.file.clone(),
                        old: true,
                    })
                    .collect(),
            }
        }
        fn archive_transaction(&self) -> (Entry, Journal) {
            let mut entry = self.1.clone();
            entry.id = "gpu-splitter".into();
            entry.archive = true;
            entry.parts.truncate(1);
            let mut journal = self.journal("2-3-4");
            journal.changes.truncate(1);
            (entry, journal)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(self.0.models.parent().unwrap());
        }
    }
    fn write_pack(path: &Path, version: u64, label: &str, with_vocals: bool) {
        let python = path.join("python");
        fs::create_dir_all(python.join("bin")).unwrap();
        fs::write(python.join("bin/python3"), b"fixture").unwrap();
        fs::write(
            python.join("pack.json"),
            serde_json::to_vec(&serde_json::json!({"formatVersion": version, "fixture": label})).unwrap(),
        ).unwrap();
        if with_vocals {
            let models = python.join("models/uvr");
            fs::create_dir_all(&models).unwrap();
            fs::write(models.join("UVR_MDXNET_KARA_2.onnx"), b"fixture vocals").unwrap();
        }
    }

    struct ArchiveServer {
        url: String,
        requests: std::sync::Arc<AtomicU64>,
        done: std::sync::Arc<std::sync::atomic::AtomicBool>,
        worker: Option<thread::JoinHandle<()>>,
    }

    impl ArchiveServer {
        fn new() -> Self {
            use std::{io::{BufRead, BufReader}, net::TcpListener, sync::{Arc, atomic::AtomicBool}};
            let f = Fixture::new();
            let staging = f.0.pack.join("source");
            write_pack(&staging, Flavor::AppleSilicon.pack_format(), "replacement", true);
            let archive = f.0.models.join("fixture.tar.gz");
            assert!(Command::new("tar").arg("-czf").arg(&archive).arg("-C").arg(&staging)
                .arg("python").status().unwrap().success());
            let bytes = fs::read(&archive).unwrap();
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let url = format!("http://{}/pack", listener.local_addr().unwrap());
            listener.set_nonblocking(true).unwrap();
            let requests = Arc::new(AtomicU64::new(0));
            let done = Arc::new(AtomicBool::new(false));
            let count = requests.clone();
            let stop = done.clone();
            let worker = thread::spawn(move || {
                while !stop.load(Ordering::Acquire) {
                    let mut stream = match listener.accept() {
                        Ok((stream, _)) => stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(5));
                            continue;
                        }
                        Err(error) => panic!("Fixture listener failed: {error}"),
                    };
                    // Windows and macOS hand the listener's non-blocking mode on.
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                    stream.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
                    let mut reader = BufReader::new(&stream);
                    let mut line = String::new();
                    while reader.read_line(&mut line).unwrap() > 0 && line != "\r\n" {
                        line.clear();
                    }
                    count.fetch_add(1, Ordering::Release);
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).unwrap();
                    stream.write_all(&bytes).unwrap();
                }
            });
            Self { url, requests, done, worker: Some(worker) }
        }

        fn entry(&self, fixture: &Fixture) -> Entry {
            let (mut entry, _) = fixture.archive_transaction();
            entry.parts[0].url.clone_from(&self.url);
            entry.parts[0].kind = FileKind::Archive;
            entry
        }

        fn request_count(&self) -> u64 {
            self.requests.load(Ordering::Acquire)
        }
    }

    impl Drop for ArchiveServer {
        fn drop(&mut self) {
            self.done.store(true, Ordering::Release);
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    fn wait_at_publication(cancel: bool) {
        use std::sync::mpsc;
        let server = ArchiveServer::new();
        let f = Fixture::new();
        let entry = server.entry(&f);
        write_pack(&f.0.pack, Flavor::AppleSilicon.pack_format(), "original", true);
        let serial = AtomicU64::new(1);
        let (reader_tx, reader_rx) = mpsc::channel();
        let (waiting_tx, waiting_rx) = mpsc::channel();
        let (publishing_tx, publishing_rx) = mpsc::channel();
        let (finished_tx, finished_rx) = mpsc::channel();
        let config = &f.0;
        let serial_ref = &serial;
        thread::scope(|scope| {
            scope.spawn(move || {
                let mut reader_tx = Some(reader_tx);
                let mut waiting_tx = Some(waiting_tx);
                let result = install(config, &entry, serial_ref, 1, |progress| match progress {
                    InstallProgress::Percent(percent) if percent >= 92. => {
                        if let Some(sender) = reader_tx.take() {
                            sender.send(use_pack(config).unwrap()).unwrap();
                        }
                    }
                    InstallProgress::WaitingForPack => {
                        if let Some(sender) = waiting_tx.take() {
                            sender.send(()).unwrap();
                        }
                    }
                    InstallProgress::PublishingPack => {
                        assert!(is_pack_busy(&use_pack(config).err().expect("Publication did not own the lease")));
                        assert_eq!(read_pack_manifest(&config.pack).unwrap()["fixture"], "original");
                        publishing_tx.send(()).unwrap();
                    }
                    _ => {}
                });
                let _ = finished_tx.send(result);
            });
            let reader = reader_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            waiting_rx.recv_timeout(Duration::from_secs(10)).unwrap();
            assert!(publishing_rx.try_recv().is_err(), "Publication began with a live reader");
            assert_eq!(server.request_count(), 1);
            assert_eq!(read_pack_manifest(&config.pack).unwrap()["fixture"], "original");
            assert!(fs::read_dir(config.pack.parent().unwrap()).unwrap()
                .map(|entry| entry.unwrap().path())
                .any(|path| path.extension().is_some_and(|ext| ext == "incoming")
                    && pack_complete(config, &path)));
            if cancel {
                serial.fetch_add(1, Ordering::AcqRel);
                let result = finished_rx.recv_timeout(Duration::from_secs(5));
                drop(reader);
                assert!(result.unwrap().is_err(), "A cancelled waiter published its archive");
            } else {
                drop(reader);
                finished_rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
            }
        });
        assert_eq!(publishing_rx.try_iter().count(), usize::from(!cancel));
        assert_eq!(server.request_count(), 1);
        let expected = if cancel { "original" } else { "replacement" };
        assert_eq!(read_pack_manifest(&config.pack).unwrap()["fixture"], expected);
        assert!(!fs::read_dir(config.pack.parent().unwrap()).unwrap().any(|entry| {
            let name = entry.unwrap().file_name();
            let name = name.to_string_lossy();
            name.ends_with(".incoming") || name.ends_with(".tar.gz") || name.ends_with(".transaction.json")
        }));
    }

    #[test]
    fn verified_pack_waits_for_a_reader_and_installs_with_one_download() {
        wait_at_publication(false);
    }

    #[test]
    fn superseding_a_pack_wait_cancels_and_cleans_staging() {
        wait_at_publication(true);
    }

    #[test]
    fn pack_recovery_settles_absent_destinations_with_or_without_a_backup() {
        for committed in [false, true] {
            for has_previous in [false, true] {
                let f = Fixture::new();
                let (archive, mut journal) = f.archive_transaction();
                journal.committed = committed;
                let incoming = sibling(&f.0.pack, &journal.id, "incoming");
                let previous = sibling(&f.0.pack, &journal.id, "previous");
                write_pack(&incoming, Flavor::AppleSilicon.pack_format(), "staged", true);
                if has_previous {
                    write_pack(&previous, Flavor::AppleSilicon.pack_format(), "previous", true);
                }
                let path = journal_path(&f.0, &archive);
                publish_journal(&path, &journal).unwrap();
                assert_eq!(recover_entry(&f.0, &archive).unwrap(), has_previous);
                assert!(!path.exists() && !incoming.exists() && !previous.exists());
                if has_previous {
                    assert_eq!(read_pack_manifest(&f.0.pack).unwrap()["fixture"], "previous");
                }
            }
        }
    }

    #[test]
    fn protected_and_unsettled_packs_present_the_folder_remedy() {
        let f = Fixture::new();
        let (entry, journal) = f.archive_transaction();
        fs::create_dir(&f.0.pack).unwrap();
        let protected = existing_pack(&f.0).unwrap_err();
        let previous = sibling(&f.0.pack, &journal.id, "previous");
        fs::create_dir(previous).unwrap();
        publish_journal(&journal_path(&f.0, &entry), &journal).unwrap();
        let unsettled = recover_entry(&f.0, &entry).unwrap_err();
        for error in [protected, unsettled] {
            assert_eq!(error.downcast_ref::<crate::i18n::UserError>().unwrap().diagnostic_key(),
                "models.splitter.moveFolder");
            let copy = crate::i18n::presented(&error).unwrap();
            assert!(copy.contains(f.0.pack.to_str().unwrap()) && !copy.contains("{folder}"));
            assert!(copy.contains(&crate::i18n::t("settings.wizard.tryAgainButton")) && !copy.contains("{button}"));
        }
    }

    #[test]
    fn unremovable_orphan_does_not_stop_the_sweep() {
        let f = Fixture::new();
        let refused = sibling(&f.0.pack, "7-8-9", "incoming");
        let removable = sibling(&f.0.pack, "7-8-10", "incoming");
        fs::create_dir(&refused).unwrap();
        fs::create_dir(&removable).unwrap();
        sweep_pack_staging_with(&f.0, |path| {
            if path == refused {
                return Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied).into());
            }
            remove(path)
        });
        assert!(refused.exists() && !removable.exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn fresh_pack_install_and_collision_on_mounted_exfat() -> Result<()> {
        let Some(mount) = std::env::var_os("SINGZ_R5_EXFAT_DIR") else { return Ok(()) };
        let mount = PathBuf::from(mount);
        let f = Fixture::new_in(&mount);
        let server = ArchiveServer::new();
        let entry = server.entry(&f);
        let probe = f.0.pack.with_extension("probe-source");
        let probe_dest = f.0.pack.with_extension("probe-destination");
        fs::create_dir(&probe)?;
        let raw = crate::project_rename::exclusive_move(&probe, &probe_dest);
        let raw_error = raw.as_ref().err().and_then(std::io::Error::raw_os_error);
        if let Err(error) = &raw {
            ensure!(exclusive_rename_unsupported(error), "Unexpected exFAT exclusive rename error: {error}");
        }
        install(&f.0, &entry, &AtomicU64::new(1), 1, |_| {})?;
        assert!(present(&f.0, &entry));
        assert_eq!(server.request_count(), 1);
        let from = f.0.pack.with_extension("collision-source");
        let collision = f.0.pack.with_extension("collision-destination");
        fs::create_dir(&from)?;
        fs::create_dir(&collision)?;
        assert_eq!(move_pack(&from, &collision).unwrap_err().kind(), std::io::ErrorKind::AlreadyExists);
        assert!(from.is_dir() && collision.is_dir());
        fs::write(mount.join("round5-result.json"), serde_json::to_vec_pretty(&serde_json::json!({
            "filesystem": "exFAT", "exclusiveRenameSucceeded": raw.is_ok(), "rawError": raw_error,
            "freshInstall": true, "oneDownload": true, "emptyDestinationCollisionPreserved": true
        }))?)?;
        Ok(())
    }

    #[test]
    fn pack_identity_allows_old_or_damaged_runtime_to_be_replaced() {
        let required = Flavor::AppleSilicon.pack_format();
        for version in [required - 1, required] {
            let f = Fixture::new();
            let (archive, mut journal) = f.archive_transaction();
            let before = &f.0.pack;
            write_pack(before, version, "old", false);
            assert!(!pack_complete(&f.0, before));
            let incoming = sibling(before, &journal.id, "incoming");
            write_pack(&incoming, required, "replacement", true);
            assert!(pack_complete(&f.0, &incoming));
            let expected = fs::read(incoming.join("python/pack.json")).unwrap();
            commit_install(&f.0, &archive, &mut journal).unwrap();
            assert!(recover_entry(&f.0, &archive).unwrap());
            assert_eq!(fs::read(before.join("python/pack.json")).unwrap(), expected);
            assert!(!sibling(before, &journal.id, "previous").exists());
        }
    }

    #[test]
    fn unreadable_manifest_and_symlink_are_not_pack_identity() {
        let f = Fixture::new();
        write_pack(&f.0.pack, Flavor::AppleSilicon.pack_format(), "old", true);
        let manifest = f.0.pack.join("python/pack.json");
        fs::write(&manifest, b"{ corrupt manifest").unwrap();
        assert!(existing_pack(&f.0).is_err());
        assert_eq!(fs::read(&manifest).unwrap(), b"{ corrupt manifest");
        #[cfg(unix)]
        {
            let real = f.0.pack.with_extension("real");
            write_pack(&real, Flavor::AppleSilicon.pack_format(), "real", true);
            fs::remove_dir_all(&f.0.pack).unwrap();
            std::os::unix::fs::symlink(&real, &f.0.pack).unwrap();
            assert!(existing_pack(&f.0).is_err());
            assert!(pack_complete(&f.0, &real));
        }
    }

    #[test]
    fn pack_recovery_accepts_the_verified_destination_at_each_completed_state() {
        for (old, committed, incoming_present) in [
            (true, false, true), // Electron completed an install between the native renames.
            (true, false, false), // Both native renames happened before the commit record.
            (true, true, false), // Committed replacement awaiting cleanup.
            (false, false, false), // Fresh install before the commit record.
            (false, true, false), // Fresh install after the commit record.
        ] {
            let f = Fixture::new();
            let (archive, mut journal) = f.archive_transaction();
            journal.changes[0].old = old;
            journal.committed = committed;
            let previous = sibling(&f.0.pack, &journal.id, "previous");
            let incoming = sibling(&f.0.pack, &journal.id, "incoming");
            if old {
                write_pack(&previous, 9, "old", false);
            }
            if incoming_present {
                write_pack(&incoming, Flavor::AppleSilicon.pack_format(), "staged", true);
            }
            write_pack(&f.0.pack, Flavor::AppleSilicon.pack_format(), "installed", true);
            let path = journal_path(&f.0, &archive);
            publish_journal(&path, &journal).unwrap();
            assert!(recover_entry(&f.0, &archive).unwrap(), "old={old} committed={committed} incoming={incoming_present}");
            assert_eq!(read_pack_manifest(&f.0.pack).unwrap()["fixture"], "installed");
            assert!(!previous.exists() && !incoming.exists() && !path.exists());
        }
    }

    #[test]
    fn pack_recovery_preserves_backups_beside_an_incomplete_destination() {
        for committed in [false, true] {
            let f = Fixture::new();
            let (archive, mut journal) = f.archive_transaction();
            journal.committed = committed;
            let previous = sibling(&f.0.pack, &journal.id, "previous");
            let incoming = sibling(&f.0.pack, &journal.id, "incoming");
            write_pack(&previous, 9, "previous", true);
            write_pack(&incoming, Flavor::AppleSilicon.pack_format(), "staged", true);
            write_pack(&f.0.pack, Flavor::AppleSilicon.pack_format(), "incomplete", false);
            let path = journal_path(&f.0, &archive);
            publish_journal(&path, &journal).unwrap();
            assert!(recover_entry(&f.0, &archive).is_err());
            assert_eq!(read_pack_manifest(&f.0.pack).unwrap()["fixture"], "incomplete");
            assert!(previous.exists() && incoming.exists() && path.exists());
        }
    }

    #[test]
    fn pack_recovery_handles_a_journal_before_the_first_rename() {
        for old in [false, true] {
            let f = Fixture::new();
            let (archive, mut journal) = f.archive_transaction();
            journal.changes[0].old = old;
            if old {
                write_pack(&f.0.pack, 9, "old", false);
            }
            let incoming = sibling(&f.0.pack, &journal.id, "incoming");
            write_pack(&incoming, Flavor::AppleSilicon.pack_format(), "staged", true);
            let path = journal_path(&f.0, &archive);
            publish_journal(&path, &journal).unwrap();
            assert!(!recover_entry(&f.0, &archive).unwrap());
            assert_eq!(f.0.pack.exists(), old);
            assert!(!incoming.exists() && !path.exists());
            if old {
                assert_eq!(read_pack_manifest(&f.0.pack).unwrap()["fixture"], "old");
            }
        }
    }

    #[test]
    fn pack_sweep_removes_only_unjournaled_archives_and_staging_directories() {
        let f = Fixture::new();
        let (archive, journal) = f.archive_transaction();
        let dest = &f.0.pack;
        let orphan_archive = sibling(dest, "7-8-9", "tar.gz");
        let orphan_incoming = sibling(dest, "7-8-9", "incoming");
        let foreign = sibling(dest, "7-8-extra-9", "tar.gz");
        let wrong_type = sibling(dest, "9-8-7", "incoming");
        let previous = sibling(dest, "7-8-9", "previous");
        for path in [&orphan_archive, &foreign, &wrong_type] {
            fs::write(path, b"fixture").unwrap();
        }
        for path in [&orphan_incoming, &previous] {
            fs::create_dir(path).unwrap();
        }
        #[cfg(unix)]
        let link = {
            let link = sibling(dest, "8-7-6", "incoming");
            std::os::unix::fs::symlink(&previous, &link).unwrap();
            link
        };
        let journaled = sibling(dest, &journal.id, "incoming");
        let backup = sibling(dest, &journal.id, "previous");
        fs::create_dir(&journaled).unwrap();
        fs::create_dir(&backup).unwrap();
        fs::create_dir(dest).unwrap();
        let path = journal_path(&f.0, &archive);
        publish_journal(&path, &journal).unwrap();
        assert!(recover_entry(&f.0, &archive).is_err());
        assert!(journaled.exists() && orphan_archive.exists() && orphan_incoming.exists());

        fs::remove_dir(dest).unwrap();
        recover_entry(&f.0, &archive).unwrap();
        assert!(!orphan_archive.exists() && !orphan_incoming.exists());
        assert!(foreign.exists() && wrong_type.exists() && previous.exists());
        #[cfg(unix)]
        assert!(fs::symlink_metadata(link).unwrap().file_type().is_symlink());
    }

    #[test]
    fn pack_install_falls_back_only_when_exclusive_rename_is_unsupported() {
        use std::io::{Error, ErrorKind};
        let f = Fixture::new();
        let dest = &f.0.pack;
        let incoming = sibling(dest, "2-3-4", "incoming");
        fs::create_dir(&incoming).unwrap();
        fs::create_dir(dest).unwrap();
        #[cfg(target_os = "macos")]
        let raw_unsupported = [libc::ENOTSUP];
        #[cfg(target_os = "linux")]
        let raw_unsupported = [libc::EINVAL, libc::ENOSYS, libc::EOPNOTSUPP];
        #[cfg(windows)]
        let raw_unsupported = [1, 50];
        for raw in raw_unsupported {
            assert!(exclusive_rename_unsupported(&Error::from_raw_os_error(raw)));
        }
        let unsupported = |_: &Path, _: &Path| Err(Error::from_raw_os_error(raw_unsupported[0]));
        assert_eq!(move_pack_with(&incoming, dest, unsupported).unwrap_err().kind(), ErrorKind::AlreadyExists);
        fs::remove_dir(dest).unwrap();
        let denied = |_: &Path, _: &Path| Err(Error::from(ErrorKind::PermissionDenied));
        assert_eq!(move_pack_with(&incoming, dest, denied).unwrap_err().kind(), ErrorKind::PermissionDenied);
        assert!(incoming.exists() && !dest.exists());
        move_pack_with(&incoming, dest, unsupported).unwrap();
        assert!(!incoming.exists() && dest.is_dir());
    }

    #[test]
    fn running_pack_jobs_exclude_the_installer_and_new_jobs_wait_for_install() {
        let f = Fixture::new();
        let (mut archive, _) = f.archive_transaction();
        archive.parts[0].url = "http://127.0.0.1:0/unused-while-pack-in-use".into();
        let first = use_pack(&f.0).unwrap();
        let second = use_pack(&f.0).unwrap();
        drop(first);
        let stopped = install(&f.0, &archive, &AtomicU64::new(1), 1, |_| {}).unwrap_err();
        assert_eq!(stopped.downcast_ref::<crate::i18n::UserError>().unwrap().diagnostic_key(),
            "models.splitter.inUse");
        assert!(!journal_path(&f.0, &archive).exists());
        drop(second);

        let install = replace_pack_lease(&f.0).unwrap();
        let stopped = use_pack(&f.0).err().unwrap();
        assert_eq!(stopped.downcast_ref::<crate::i18n::UserError>().unwrap().diagnostic_key(),
            "models.splitter.inUse");
        drop(install);
        use_pack(&f.0).unwrap();
    }
    #[test]
    fn interrupted_multipart_publication_restores_the_entire_working_set() {
        let f = Fixture::new();
        let journal = f.journal("1-2-3");
        for part in &f.1.parts {
            let dest = f.0.models.join(&part.file);
            fs::write(&dest, b"GGUFold").unwrap();
            fs::write(sibling(&dest, &journal.id, "incoming"), b"GGUFnew").unwrap();
        }
        publish_journal(&journal_path(&f.0, &f.1), &journal).unwrap();
        let first = f.0.models.join(&f.1.parts[0].file);
        fs::rename(&first, sibling(&first, &journal.id, "previous")).unwrap();
        fs::rename(sibling(&first, &journal.id, "incoming"), &first).unwrap();
        recover_entry(&f.0, &f.1).unwrap();
        for part in &f.1.parts {
            assert_eq!(fs::read(f.0.models.join(&part.file)).unwrap(), b"GGUFold");
        }
        assert!(!journal_path(&f.0, &f.1).exists());
    }
    #[test]
    fn committed_recovery_keeps_new_models_and_cleans_only_its_own_backups() {
        let f = Fixture::new();
        let mut journal = f.journal("3-2-1");
        journal.committed = true;
        for part in &f.1.parts {
            let dest = f.0.models.join(&part.file);
            fs::write(&dest, b"GGUFnew").unwrap();
            fs::write(sibling(&dest, &journal.id, "previous"), b"GGUFold").unwrap();
        }
        let other = f.0.models.join("other-app.incoming");
        fs::write(&other, b"owned by another job").unwrap();
        publish_journal(&journal_path(&f.0, &f.1), &journal).unwrap();
        recover_entry(&f.0, &f.1).unwrap();
        assert!(other.exists());
        for part in &f.1.parts {
            let dest = f.0.models.join(&part.file);
            assert_eq!(fs::read(&dest).unwrap(), b"GGUFnew");
            assert!(!sibling(&dest, &journal.id, "previous").exists());
        }
    }
    #[test]
    fn untrusted_journal_paths_are_preserved_and_never_replayed() {
        let f = Fixture::new();
        let mut journal = f.journal("1-2");
        journal.changes[0].file = "../outside".into();
        publish_journal(&journal_path(&f.0, &f.1), &journal).unwrap();
        assert!(recover_entry(&f.0, &f.1).is_err());
        assert!(journal_path(&f.0, &f.1).exists());
    }
    #[test]
    fn multipart_presence_requires_all_headers_and_missing_size_is_not_full_size() {
        let f = Fixture::new();
        for part in &f.1.parts[..2] {
            fs::write(f.0.models.join(&part.file), b"GGUFdata").unwrap();
        }
        assert!(!present(&f.0, &f.1));
        assert_eq!(missing_mb(&f.0, &f.1), 1);
        fs::write(f.0.models.join(&f.1.parts[2].file), b"HTMLerror").unwrap();
        assert!(!present(&f.0, &f.1));
        fs::write(f.0.models.join(&f.1.parts[2].file), b"GGUFcomplete").unwrap();
        assert!(present(&f.0, &f.1));
        assert_eq!(missing_mb(&f.0, &f.1), 3);
    }
    #[test]
    fn linux_pack_manifest_must_match_electron_target() {
        let f = Fixture::new();
        let mut config = f.0.clone();
        config.flavor = Flavor::Linux;
        fs::create_dir_all(config.pack.join("python")).unwrap();
        fs::write(config.pack.join("python/pack.json"), br#"{"formatVersion":10,"target":"linux-wrong"}"#).unwrap();
        assert!(!pack_format_compatible(&config, &config.pack));
        let arch = if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" };
        fs::write(config.pack.join("python/pack.json"), format!(r#"{{"formatVersion":10,"target":"linux-{arch}"}}"#)).unwrap();
        assert!(pack_format_compatible(&config, &config.pack));
    }
    #[test]
    fn foreign_incomplete_pack_is_never_used_or_removed() {
        let f = Fixture::new();
        let foreign = f.0.pack.join("python/partial");
        fs::create_dir_all(&foreign).unwrap();
        fs::write(foreign.join("marker"), b"foreign partial install").unwrap();
        let staging = sibling(&f.0.pack, "2-3-4", "incoming");
        fs::create_dir_all(&staging).unwrap();
        let (archive, mut journal) = f.archive_transaction();
        assert!(commit_install(&f.0, &archive, &mut journal).is_err());
        assert_eq!(fs::read(foreign.join("marker")).unwrap(), b"foreign partial install");
        assert!(staging.exists());
    }
    #[test]
    fn interrupted_pack_swap_recovers_without_overwriting_a_competing_directory() {
        let f = Fixture::new();
        let (archive, journal) = f.archive_transaction();
        let previous = sibling(&f.0.pack, &journal.id, "previous");
        let incoming = sibling(&f.0.pack, &journal.id, "incoming");
        fs::create_dir(&previous).unwrap();
        fs::write(previous.join("marker"), b"working pack").unwrap();
        fs::create_dir(&incoming).unwrap();
        fs::write(incoming.join("marker"), b"verified replacement").unwrap();
        fs::create_dir(&f.0.pack).unwrap();
        fs::write(f.0.pack.join("marker"), b"competing directory").unwrap();
        let path = journal_path(&f.0, &archive);
        publish_journal(&path, &journal).unwrap();

        assert!(recover(&f.0, &archive).is_err());
        assert_eq!(fs::read(f.0.pack.join("marker")).unwrap(), b"competing directory");
        assert!(previous.exists() && incoming.exists() && path.exists());

        fs::remove_dir_all(&f.0.pack).unwrap();
        recover(&f.0, &archive).unwrap();
        assert_eq!(fs::read(f.0.pack.join("marker")).unwrap(), b"working pack");
        assert!(!previous.exists() && !incoming.exists() && !path.exists());
    }
    #[test]
    fn cache_lock_is_live_os_ownership_and_is_released_on_drop() {
        let f = Fixture::new();
        let lock = cache_lock(&f.0, &f.1).unwrap();
        assert!(cache_lock(&f.0, &f.1).is_err());
        drop(lock);
        assert!(cache_lock(&f.0, &f.1).is_ok());
    }
    #[test]
    fn native_install_lock_child() {
        let Some(root) = std::env::var_os("SINGZ_TEST_NATIVE_MODEL_LOCK_ROOT") else { return; };
        let root = PathBuf::from(root);
        let config = Config {
            models: root.join("models"),
            pack: root.join("pack"),
            flavor: Flavor::AppleSilicon,
            entries: vec![],
            fixture: true,
        };
        let entry = Entry {
            id: "shared-pack".into(),
            label: "Shared pack".into(),
            description: "Fixture".into(),
            optional: false,
            parts: vec![],
            archive: true,
        };
        let _lock = cache_lock(&config, &entry).unwrap();
        fs::write(root.join("lock-ready"), b"held").unwrap();
        thread::sleep(Duration::from_secs(1));
    }
    #[test]
    fn concurrent_installers_serialize_on_the_shared_native_lock() {
        use std::process::{Command, Stdio};
        let f = Fixture::new();
        let root = f.0.models.parent().unwrap();
        let config = Config {
            models: root.join("models"),
            pack: root.join("pack"),
            flavor: Flavor::AppleSilicon,
            entries: vec![],
            fixture: true,
        };
        let entry = Entry {
            id: "shared-pack".into(),
            label: "Shared pack".into(),
            description: "Fixture".into(),
            optional: false,
            parts: vec![],
            archive: true,
        };
        let ready = root.join("lock-ready");
        let _ = fs::remove_file(&ready);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "model_install::tests::native_install_lock_child"])
            .env("SINGZ_TEST_NATIVE_MODEL_LOCK_ROOT", root)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready.exists() {
            assert!(child.try_wait().unwrap().is_none(), "lock owner child exited before holding the lock");
            assert!(Instant::now() < deadline, "lock owner child did not acquire the shared pack lock");
            thread::sleep(Duration::from_millis(5));
        }
        assert!(cache_lock(&config, &entry).is_err(), "second installer entered while the child owned the pack lock");
        child.wait().unwrap();
        cache_lock(&config, &entry).expect("installer lock did not recover after owner exit");
    }
    #[test]
    fn native_child_cancellation_is_bounded_and_drains_readers() {
        let serial = Arc::new(AtomicU64::new(1));
        let cancellation = serial.clone();
        let worker = thread::spawn(move || {
            thread::sleep(Duration::from_millis(120));
            cancellation.store(2, Ordering::Release);
        });
        let start = Instant::now();
        let mut sleep = Command::new(if cfg!(windows) { "ping" } else { "sleep" });
        if cfg!(windows) {
            sleep.args(["-n", "20", "127.0.0.1"]);
        } else {
            sleep.arg("20");
        }
        assert!(command(sleep, &serial, 1, Duration::from_secs(5), || Ok(())).is_err());
        assert!(start.elapsed() < Duration::from_secs(2));
        worker.join().unwrap();
    }
    #[cfg(unix)]
    struct DescendantGuard(std::path::PathBuf);
    #[cfg(unix)]
    impl Drop for DescendantGuard {
        fn drop(&mut self) {
            if let Ok(text) = fs::read_to_string(&self.0) {
                if let Some(group) = text
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse::<i32>().ok())
                {
                    // Never signal a stale/reused group after command() has
                    // reaped its leader; normal cleanup has already retired it.
                    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
                    if unsafe {
                        libc::waitid(
                            libc::P_PID,
                            group as libc::id_t,
                            &mut info,
                            libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                        )
                    } == 0
                    {
                        unsafe {
                            libc::kill(-group, libc::SIGKILL);
                        }
                    }
                }
            }
        }
    }
    #[cfg(unix)]
    fn inherited_pipes_command(marker: &Path) -> Command {
        let mut cmd = Command::new("/bin/sh");
        // Both output descriptors intentionally remain open in the background
        // child after the shell exits successfully.
        cmd.args([
            "-c",
            "/bin/sleep 30 & printf '%s %s\n' \"$$\" \"$!\" > \"$1\"; exit 0",
            "diagnostic-descendant",
        ])
        .arg(marker);
        cmd
    }
    #[cfg(unix)]
    fn assert_descendant_stopped(marker: &Path) {
        let text = fs::read_to_string(marker).unwrap();
        let pid = text.split_whitespace().nth(1).unwrap();
        let start = Instant::now();
        loop {
            let output = Command::new("/bin/ps")
                .args(["-p", pid, "-o", "stat="])
                .output()
                .unwrap();
            let state = String::from_utf8_lossy(&output.stdout);
            // Some container init implementations delay reaping orphan zombies;
            // a zombie has no running code or open pipe descriptors.
            if !output.status.success() || state.trim().is_empty() || state.trim().starts_with('Z')
            {
                break;
            }
            assert!(
                start.elapsed() < Duration::from_secs(2),
                "owned descendant still runs: {pid} {state}"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
    #[cfg(unix)]
    #[test]
    fn direct_child_exit_does_not_disable_timeout_for_inherited_pipes() {
        let fixture = Fixture::new();
        let marker = fixture.0.models.join("timeout-child.pid");
        let _cleanup = DescendantGuard(marker.clone());
        let serial = AtomicU64::new(1);
        let start = Instant::now();
        let error = command(
            inherited_pipes_command(&marker),
            &serial,
            1,
            Duration::from_millis(180),
            || Ok(()),
        )
        .unwrap_err();
        assert!(error.to_string().contains("timed out"), "{error:#}");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_descendant_stopped(&marker);
    }
    #[cfg(unix)]
    #[test]
    fn cancellation_after_direct_exit_stops_inherited_readers_and_owned_descendants() {
        let fixture = Fixture::new();
        let marker = fixture.0.models.join("cancel-child.pid");
        let _cleanup = DescendantGuard(marker.clone());
        let serial = Arc::new(AtomicU64::new(1));
        let cancellation = serial.clone();
        let path = marker.clone();
        let cancel = thread::spawn(move || {
            let start = Instant::now();
            while !path.exists() && start.elapsed() < Duration::from_secs(2) {
                thread::sleep(Duration::from_millis(5));
            }
            thread::sleep(Duration::from_millis(80));
            cancellation.store(2, Ordering::Release);
        });
        let start = Instant::now();
        let error = command(
            inherited_pipes_command(&marker),
            &serial,
            1,
            Duration::from_secs(5),
            || Ok(()),
        )
        .unwrap_err();
        cancel.join().unwrap();
        assert!(error.to_string().contains("cancelled"), "{error:#}");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert_descendant_stopped(&marker);
    }
    #[cfg(unix)]
    #[test]
    fn successful_exit_waits_for_complete_delayed_stdout_and_stderr() {
        let serial = AtomicU64::new(1);
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c","printf 'head-'; (/bin/sleep 0.08; printf 'tail'; printf 'delayed stderr' >&2) & exit 0"]);
        let mut observed = Vec::new();
        let output = command_observe(
            cmd,
            &serial,
            1,
            Duration::from_secs(2),
            || Ok(()),
            |_, err| {
                observed = err.to_vec();
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(output, b"head-tail");
        assert_eq!(observed, b"delayed stderr");
    }
    #[cfg(unix)]
    #[test]
    fn exited_tool_retains_final_json_and_stderr_tail_without_waiting_for_escaped_pipes() {
        let fixture = Fixture::new();
        let escaped_pid = fixture.0.models.join("escaped-output.pid");
        let progress_observed = fixture.0.models.join("progress-observed");
        struct EscapedOwner(PathBuf);
        impl Drop for EscapedOwner {
            fn drop(&mut self) {
                if let Some(pid) = fs::read_to_string(&self.0)
                    .ok()
                    .and_then(|value| value.parse::<libc::pid_t>().ok())
                    .filter(|pid| *pid > 1)
                {
                    // This fixture deliberately escaped the invocation's group
                    // and sleeps30s; it remains this test's live child to stop.
                    unsafe {
                        libc::kill(pid, libc::SIGKILL);
                    }
                }
            }
        }
        let escaped_owner = EscapedOwner(escaped_pid.clone());
        let mut cmd = Command::new("python3");
        cmd.args([
            "-c",
            r#"
import json, os, sys, time
sys.stderr.write('p 0.25\n')
sys.stderr.flush()
while not os.path.exists(sys.argv[2]):
    time.sleep(0.005)
sys.stdout.write(json.dumps({'complete': True, 'payload': 'z' * 65536}))
sys.stdout.flush()
sys.stderr.write('d' * 80000 + '\nfinal diagnostic tail\n')
sys.stderr.flush()
child = os.fork()
if child == 0:
    os.setsid()
    with open(sys.argv[1], 'w') as marker:
        marker.write(str(os.getpid()))
    time.sleep(30)
    os._exit(0)
os._exit(0)
"#,
        ])
        .arg(&escaped_pid)
        .arg(&progress_observed);
        let serial = AtomicU64::new(1);
        let mut progress_seen = false;
        let mut final_stderr = Vec::new();
        let started = Instant::now();
        let bytes = command_observe(
            cmd,
            &serial,
            1,
            Duration::from_secs(2),
            || Ok(()),
            |_, err| {
                if err.windows(b"p 0.25".len()).any(|value| value == b"p 0.25") {
                    progress_seen = true;
                    fs::write(&progress_observed, b"actual progress observed")?;
                }
                final_stderr = err.to_vec();
                Ok(())
            },
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(2));
        let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(result["complete"], true);
        assert_eq!(result["payload"].as_str().unwrap().len(), 65536);
        assert!(progress_seen);
        let tail = b"\nfinal diagnostic tail\n";
        let mut expected = vec![b'd'; 64 * 1024 - tail.len()];
        expected.extend_from_slice(tail);
        assert_eq!(final_stderr, expected);
        let pid = fs::read_to_string(&escaped_pid)
            .unwrap()
            .parse::<libc::pid_t>()
            .unwrap();
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            0,
            "fixture did not retain escaped output ownership"
        );
        // The actual parent exit and drained output are complete, not its
        // escaped descendant; teardown retains explicit responsibility for it.
        drop(escaped_owner);
    }
    #[cfg(unix)]
    #[test]
    fn command_timeout_still_retires_a_direct_tool_that_is_alive() {
        let serial = AtomicU64::new(1);
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("20");
        let mut polls = 0;
        let started = Instant::now();
        let error = command(cmd, &serial, 1, Duration::from_millis(150), || {
            polls += 1;
            Ok(())
        })
        .unwrap_err();
        assert!(error.to_string().contains("timed out"));
        assert!(polls > 0);
        assert!(started.elapsed() < Duration::from_secs(2));
    }
    #[cfg(unix)]
    #[test]
    fn command_stdout_limit_refuses_overflow_without_waiting_for_writer_exit() {
        let serial = AtomicU64::new(1);
        let mut cmd = Command::new("python3");
        cmd.args(["-c", "import sys,time;sys.stdout.buffer.write(b'x'*(16*1024*1024+1));sys.stdout.flush();time.sleep(20)"]);
        let started = Instant::now();
        let error = command(cmd, &serial, 1, Duration::from_secs(5), || Ok(())).unwrap_err();
        assert!(error.to_string().contains("exceeded its bound"), "{error:#}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
    #[cfg(unix)]
    #[test]
    fn command_exit_peek_reserves_leader_pid_until_the_last_group_signal() {
        use std::os::unix::process::CommandExt;
        let child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut process = Process {
            child,
            retired: false,
            pid_reserved: true,
            group_gone: false,
            last_waitid: None,
        };
        let pid = process.child.id();
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if let Some(status) = process.exit_status().unwrap() {
                assert!(status.success());
                break;
            }
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(5));
        }
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        assert_eq!(
            unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            },
            0
        );
        assert_eq!(unsafe { info.si_pid() }, pid as libc::pid_t);
        assert!(process.pid_reserved);
        drop(process);
        assert_eq!(
            unsafe {
                libc::waitid(
                    libc::P_PID,
                    pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            },
            -1
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
}
