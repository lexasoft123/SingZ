//! Voice control runs on the transport actor. Its reader is the existing
//! helper stdout reader; no voice command is sent back through the actor FIFO.
use super::*;
use crate::voice::{
    self, Service, StartRequest,
    placement::Transport,
    protocol::{Command as VoiceCommand, Helper as VoiceHelper, Reply, Ticket},
};

#[cfg(test)]
pub(super) fn real_test_helper() -> Option<PathBuf> {
    #[cfg(unix)]
    if matches!(std::env::var("SINGZ_C17_CASE").as_deref(),
        Ok("voice_startup_survives_open" | "cold_open_reuses_starting_helper" | "failed_open_reanchors_idle_voice_helper"
            | "refused_buffer_size_does_not_keep_a_song_from_opening")) {
        return Some(crate::audio_devices::directory().join("audio-helper"));
    }
    matches!(std::env::var("SINGZ_C17_CASE").as_deref(),
        Ok("voice_actor_real_helper_runtime" | "replacement_helper_restores_missing_saved_output"))
        .then(|| std::env::var_os("SINGZ_WP3_NATIVE_AUDIO").map(PathBuf::from)).flatten()
}

pub(super) fn recover_take(song: &str, take: &str) -> Result<voice::store::WavInfo> {
    let store = voice::store::Store::new(crate::audio_devices::directory())?;
    store.recover_header(song, take, |path| voice::conform::recover_header(&audio_helper_path()?, path))
}

#[derive(Debug)]
pub(super) struct ParkVoiceActive;
impl std::fmt::Display for ParkVoiceActive {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Release microphone monitoring or recording before parking playback output")
    }
}
impl std::error::Error for ParkVoiceActive {}

struct Written {
    serial: u64,
    load: u64,
    action: String,
}

pub(super) struct Wire {
    pub(super) epoch: u64,
    written: Mutex<Option<Written>>,
}

pub(super) struct WireReply {
    pub(super) body: Value,
    pub(super) ticket: Option<Ticket>,
}

impl std::ops::Deref for WireReply {
    type Target = Value;
    fn deref(&self) -> &Value { &self.body }
}

impl std::borrow::Borrow<Value> for WireReply {
    fn borrow(&self) -> &Value { &self.body }
}

impl Wire {
    pub(super) fn new() -> Arc<Self> {
        static NEXT_EPOCH: AtomicU64 = AtomicU64::new(1);
        Arc::new(Self {
            epoch: NEXT_EPOCH.fetch_add(1, Ordering::Relaxed),
            written: Mutex::new(None),
        })
    }

    pub(super) fn received(&self, body: Value) -> WireReply {
        let mut written = self.written.lock().unwrap();
        let ticket = if written.as_ref().is_some_and(|command| {
            body["protocol"] == 1
                && body["loadId"].as_u64() == Some(command.load)
                && body["graphGeneration"].is_u64()
                && body["voiceCommand"].as_str() == Some(command.action.as_str())
        }) {
            Some(Ticket { epoch: self.epoch, serial: written.take().unwrap().serial })
        } else {
            None
        };
        WireReply { body, ticket }
    }
}

const VOICE_COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const FINAL_SAMPLE_TIMEOUT: Duration = Duration::from_millis(100);

#[derive(Clone, Copy)]
pub(super) enum FinalSample {
    Project(u64),
    Quit,
}

pub(super) struct FinalVoiceRead {
    deadline: Instant,
    status: Option<Value>,
}

impl FinalVoiceRead {
    fn transport(&mut self, load: u64, provider: crate::audio_devices::Provider) -> Result<(u64, Transport)> {
        let reply = self.status.take().context("Missing final voice transport")?;
        ensure!(reply["protocol"] == 1 && reply["graphGeneration"].is_u64(), "Invalid final voice transport");
        crate::audio_devices::verify_provider_receipt(&reply, provider)?;
        transport(&reply, load)
    }
}

impl VoiceHelper for &mut Connection {
    fn exchange(&mut self, ticket: Ticket, command: &VoiceCommand) -> Result<Reply> {
        ensure!(ticket.epoch == self.voice_wire.epoch, "Stale voice helper");
        let deadline = self.final_voice_read.as_ref().map(|read| read.deadline);
        let sample_status = deadline.is_some() && matches!(command, VoiceCommand::CaptureStats);
        if deadline.is_some_and(|end| Instant::now() >= end) {
            return Err(NativeCommandTimeout.into());
        }
        let line = command.line()?;
        ensure!(line.len() <= 4096, "Voice command exceeds native bound");
        self.drain_late_reply()?;
        if self.voice_cleanup.as_ref()==Some(command) { self.voice_cleanup=None; }
        let action = line.split(' ').next().unwrap().to_owned();
        let mut written = self.voice_wire.written.lock().unwrap();
        ensure!(written.is_none(), "Unsettled voice command");
        *written = Some(Written { serial: ticket.serial, load: self.load_id, action });
        drop(written);
        if sample_status {
            // The finish ticket drained all preceding replies. Pair the
            // untagged status read with the tagged cursor read so a missing
            // status does not leave an ambiguous reply in the pipe.
            self.write_unfenced(&format!("status\n{line}"))?;
        } else {
            self.write_unfenced(&line)?;
        }
        // A newer song request cannot interrupt an old song's take finish. The
        // transport actor serializes both commands and checks the wire load.
        let deadline = deadline.unwrap_or_else(|| Instant::now() + VOICE_COMMAND_TIMEOUT);
        loop {
            match self.replies.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(Ok(reply)) if reply.ticket.is_some() => {
                    let completed = reply.ticket.unwrap();
                    ensure!(completed == ticket, "Foreign voice completion");
                    crate::audio_devices::verify_provider_receipt(&reply.body, self.provider)?;
                    self.voice.update(&reply.body)?;
                    if self.final_voice_read.is_some() && Instant::now() >= deadline {
                        return Err(NativeCommandTimeout.into());
                    }
                    return Ok(Reply { ticket: completed, body: reply.body });
                }
                Ok(Ok(reply)) if Instant::now() < deadline => {
                    if sample_status && reply["voiceCommand"].is_null() {
                        self.final_voice_read.as_mut().unwrap().status = Some(reply.body);
                    }
                }
                Ok(Err(error)) => return Err(error),
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.pipe_closed.store(true, Ordering::Release);
                    return Err(HelperEof.into());
                }
                _ => {
                    let take = match command { VoiceCommand::TakeFinish(generation) => Some(*generation), _ => None };
                    let mut late = LateReply::new(self.load_id, take);
                    late.voice_ticket = Some(ticket);
                    late.voice_cleanup = match command {
                        VoiceCommand::CaptureBegin { generation, .. } => Some(VoiceCommand::CaptureEnd(*generation)),
                        VoiceCommand::MonitorBegin { generation, .. } => Some(VoiceCommand::MonitorEnd(*generation)),
                        _ => None,
                    };
                    self.awaiting_late_reply = Some(late);
                    return Err(NativeCommandTimeout.into());
                }
            }
        }
    }
}

fn transport(receipt: &Value, load: u64) -> Result<(u64, Transport)> {
    ensure!(receipt["loadId"].as_u64() == Some(load) && receipt["ok"] == true, "Stale voice transport");
    ensure!(receipt["transportTelemetryQuality"] == 2, "Voice transport has no current observation");
    let generation = receipt["transportGeneration"].as_u64().context("Missing playback generation")?;
    let state = match receipt["transportState"].as_u64() {
        Some(0) => "stopped",
        Some(1) => "pre-roll",
        Some(2) => "playing",
        Some(3) => "paused",
        Some(4) => "completed",
        _ => bail!("Missing voice transport state"),
    };
    Ok((generation, Transport {
        state: state.into(),
        seek_count: crate::voice::protocol::counter(receipt, "seekCount")?,
        loop_count: crate::voice::protocol::counter(receipt, "loopCount")?,
    }))
}

impl Connection {
    pub(super) fn with_voice<T>(&mut self, run: impl FnOnce(&mut Service<&mut Self>) -> Result<T>) -> Result<T> {
        if self.awaiting_late_reply.is_some() { self.drain_late_reply()?; }
        self.with_voice_service(run)
    }

    fn with_voice_service<T>(&mut self, run: impl FnOnce(&mut Service<&mut Self>) -> Result<T>) -> Result<T> {
        let detached = self.voice_service.take().context("Voice is unavailable")?;
        let mut service = detached.with_helper(&mut *self);
        let result = run(&mut service);
        let detached = service.with_helper(());
        self.voice_service = Some(detached);
        if let Some(error) = result.as_ref().err()
            .and_then(|error| error.downcast_ref::<voice::TakePublicationError>())
            .filter(|error| !error.retry_pending)
        {
            self.voice_notice(voice::Notice::Failed(error.to_string()));
            self.voice_notice(voice::Notice::Interrupted { song: error.song.clone(), take: error.take.clone() });
        }
        result
    }

    pub(super) fn voice_recording(&self) -> bool {
        self.voice_service.as_ref().is_some_and(Service::recording)
    }

    pub(super) fn voice_busy(&self) -> bool {
        self.voice.active() || self.voice_recording() || self.voice_cleanup.is_some()
    }

    pub(super) fn cleanup_late_voice_begin(&mut self) {
        if let Some(command) = self.voice_cleanup.take() {
            let result = self.with_voice(|service| voice::protocol::require_ok(&service.native(command)?));
            if let Err(error) = result { self.voice_notice(voice::Notice::Failed(error.to_string())); }
        }
    }

    pub(super) fn voice_notice(&self, notice: voice::Notice) {
        if let Some(events) = &self.voice_events {
            let _ = events.send(Event::Voice(notice));
        }
    }

    fn bind_voice(&mut self, events: &mpsc::Sender<Event>) -> Result<()> {
        ensure!(self.voice_capable, "Voice is unavailable");
        if self.voice_service.is_none() {
            let store = voice::store::Store::new(crate::audio_devices::directory())?;
            // Construct a fresh service whenever a fresh reader owns audio.
            let epoch = self.voice_wire.epoch;
            self.voice_service = Some(Service::new(&mut *self, epoch, store).with_helper(()));
            self.voice_events = Some(events.clone());
        }
        Ok(())
    }

    pub(super) fn read_finish_receipt(&mut self, value: Value) -> Result<()> {
        crate::audio_devices::verify_provider_receipt(&value, self.provider)?;
        self.voice.update(&value)?;
        if self.voice_recording() {
            self.voice_service.as_mut().unwrap().accept_finish_receipt(value)?;
            self.finish_stored_voice_take(None)?;
        } else {
            ensure!(value["ok"] == true, "Take could not be finished: {}", value["error"]);
            self.voice.finished_take = Some(value);
        }
        Ok(())
    }

    pub(super) fn finish_stored_voice_take(&mut self, sample: Option<FinalSample>) -> Result<()> {
        let first = self.stop_voice(sample);
        let result = if first.as_ref().is_err_and(|error| error.is::<voice::TakePublicationError>())
            && self.voice_service.as_ref().is_some_and(Service::has_finish_receipt)
        {
            // A timed-out optional probe can still own the next wire reply.
            // Retrying publication of an already closed writer needs no pipe.
            self.with_voice_service(|service| service.stop(None))
        } else {
            first
        };
        match result {
            Ok(take) => self.voice_notice(voice::Notice::Finished(take)),
            Err(error) if error.is::<voice::TakePublicationError>() => (),
            Err(error) => return Err(error),
        }
        Ok(())
    }

    fn stop_voice(&mut self, sample: Option<FinalSample>) -> Result<voice::StopResult> {
        let Some(sample) = sample else {
            return self.with_voice(|service| service.stop(None));
        };
        let latest = self.latest.clone();
        let alive = self.alive.clone();
        let was_alive = alive.load(Ordering::Acquire);
        let epoch = match sample {
            FinalSample::Project(epoch) => epoch,
            FinalSample::Quit => self.epoch,
        };
        let current = || {
            (was_alive || matches!(sample, FinalSample::Quit))
                && alive.load(Ordering::Acquire) == was_alive
                && latest.load(Ordering::Acquire) == epoch
        };
        self.with_voice(|service| {
            let needs_sample = |service: &Service<&mut Connection>| {
                service.helper().voice_song_id.as_deref().is_some_and(|song| service.needs_final_sample(song))
            };
            if !needs_sample(service) {
                return service.stop(None);
            }
            // Preserve a boundary or capture fault observed before finish.
            service.prepare_stop(None);
            let needs_final_sample = needs_sample(service);
            let finish_deadline = Instant::now() + VOICE_COMMAND_TIMEOUT;
            service.finish_writer()?;
            // Use only time left in the existing finish budget. The writer
            // now has a fixed file cursor, including its last committed block.
            let deadline = finish_deadline.min(Instant::now() + FINAL_SAMPLE_TIMEOUT);
            if needs_final_sample && current() && Instant::now() < deadline {
                service.helper_mut().final_voice_read = Some(FinalVoiceRead { deadline, status: None });
                let capture = service.native(VoiceCommand::CaptureStats);
                let child = service.helper_mut();
                let status = child.final_voice_read.as_mut().unwrap().transport(child.load_id, child.provider);
                if let (Ok(capture), Ok((generation, transport))) = (capture, status)
                    && current()
                {
                    let _ = service.sample_finished_start(&capture, &transport, generation, current);
                }
                service.helper_mut().final_voice_read = None;
            }
            let result = service.stop(None);
            if matches!(sample, FinalSample::Project(_)) {
                // Publication is independent of the optional probe. Give the
                // ordered pipe its remaining finish budget before the next
                // command, without attempting placement from a late sample.
                let _ = service.helper_mut().drain_late_reply_until(Some(finish_deadline));
            }
            result
        })
    }

    pub(super) fn sample_voice(&mut self) -> Result<()> {
        if !self.voice_recording() { return Ok(()); }
        // The helper can finish its writer on input loss while the song keeps
        // playing. Finalize the take without waiting for a transport boundary.
        if self.ownership["takeCompleted"] == true {
            return self.finish_stored_voice_take(None);
        }
        let transport = if self.voice_service.as_ref().is_some_and(Service::has_finish_receipt) {
            // A closed writer needs only a store retry, even without telemetry.
            None
        } else if self.ownership["transportTelemetryQuality"] == 2 {
            Some(transport(&self.ownership, self.load_id)?.1)
        } else {
            return Ok(());
        };
        match self.with_voice(|service| service.poll(transport.as_ref())) {
            Ok(Some(take)) => self.voice_notice(voice::Notice::Finished(take)),
            Ok(None) => (),
            Err(error) if error.is::<voice::TakePublicationError>() => (),
            Err(error) => return Err(error),
        }
        Ok(())
    }

    pub(super) fn take_song_id(&self) -> Result<String> {
        self.voice_song_id.clone().context("No song loaded")
    }

    fn start_voice(&mut self, take: voice::Start) -> Result<()> {
        let song_id = self.take_song_id()?;
        let receipt = self.raw_command_for("status", Duration::from_secs(10))?;
        let (playback_generation, transport) = transport(&receipt, self.load_id)?;
        let request = StartRequest {
            song_id,
            song_title: take.song_title,
            song_artist: take.song_artist,
            device_name: take.device_name,
            channel: take.channel,
            tempo: receipt["playbackRate"].as_f64().context("Missing take tempo")?,
            transpose_semitones: receipt["transpose"].as_f64().context("Missing take key")?,
            playback_generation,
            transport,
            monitoring: self.voice.monitoring,
        };
        let take_id = voice::new_take_id()?;
        self.with_voice(|service| service.start(request, &take_id, &mut thread::sleep))
    }
}

impl Drop for Connection {
    fn drop(&mut self) {
        if let Some(service) = self.voice_service.as_mut() {
            let interrupted = service.interrupted_take();
            let _ = self.helper.kill_and_wait();
            service.helper_lost();
            if self.voice.monitoring {
                self.voice_notice(voice::Notice::MonitorLost);
            }
            if let Some((song, take)) = interrupted {
                self.voice_notice(voice::Notice::Interrupted { song, take });
            }
        }
    }
}

#[derive(Default)]
pub(super) struct Session {
    armed: Option<(String, u32)>,
    release_forgotten: bool,
    process: Option<u64>,
    pub(super) idle_epoch: Option<u64>,
    idle_restarted: bool,
    buffers: Option<std::collections::BTreeMap<String, u32>>,
    buffer_process: Option<u64>,
    capture_level_failed: bool,
    monitor_report_pending: bool,
    monitor_loss_reported: bool,
}

impl Session {
    /// Offers the session's buffer sizes once to each helper process. A device may refuse its
    /// size; the singer is told, and songs still open. Only a broken helper is an error.
    pub(super) fn restore_buffers(&mut self, child: &mut Connection, events: &mpsc::Sender<Event>) -> Result<()> {
        let Some(buffers) = &self.buffers else { return Ok(()); };
        if self.buffer_process == Some(child.voice_wire.epoch) { return Ok(()); }
        child.bind_voice(events)?;
        let refused = child.with_voice(|service| {
            let mut stage = vec![VoiceCommand::BuffersBegin(buffers.len().try_into()?)];
            stage.extend(buffers.iter().map(|(uid, frames)| VoiceCommand::BuffersAdd { uid: uid.clone(), frames: *frames }));
            for command in stage {
                if let Err(error) = voice::protocol::require_ok(&service.native(command)?) { return Ok(Some(error)); }
            }
            let receipt = service.native(VoiceCommand::BuffersApply)?;
            super::log_buffer_receipt(&receipt);
            Ok(voice::protocol::require_ok(&receipt).err())
        })?;
        self.buffer_process = Some(child.voice_wire.epoch);
        if let Some(error) = refused {
            let _ = events.send(Event::Voice(voice::Notice::Failed(error.to_string())));
        }
        Ok(())
    }

    pub(super) fn has_buffers(&self) -> bool { self.buffers.is_some() }

    /// The strip shows the microphone off after any refused arm, even one
    /// refused before the service saw it. Nothing may then stay open or reopen.
    pub(super) fn forget_arm(&mut self) {
        self.armed = None;
        self.release_forgotten = true;
    }

    pub(super) fn restore(&mut self, child: &mut Connection, events: &mpsc::Sender<Event>) {
        if self.release_forgotten && !child.voice_recording() {
            self.release_forgotten = false;
            if child.voice_service.as_ref().and_then(Service::capture_generation).is_some()
                && let Err(error) = child.with_voice(|service| service.disarm())
            {
                child.voice_notice(voice::Notice::Failed(error.to_string()));
            }
        }
        self.idle_epoch = child.project_dir.is_none().then_some(child.epoch);
        if self.idle_epoch.is_none() { self.idle_restarted = false; }
        if self.process == Some(child.voice_wire.epoch) { return; }
        self.process = Some(child.voice_wire.epoch);
        if let Err(error) = self.restore_buffers(child, events) {
            let _ = events.send(Event::Voice(voice::Notice::Failed(error.to_string())));
        }
        if let Some((uid, channel)) = &self.armed {
            let rearm = child.bind_voice(events)
                .and_then(|()| child.with_voice(|service| service.arm(uid, *channel)))
                .map_err(|error| error.to_string());
            child.voice_notice(voice::Notice::Rearmed(rearm));
        }
    }

    pub(super) fn wants_idle_capture(&mut self, epoch: u64) -> bool {
        if self.armed.is_none() || self.idle_epoch != Some(epoch) || self.idle_restarted { return false; }
        self.idle_restarted = true;
        true
    }

    pub(super) fn request(&mut self, child: &mut Connection, events: &mpsc::Sender<Event>, request: voice::Request) -> Result<voice::Response> {
        use voice::{Request, Response};
        let request = match request {
            Request::TakeLane { song, source, cancellation, mix } => {
                let revision = child.lane_revision;
                let omission = child.set_take_lane(&song, source, &cancellation, mix)?;
                if child.lane_revision != revision {
                    let status = Status::parse(&child.ownership).map_err(|error| take_lane::Fault(error.to_string()))?;
                    let _ = events.send(Event::VoiceLane(child.epoch, status));
                }
                return Ok(Response::Lane(omission, child.lane_revision));
            }
            Request::TakeMix(mix) => {
                child.set_take_mix(mix)?;
                return Ok(Response::Done);
            }
            request => request,
        };
        child.bind_voice(events)?;
        self.restore(child, events);
        match request {
            Request::Arm { uid, channel } => {
                let result = child.with_voice(|service| service.arm(&uid, channel));
                if result.is_ok() {
                    self.armed = Some((uid, channel));
                    self.release_forgotten = false;
                    self.idle_restarted = false;
                } else if child.voice_service.as_ref().and_then(Service::capture_generation).is_none() {
                    self.armed = None;
                }
                result.map(Response::Armed)
            }
            Request::Disarm => {
                child.with_voice(|service| service.disarm())?;
                self.armed = None;
                Ok(Response::Done)
            }
            Request::Start(take) => {
                child.apply_take_mix(true)?;
                if let Err(error) = child.start_voice(take) {
                    if !child.voice_recording() {
                        child.apply_take_mix(false)?;
                    }
                    return Err(error);
                }
                Ok(Response::Done)
            }
            Request::Stop => {
                let result = child.stop_voice(Some(FinalSample::Project(child.epoch)));
                if result.is_err() && !child.voice_recording() {
                    child.apply_take_mix(false)?;
                }
                result.map(Response::Finished)
            }
            Request::Cancel => {
                child.with_voice(|service| service.cancel())?;
                child.apply_take_mix(false)?;
                Ok(Response::Done)
            }
            Request::TakeLane { .. } | Request::TakeMix(_) => unreachable!(),
            Request::Native(command) => {
                ensure!(!matches!(command, VoiceCommand::CaptureBegin {..} | VoiceCommand::CaptureEnd(_)
                    | VoiceCommand::TakeStart {..} | VoiceCommand::TakeFinish(_) | VoiceCommand::TakeCancel(_)),
                    "Take and capture ownership require a voice service request");
                let monitor = matches!(command, VoiceCommand::MonitorBegin {..});
                let monitor_end = matches!(command, VoiceCommand::MonitorEnd(_));
                let monitor_level = matches!(command, VoiceCommand::MonitorGain(_));
                let monitor_status = matches!(command, VoiceCommand::MonitorStatus);
                let capture_level = matches!(command, VoiceCommand::CaptureStats);
                let buffers = matches!(command, VoiceCommand::BuffersApply | VoiceCommand::Buffers);
                let buffers_applied = matches!(command, VoiceCommand::BuffersApply);
                let result = child.with_voice(|service| service.native(command)).inspect_err(|error| {
                    if monitor || monitor_end || monitor_level {
                        crate::diagnostics::failure("voice-monitor", crate::diagnostics::Level::Warn, "monitor command failed", error);
                    }
                });
                if capture_level {
                    let failed = !result.as_ref().is_ok_and(|receipt| receipt["ok"] == true);
                    if failed && !self.capture_level_failed {
                        match &result {
                            Err(error) => crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn, "level failed", error),
                            Ok(_) => crate::diagnostics::event("voice-take", "level failed · native capture stats refused", crate::diagnostics::Level::Warn),
                        }
                    }
                    self.capture_level_failed = failed;
                }
                let receipt = result?;
                if monitor || monitor_end {
                    let operation = if monitor { "start" } else { "stop" };
                    match voice::protocol::require_ok(&receipt) {
                        Ok(()) => crate::diagnostics::info("voice-monitor", format!("monitor {operation} · accepted")),
                        Err(error) => crate::diagnostics::failure("voice-monitor", crate::diagnostics::Level::Warn,
                            &format!("monitor {operation} refused"), &error),
                    }
                }
                if monitor && receipt["ok"] == true {
                    self.monitor_report_pending = true;
                    self.monitor_loss_reported = false;
                }
                if monitor_end && receipt["ok"] == true {
                    self.monitor_report_pending = false;
                }
                if monitor_status && receipt["running"] == true && self.monitor_report_pending {
                    self.monitor_report_pending = false;
                    let latency = &receipt["latency"];
                    let frame = |key| latency[key].as_u64().map_or_else(|| "?".into(), |n| n.to_string());
                    crate::diagnostics::info("voice-monitor", format!(
                        "monitor diagnostics · queue {} frames · floor {} · input device {} · output device {} · callback {} · peak {:?} · rms {:?} · missing {:?} · dropped {:?}",
                        frame("queueFrames"), frame("queueFloorFrames"), frame("inputDeviceFrames"),
                        frame("outputDeviceFrames"), frame("observedOutputFrames"), receipt["peak"].as_f64(),
                        receipt["rms"].as_f64(), receipt["missingFrames"].as_u64(), receipt["droppedFrames"].as_u64(),
                    ));
                }
                if monitor_status && receipt["lost"] == true && !self.monitor_loss_reported {
                    self.monitor_loss_reported = true;
                    crate::diagnostics::event("voice-monitor", "monitor stopped · the native monitor lost its route",
                        crate::diagnostics::Level::Warn);
                }
                if monitor_level && receipt["ok"] != true {
                    crate::diagnostics::event("voice-monitor", "monitor level refused by the audio process", crate::diagnostics::Level::Warn);
                }
                if buffers_applied && receipt["ok"] == false && receipt["reason"] != "unsupported-platform" {
                    crate::diagnostics::event("dsp", "audio buffer restored after the helper refused the change", crate::diagnostics::Level::Error);
                }
                if buffers_applied { super::log_buffer_receipt(&receipt); }
                if buffers && receipt["ok"] == true {
                    self.buffers = Some(serde_json::from_value(receipt["preferences"].clone())?);
                    self.buffer_process = Some(child.voice_wire.epoch);
                }
                if monitor && receipt["ok"] == true {
                    child.with_voice(|service| service.monitoring_started())?;
                }
                Ok(Response::Native(receipt))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_reader_only_tags_completion_of_its_written_command() {
        let wire = Wire::new();
        let retired = Wire::new();
        *wire.written.lock().unwrap() = Some(Written {
            serial: 12, load: 6, action: "capture-stats".into(),
        });
        let raw = serde_json::json!({
            "protocol": 1, "loadId": 6, "graphGeneration": 7, "voiceCommand": "capture-stats",
            "stampHostNs": "18014398509481984", "extra": ["raw"]
        });
        let mut wrong_load = raw.clone();
        wrong_load["loadId"] = 5.into();
        assert!(wire.received(wrong_load).ticket.is_none());
        let mut wrong_command = raw.clone();
        wrong_command["voiceCommand"] = "monitor-status".into();
        assert!(wire.received(wrong_command).ticket.is_none());
        assert!(retired.received(raw.clone()).ticket.is_none());
        let reply = wire.received(raw.clone());
        assert_eq!(reply.ticket, Some(Ticket { epoch: wire.epoch, serial: 12 }));
        assert_eq!(reply.body, raw);
        assert!(wire.received(raw).ticket.is_none());
    }
}
