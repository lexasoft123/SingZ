//! Project-independent input leases on the playback actor's ordered pipe.
use super::*;
use crate::microphone::Intent;

pub(crate) enum Command {
    Begin(u64, Intent, Arc<AtomicU64>, Instant),
    Stats(u64),
    End(u64),
    Record(u64, u64, String, Arc<AtomicU64>),
    Finish(u64, u64, Instant),
    #[cfg(feature = "ui-tests")]
    Owned(u64, bool),
}

pub(crate) struct Reply {
    pub packet: Value,
    pub sent_at: Instant,
    pub pid: u32,
}

#[derive(Debug)]
pub(crate) struct OwnerGone;

impl std::fmt::Display for OwnerGone {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Native microphone disconnected")
    }
}

impl std::error::Error for OwnerGone {}

pub(crate) fn reply_pending(error: &anyhow::Error) -> bool {
    write_pending(error) || error.is::<NativeCommandTimeout>()
}

pub(crate) fn write_pending(error: &anyhow::Error) -> bool {
    error.is::<NativeReplyPending>()
}

pub(crate) struct Transport {
    sender: SyncSender<Request>,
    provider_gate: Arc<Mutex<()>>,
    provider_reserved: Arc<AtomicBool>,
    provider_pending: Arc<AtomicU64>,
}

impl Transport {
    pub(super) fn new(backend: &Backend) -> Self {
        Self {
            sender: backend.requests.transport.clone(),
            provider_gate: backend.provider_gate.clone(),
            provider_reserved: backend.provider_reserved.clone(),
            provider_pending: backend.provider_pending.clone(),
        }
    }

    // Called only by the microphone worker. Keep one outstanding request,
    // including cleanup, so capture never floods or loses a full actor queue.
    pub(crate) fn call(&self, command: Command) -> Result<Reply> {
        let permit = if matches!(command, Command::Begin(..)) {
            let _gate = self.provider_gate.lock().unwrap_or_else(|e| e.into_inner());
            provider_control::owner_admission(&self.provider_reserved)?;
            self.provider_pending.fetch_add(1, Ordering::AcqRel);
            Some(provider_control::PendingWork(
                self.provider_pending.clone(),
                self.sender.clone(),
            ))
        } else {
            None
        };
        let (send, receive) = mpsc::sync_channel(1);
        self.sender
            .send(Request::Microphone(command, send, permit))
            .map_err(|_| OwnerGone)?;
        receive.recv().map_err(|_| OwnerGone)?
    }
}

impl Connection {
    /// Input commands belong to the process, so a new song intent cannot cancel
    /// a receipt that may already have armed input or finalized a file.
    fn capture_exchange(
        &mut self,
        action: &'static str,
        line: &str,
        timeout: Duration,
    ) -> Result<Reply> {
        let sent_at = Instant::now();
        self.write_command(line)?;
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let packet = match self.replies.recv_timeout(remaining) {
                Ok(packet) => packet?.body,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(HelperEof.into()),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    self.awaiting_late_reply = Some(LateReply::capture(self.load_id, action));
                    return Err(NativeCommandTimeout.into());
                }
            };
            if packet["voiceCommand"] != action {
                // A cancelled project read may still deliver its reply.
                if remaining.is_zero() {
                    self.awaiting_late_reply = Some(LateReply::capture(self.load_id, action));
                    return Err(NativeCommandTimeout.into());
                }
                continue;
            }
            anyhow::ensure!(
                packet["protocol"] == 1
                    && packet["voice"] == 1
                    && packet["loadId"].as_u64() == Some(self.load_id)
                    && packet["graphGeneration"].as_u64().is_some()
                    && packet["ok"].is_boolean(),
                "Foreign microphone reply"
            );
            crate::audio_devices::verify_provider_receipt(&packet, self.provider)?;
            self.voice.update(&packet)?;
            return Ok(Reply {
                packet,
                sent_at,
                pid: self.helper.id()?,
            });
        }
    }

    pub(super) fn end_capture(&mut self, generation: u64) -> Result<Reply> {
        let reply = self.capture_exchange(
            "capture-end",
            &format!("capture-end {generation}"),
            Duration::from_secs(8),
        )?;
        anyhow::ensure!(
            (reply.packet["ok"] == true && reply.packet["generation"].as_u64() == Some(generation))
                || (reply.packet["reason"] == "stale-generation"
                    && (!self.voice.armed || self.voice.capture_generation != generation)),
            "Unconfirmed microphone release"
        );
        Ok(reply)
    }

    pub(super) fn capture_request(&mut self, command: Command) -> Result<Reply> {
        let mut beginning = None;
        let (action, line, timeout) = match command {
            Command::Begin(generation, intent, latest, deadline) => {
                let current = || -> Result<()> {
                    anyhow::ensure!(
                        latest.load(Ordering::Acquire) == generation,
                        "Microphone request superseded"
                    );
                    Ok(())
                };
                current()?;
                let permission = if intent.request_permission {
                    "mic-permission request-async"
                } else {
                    "mic-permission"
                };
                let access = self.capture_exchange(
                    "mic-permission",
                    permission,
                    remaining(deadline, Duration::from_secs(3))?,
                )?;
                if access.packet["permission"] != "granted" {
                    return Ok(access);
                }
                current()?;
                let device = if intent.prefs.input.is_empty() {
                    "-".into()
                } else {
                    crate::audio_devices::encode_uid(&intent.prefs.input)
                };
                beginning = Some(generation);
                (
                    "capture-begin",
                    format!(
                        "capture-begin {generation} {device} {} passive",
                        intent.prefs.channel
                    ),
                    remaining(deadline, Duration::from_secs(15))?,
                )
            }
            Command::End(generation) => return self.end_capture(generation),
            Command::Stats(generation) => {
                self.require_capture_owner(generation)?;
                (
                    "capture-stats",
                    "capture-stats".into(),
                    Duration::from_secs(3),
                )
            }
            Command::Record(generation, id, path, latest) => {
                anyhow::ensure!(
                    latest.load(Ordering::Acquire) == generation,
                    "Microphone request superseded"
                );
                self.require_capture_owner(generation)?;
                (
                    "record",
                    format!("record {generation} {id} {path}"),
                    Duration::from_secs(8),
                )
            }
            Command::Finish(generation, id, deadline) => {
                self.require_capture_owner(generation)?;
                (
                    "finish",
                    format!("finish {generation} {id}"),
                    remaining(deadline, Duration::from_secs(8))?,
                )
            }
            #[cfg(feature = "ui-tests")]
            Command::Owned(generation, fail) => {
                self.require_capture_owner(generation)?;
                anyhow::ensure!(
                    !self.pipe_closed.load(Ordering::Acquire),
                    "Owned capture already exited"
                );
                let pid = self.helper.id()?;
                if fail {
                    self.helper.kill_and_wait()?;
                    self.pipe_closed.store(true, Ordering::Release);
                }
                return Ok(Reply {
                    packet: Value::Null,
                    sent_at: Instant::now(),
                    pid,
                });
            }
        };
        let reply = self.capture_exchange(action, &line, timeout)?;
        if let Some(generation) = beginning
            && reply.packet["ok"] == true
        {
            anyhow::ensure!(
                reply.packet["generation"].as_u64() == Some(generation)
                    && self.voice.armed
                    && self.voice.capture_generation == generation,
                "Unconfirmed microphone lease"
            );
        }
        Ok(reply)
    }

    fn require_capture_owner(&self, generation: u64) -> Result<()> {
        anyhow::ensure!(
            self.voice.armed && self.voice.capture_generation == generation,
            OwnerGone
        );
        Ok(())
    }
}

fn remaining(deadline: Instant, cap: Duration) -> Result<Duration> {
    let remaining = deadline.saturating_duration_since(Instant::now()).min(cap);
    anyhow::ensure!(!remaining.is_zero(), "Microphone command deadline elapsed");
    Ok(remaining)
}
