use crate::{ChildRegistration, Error, Operation, Register, Result, Unregistered};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    path::Path,
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread,
    time::{Duration, Instant},
};

const VERSION: u64 = 1;
const REQUEST_LIMIT: usize = 64 * 1024;
const INSPECT_LIMIT: usize = 24 * 1024 * 1024;
const REPLY_LIMIT: usize = 1024 * 1024;
const REAP_GRACE: Duration = Duration::from_millis(250);

#[derive(Serialize)]
struct Request<'a> {
    v: u64,
    id: u64,
    #[serde(flatten)]
    operation: Operation<'a>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Reply {
    Success(SuccessReply),
    Failure(FailureReply),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SuccessReply {
    v: u64,
    id: u64,
    ok: bool,
    data: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FailureReply {
    v: u64,
    id: u64,
    ok: bool,
    error: RemoteError,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RemoteError {
    code: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Hello {
    protocol: u64,
    source_stamp: String,
    commands: Vec<String>,
}

struct Exchange {
    request: Vec<u8>,
    reply: Sender<Result<Vec<u8>>>,
}

pub(super) struct Session {
    child: ChildOwner,
    exchanges: Sender<Exchange>,
    next_id: u64,
}

impl Session {
    pub(super) fn launch(
        mut command: Command,
        register: &mut Register,
        timeout: Duration,
    ) -> Result<Self> {
        command.env_clear();
        let (child, stdin, stdout) = ChildOwner::launch(command, register)?;
        let (exchanges, jobs) = mpsc::channel::<Exchange>();
        if let Err(error) = thread::Builder::new()
            .name("torrent-helper-pipes".into())
            .spawn(move || {
                let mut input = stdin;
                let mut output = BufReader::new(stdout);
                for job in jobs {
                    let result = exchange_frame(&mut input, &mut output, &job.request);
                    let failed = result.is_err();
                    if job.reply.send(result).is_err() || failed {
                        break;
                    }
                }
            })
        {
            child.terminate();
            return Err(Error::Transport(error));
        }
        let mut session = Self {
            child,
            exchanges,
            next_id: 1,
        };
        match session.exchange::<Hello>(Operation::Hello, timeout) {
            Ok(hello)
                if hello.supports(&[
                    "hello", "queue", "status", "inspect", "start", "pause", "resume", "cancel",
                    "remove", "consume", "shutdown",
                ]) =>
            {
                Ok(session)
            }
            result => {
                session.terminate();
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

    pub(super) fn exchange<T: DeserializeOwned>(
        &mut self,
        operation: Operation<'_>,
        timeout: Duration,
    ) -> Result<T> {
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or(Error::Protocol)?;
        let mut request = serde_json::to_vec(&Request {
            v: VERSION,
            id,
            operation,
        })
        .map_err(|_| Error::Protocol)?;
        let limit = if matches!(operation, Operation::Inspect { .. }) {
            INSPECT_LIMIT
        } else {
            REQUEST_LIMIT
        };
        if request.len() > limit {
            return Err(Error::InvalidMetadata);
        }
        request.push(b'\n');
        let (reply, result) = mpsc::channel();
        self.exchanges
            .send(Exchange { request, reply })
            .map_err(|_| disconnected())?;
        let frame = result.recv_timeout(timeout).map_err(|error| match error {
            RecvTimeoutError::Timeout => Error::Timeout,
            RecvTimeoutError::Disconnected => disconnected(),
        })??;
        decode_reply(&frame, id)
    }

    pub(super) fn shutdown(mut self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let _ = self.exchange::<Value>(Operation::Shutdown, timeout);
        drop(self.exchanges);
        self.child.finish(deadline);
    }

    pub(super) fn terminate(self) {
        drop(self.exchanges);
        self.child.terminate();
    }
}

impl Hello {
    pub(super) fn supports(&self, required: &[&str]) -> bool {
        self.protocol == VERSION
            && self.source_stamp.len() == 64
            && self
                .source_stamp
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            && required
                .iter()
                .all(|required| self.commands.iter().any(|entry| entry == required))
    }
}

pub(super) fn disconnected() -> Error {
    Error::Transport(std::io::ErrorKind::BrokenPipe.into())
}

fn exchange_frame(
    stdin: &mut ChildStdin,
    stdout: &mut BufReader<ChildStdout>,
    request: &[u8],
) -> Result<Vec<u8>> {
    stdin.write_all(request).map_err(Error::Transport)?;
    stdin.flush().map_err(Error::Transport)?;
    read_frame(stdout, REPLY_LIMIT)
}

pub(super) fn read_frame(stdout: &mut impl BufRead, limit: usize) -> Result<Vec<u8>> {
    let mut line = Vec::new();
    stdout
        .take((limit + 1) as u64)
        .read_until(b'\n', &mut line)
        .map_err(Error::Transport)?;
    if line.is_empty() {
        return Err(disconnected());
    }
    if line.pop() != Some(b'\n') {
        return Err(Error::Protocol);
    }
    Ok(line)
}

pub(super) fn decode_reply<T: DeserializeOwned>(line: &[u8], id: u64) -> Result<T> {
    let reply: Reply = serde_json::from_slice(line).map_err(|_| Error::Protocol)?;
    match reply {
        Reply::Success(reply) if reply.v != VERSION => Err(Error::Unavailable),
        Reply::Failure(reply) if reply.v != VERSION => Err(Error::Unavailable),
        Reply::Success(reply) if reply.id == id && reply.ok => {
            serde_json::from_value(reply.data).map_err(|_| Error::Protocol)
        }
        Reply::Failure(reply) if reply.id == id && !reply.ok => Err(Error::Helper {
            code: reply.error.code,
            message: reply.error.message,
        }),
        _ => Err(Error::Protocol),
    }
}

pub(super) struct ChildOwner {
    child: Child,
    registration: Box<dyn ChildRegistration>,
}

impl ChildOwner {
    pub(super) fn launch(
        mut command: Command,
        register: &mut Register,
    ) -> Result<(Self, ChildStdin, ChildStdout)> {
        if !Path::new(command.get_program()).is_absolute() {
            return Err(Error::Unavailable);
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
            if let Some(system_root) = std::env::var_os("SystemRoot") {
                command.env("SystemRoot", system_root);
            }
        }
        let mut child = command.spawn().map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                Error::Unavailable
            } else {
                Error::Transport(error)
            }
        })?;
        let registration = match register(&child) {
            Ok(registration) => registration,
            Err(error) => {
                Self {
                    child,
                    registration: Box::new(Unregistered),
                }
                .terminate();
                return Err(Error::Transport(error));
            }
        };
        let stdin = child.stdin.take().expect("piped helper input");
        let stdout = child.stdout.take().expect("piped helper output");
        Ok((
            Self {
                child,
                registration,
            },
            stdin,
            stdout,
        ))
    }
    fn wait_until(&mut self, deadline: Instant) -> bool {
        loop {
            match self.registration.try_wait(&mut self.child) {
                Ok(Some(_)) => return true,
                Ok(None) => {}
                Err(_) => return false,
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
    }

    pub(super) fn finish(mut self, deadline: Instant) {
        if !self.wait_until(deadline) {
            self.terminate();
        }
    }

    pub(super) fn terminate(mut self) {
        let _ = self.child.kill();
        if !self.wait_until(Instant::now() + REAP_GRACE) {
            // A stuck kernel I/O operation can delay even a killed process.
            // Retain ownership and its registration until it can be reaped.
            let _ = thread::Builder::new()
                .name("torrent-helper-reap".into())
                .spawn(move || {
                    let _ = self.registration.wait(&mut self.child);
                });
        }
    }
}
