//! Actor-side voice service. All methods are blocking control/file work and must
//! run on the integration actor (never GPUI's foreground executor).
pub mod conform;
pub mod placement;
pub mod protocol;
pub mod sidecar;
pub mod song_id;
pub(crate) mod song_map;
pub mod store;

use placement::{Latency, Presentation, StopNote, Transport, append_anchor, boundary};
use protocol::{Client, Command, Helper, counter, require_ok};
use serde_json::{Value, json};
use sidecar::{Anchor, Sidecar};
use std::{
    sync::mpsc,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use store::{Reservation, Store};

pub type Result<T> = anyhow::Result<T>;

/// Foreground callers queue these requests and poll their one-shot receiver.
pub(crate) enum Request {
    Arm { uid: String, channel: u32 },
    Disarm,
    Start(Start),
    Stop,
    Cancel,
    TakeLane {
        song: String,
        source: Option<conform::Conformed>,
        cancellation: conform::Cancellation,
        mix: TakeMix,
    },
    TakeMix(TakeMix),
    Native(Command),
}

pub(crate) const TAKE_LANE: &str = "voice:take";

/// The take lane's mix: the strip's mute and solo chips and the Level fader as the lane's gain.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct TakeMix {
    pub muted: bool,
    pub solo: bool,
    /// The Level fader, 0..=100; 100 is the native maximum (Electron's default).
    pub level: u32,
}

impl Default for TakeMix {
    fn default() -> Self {
        Self { muted: false, solo: false, level: crate::voice_strip_model::LEVEL_DEFAULT }
    }
}

impl TakeMix {
    /// Linear gain of the lane (the native command accepts 0..=4); mute is a separate flag.
    pub fn gain(&self) -> f32 {
        crate::voice_strip_model::take_gain(self.level, false)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LaneOmission {
    GraphIncompatible,
    LaneLimit,
    NodeLimit,
}

impl LaneOmission {
    pub fn reason(self) -> &'static str {
        match self {
            Self::GraphIncompatible => "graph-incompatible",
            Self::LaneLimit => "lane-limit",
            Self::NodeLimit => "node-limit",
        }
    }

    pub fn check(explicit: bool, lanes: usize, nodes: u64) -> Option<Self> {
        if explicit {
            Some(Self::GraphIncompatible)
        } else if lanes >= crate::tracks::MAX_ACTIVE_LANES {
            Some(Self::LaneLimit)
        } else if nodes.saturating_add(3) > crate::playback_graph::MAX_NODES as u64 {
            Some(Self::NodeLimit)
        } else {
            None
        }
    }
}

pub(crate) struct Start {
    pub song_title: String,
    pub song_artist: String,
    pub device_name: String,
    pub channel: u32,
}

pub(crate) enum Response {
    Armed(u64),
    Finished(StopResult),
    Native(Value),
    Recovered(store::WavInfo),
    Lane(Option<LaneOmission>, u64),
    Done,
}

pub(crate) type ResponseSender = mpsc::SyncSender<std::result::Result<Response, String>>;
pub(crate) type Responses = mpsc::Receiver<std::result::Result<Response, String>>;

#[derive(Debug)]
pub(crate) enum Notice {
    Finished(StopResult),
    Interrupted { song: String, take: String },
    MonitorLost,
    Rearmed(std::result::Result<u64, String>),
    Failed(String),
}

/// The foreground attach point used by the voice strip and take lanes.
#[derive(Default)]
pub(crate) struct Attachment {
    pub last_take: Option<StopResult>,
    pub interrupted: Option<(String, String)>,
    pub monitor_lost: bool,
    pub rearmed: Option<std::result::Result<u64, String>>,
    pub error: Option<String>,
}

impl Attachment {
    pub(crate) fn adopt(&mut self, notice: Notice) {
        match notice {
            Notice::Finished(take) => self.last_take = Some(take),
            Notice::Interrupted { song, take } => self.interrupted = Some((song, take)),
            Notice::MonitorLost => self.monitor_lost = true,
            Notice::Rearmed(result) => self.rearmed = Some(result),
            Notice::Failed(error) => self.error = Some(error),
        }
    }
}
pub(super) fn invalid(message: &str) -> anyhow::Error {
    anyhow::Error::new(VoiceRefusal(message.into()))
}
#[derive(Debug)]
pub(crate) struct VoiceRefusal(String);
impl std::fmt::Display for VoiceRefusal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}
impl std::error::Error for VoiceRefusal {}
impl VoiceRefusal {
    pub(crate) fn diagnostic_reason(&self) -> &'static str {
        match self.0.as_str() {
            "busy" => "busy",
            "no-input" => "no-input",
            "device-lost" => "device-lost",
            "permission-denied" => "permission-denied",
            "permission-required" => "permission-required",
            "permission" => "permission",
            "no-monitor" => "no-monitor",
            "platform" => "unsupported platform",
            "stale-generation" => "stale-generation",
            "voice-command-failed" => "voice-command-failed",
            _ => "voice operation refused",
        }
    }
}

/// Shared across service/helper replacements, seeded like Electron at ms * 1000.
/// CAS also accommodates later wall clocks without reusing an old generation.
static CAPTURE_GENERATION: AtomicU64 = AtomicU64::new(0);
pub fn next_generation() -> Result<u64> {
    let wall = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    let wall = u64::try_from(wall)?
        .checked_mul(1000)
        .ok_or_else(|| invalid("Voice clock exhausted"))?;
    CAPTURE_GENERATION
        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |old| {
            old.checked_add(1).map(|n| n.max(wall))
        })
        .map(|old| (old + 1).max(wall))
        .map_err(|_| invalid("Voice generation exhausted"))
}
pub fn new_take_id() -> Result<String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| invalid("Take entropy unavailable"))?;
    b[6] = (b[6] & 15) | 0x40;
    b[8] = (b[8] & 63) | 0x80;
    let s: String = b.iter().map(|n| format!("{n:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    ))
}
#[derive(Clone, Debug)]
pub struct StartRequest {
    pub song_id: String,
    pub song_title: String,
    pub song_artist: String,
    pub device_name: String,
    pub channel: u32,
    pub tempo: f64,
    pub transpose_semitones: f64,
    pub playback_generation: u64,
    pub transport: Transport,
    pub monitoring: bool,
}
#[derive(Clone, Debug)]
pub struct StopResult {
    pub take: Sidecar,
    pub note: Option<StopNote>,
}

#[derive(Debug)]
pub(crate) struct TakePublicationError {
    pub(crate) song: String,
    pub(crate) take: String,
    pub(crate) retry_pending: bool,
    source: anyhow::Error,
}

impl std::fmt::Display for TakePublicationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Could not publish take")
    }
}

impl std::error::Error for TakePublicationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.source.as_ref())
    }
}

struct Arm {
    generation: u64,
    uid: String,
    channel: u32,
}
struct Active {
    reservation: Reservation,
    sidecar: Sidecar,
    generation: u64,
    playback_generations: std::collections::VecDeque<u64>,
    initial: Option<Presentation>,
    latency: Latency,
    transport: Transport,
    anchors: Vec<Anchor>,
    last_rate: f64,
    approximate: bool,
    finished: Option<Value>,
    publication_attempted: bool,
    coverage_warned: bool,
    note: Option<StopNote>,
    fault: bool,
    first_host: u64,
    last_anchor_host: u64,
}

impl Active {
    fn inferred_start(&self, transport: &Transport, frame: u64, point: &Presentation) -> Option<f64> {
        let first = self.latency.aligned_host_ns(self.first_host).ok()?;
        if transport != &self.transport
            || !point.covered()
            || self.initial.as_ref().is_some_and(|initial| point.fault_since(initial))
            || point.mapping_start_host_ns.is_none_or(|edge| edge > first)
        {
            return None;
        }
        let start = point.song_seconds - frame as f64 / self.sidecar.sample_rate() as f64 * point.rate;
        (start.is_finite() && start >= 0.).then_some(start)
    }

    fn set_inferred_start(&mut self, start: f64, anchors: Vec<Anchor>) -> Result<()> {
        self.sidecar = self.sidecar.edit(|v| {
            v["startPositionSec"] = json!(start);
            v["anchors"] = json!(anchors);
            v["timelineApproximate"] = true.into();
        })?;
        self.anchors = anchors;
        self.approximate = true;
        Ok(())
    }

    fn accept_finish_receipt(&mut self, receipt: Value) -> Result<()> {
        if counter(&receipt, "generation")? != self.generation {
            return Err(invalid("Stale take receipt"));
        }
        self.finished = Some(receipt);
        Ok(())
    }
}

pub struct Service<H> {
    client: Client<H>,
    store: Store,
    arm: Option<Arm>,
    active: Option<Active>,
    finalized: Option<StopResult>,
}
impl<H> Service<H> {
    /// Keep take state with the connection while borrowing the actor's pipe
    /// only for the duration of a service call.
    pub(crate) fn with_helper<T>(self, helper: T) -> Service<T> {
        Service {
            client: self.client.with_helper(helper),
            store: self.store,
            arm: self.arm,
            active: self.active,
            finalized: self.finalized,
        }
    }
    pub fn recording(&self) -> bool {
        self.active.is_some()
    }
    pub(crate) fn needs_final_sample(&self, song: &str) -> bool {
        self.active.as_ref().is_some_and(|take| {
            take.sidecar.song_id() == song && take.anchors.is_empty() && take.first_host != 0
                && take.finished.is_none() && take.note.is_none() && !take.fault
        })
    }

    pub(crate) fn has_finish_receipt(&self) -> bool {
        self.active.as_ref().is_some_and(|active| active.finished.is_some())
    }
    pub fn capture_generation(&self) -> Option<u64> {
        self.arm.as_ref().map(|a| a.generation)
    }
    pub(crate) fn observe_playback_generation(&mut self, generation: u64) {
        if let Some(active) = &mut self.active {
            if generation > 0 && !active.playback_generations.contains(&generation) {
                // sample() walks at most 64 earlier journal edges on each poll.
                if active.playback_generations.len() == 65 { active.playback_generations.pop_front(); }
                active.playback_generations.push_back(generation);
            }
        }
    }
    pub(crate) fn interrupted_take(&self) -> Option<(String, String)> {
        let take = &self.active.as_ref()?.sidecar;
        Some((take.song_id().into(), take.take_id().into()))
    }
    /// The native owner is gone. Keep its provisional sidecar and WAV intact.
    pub fn helper_lost(&mut self) {
        self.active = None;
        self.arm = None;
        self.finalized = None;
    }
    /// A transition may already have read the ordered finish reply, including
    /// when a timed-out finish is drained before another command can be sent.
    pub(crate) fn accept_finish_receipt(&mut self, receipt: Value) -> Result<()> {
        if let Some(active) = &mut self.active {
            active.accept_finish_receipt(receipt)?;
        }
        Ok(())
    }
}
#[derive(Clone)]
struct Capture {
    rate: f64,
    last_host: u64,
    input_latency: f64,
    reported: bool,
    stable: bool,
    first_host: Option<u64>,
    hardware: bool,
    take_frame: Option<u64>,
    frame_host: Option<u64>,
    gap_fault: bool,
    gap_overflow: bool,
    gap_regressions: u64,
    input_buffer: Option<u64>,
}
impl Capture {
    fn parse(v: &Value, generation: u64) -> Result<Self> {
        if counter(v, "ownershipGeneration")? != generation {
            return Err(invalid("Stale capture generation"));
        }
        let rate = v["sampleRate"]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.)
            .ok_or_else(|| invalid("Missing capture rate"))?;
        Ok(Self {
            rate,
            last_host: counter(v, "lastSampleHostNs")?,
            input_latency: v["inputLatencyFrames"]
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.)
                .unwrap_or(0.),
            reported: v["inputLatencySource"] == "reported",
            stable: v["inputLatencyStable"] != false,
            first_host: if v["firstSampleCaptured"] == true {
                counter(v, "firstSampleHostNs").ok().filter(|n| *n > 0)
            } else {
                None
            },
            hardware: v["firstSampleQuality"] == "hardware",
            take_frame: counter(v, "takeFrame").ok(),
            frame_host: counter(v, "takeFrameHostNs")
                .or_else(|_| counter(v, "stampHostNs"))
                .ok(),
            gap_fault: v["gapOverflow"] == true || counter(v, "gapRegressions").unwrap_or(0) > 0,
            gap_overflow: v["gapOverflow"] == true,
            gap_regressions: counter(v, "gapRegressions").unwrap_or(0),
            input_buffer: counter(v, "inputBufferFrames").ok(),
        })
    }
}
impl<H: Helper> Service<H> {
    pub fn new(helper: H, epoch: u64, store: Store) -> Self {
        Self {
            client: Client::new(helper, epoch),
            store,
            arm: None,
            active: None,
            finalized: None,
        }
    }
    pub fn helper(&self) -> &H {
        self.client.helper()
    }
    pub fn helper_mut(&mut self) -> &mut H {
        self.client.helper_mut()
    }
    pub(crate) fn native(&mut self, command: Command) -> Result<Value> {
        self.client.call(command)
    }
    pub fn arm(&mut self, uid: &str, channel: u32) -> Result<u64> {
        if let Some(arm) = &self.arm {
            if arm.uid == uid && arm.channel == channel {
                return Ok(arm.generation);
            }
            if self.recording() {
                return Err(invalid("busy"));
            }
            self.disarm()?;
        }
        let generation = next_generation()?;
        let started = std::time::Instant::now();
        let result = self.client.call(Command::CaptureBegin {
            generation,
            uid: uid.into(),
            channel,
        });
        let accepted = result.and_then(|v| {
            require_ok(&v)?;
            if counter(&v, "generation")? != generation {
                return Err(invalid("Stale capture begin"));
            }
            if let (Some(rate), Some(buffer)) = (v["sampleRate"].as_f64(), v["bufferFrames"].as_u64()) {
                crate::diagnostics::info("mic", format!(
                    "startup · capture ready · {:.1} ms total · shared native host · channel {} · {rate} Hz · {buffer} frames",
                    crate::diagnostics::elapsed_ms(started), u64::from(channel) + 1,
                ));
            }
            Ok(())
        });
        if let Err(e) = accepted {
            crate::diagnostics::failure("mic", crate::diagnostics::Level::Error, "startup failed while arming capture", &e);
            // A lost begin reply may still have opened the input.
            let _ = self.client.call(Command::CaptureEnd(generation));
            return Err(e);
        }
        self.arm = Some(Arm {
            generation,
            uid: uid.into(),
            channel,
        });
        Ok(generation)
    }
    pub fn disarm(&mut self) -> Result<()> {
        if self.active.is_some() {
            return Err(invalid("busy"));
        }
        if let Some(arm) = &self.arm {
            require_ok(&self.client.call(Command::CaptureEnd(arm.generation))?)?;
        }
        self.arm = None;
        Ok(())
    }
    fn capture(&mut self, generation: u64) -> Result<Capture> {
        Capture::parse(&self.client.call(Command::CaptureStats)?, generation)
    }
    fn presentation(&mut self, host: u64, generation: u64) -> Result<Presentation> {
        Presentation::parse(&self.client.call(Command::Presentation(host))?, generation)
    }
    fn readiness_presentation(&mut self, host: u64, generation: u64) -> Result<Option<Presentation>> {
        let reply = self.client.call(Command::Presentation(host))?;
        // After a lane/key swap, the latency-trimmed timestamp can still
        // refer to the retired graph. Wait for current coverage without
        // accepting that historical point as the first sample.
        if reply["found"] == true
            && counter(&reply, "generation")? < generation
            && counter(&reply, "latestGeneration").ok() == Some(generation)
        {
            return Ok(None);
        }
        Presentation::parse(&reply, generation).map(Some)
    }
    fn recorded_presentation(&mut self, host: u64) -> Result<Presentation> {
        let reply = self.client.call(Command::Presentation(host))?;
        let key = if reply["found"] == true { "generation" } else { "latestGeneration" };
        let generation = counter(&reply, key).or_else(|_| counter(&reply, "generation"))?;
        if !self.active.as_ref().unwrap().playback_generations.contains(&generation) {
            return Err(invalid("Stale presentation generation"));
        }
        Presentation::parse(&reply, generation)
    }
    /// Bounds match Electron: 80 probes at 25ms; no writer before current raw
    /// AND latency-trimmed timeline coverage. Wait is injectable for fake clocks.
    fn ready(
        &mut self,
        generation: u64,
        playback: u64,
        wait: &mut impl FnMut(Duration),
    ) -> Result<(Capture, Presentation, Presentation, Latency, Option<&'static str>)> {
        let mut covered = None;
        let mut raw_fault = None;
        for _ in 0..80 {
            covered = None; // Never reuse an earlier covered probe after a miss.
            let capture = self.capture(generation)?;
            if capture.last_host != 0
                && let Some(raw) = self.readiness_presentation(capture.last_host, playback)?
            {
                if raw.covered() {
                    let latency = Latency {
                        input_frames: if capture.reported && capture.stable {
                            capture.input_latency
                        } else {
                            0.
                        },
                        output_frames: raw.output_latency.unwrap_or(0.),
                        graph_frames: raw.graph_latency,
                        input_rate: capture.rate,
                        output_rate: raw.sample_rate,
                    };
                    if let Some(placed) = self.readiness_presentation(
                        latency.aligned_host_ns(capture.last_host)?, playback
                    )? && placed.covered() && !placed.fault_since(&raw) {
                        let estimate = if !capture.stable {
                            Some("latency-not-settled")
                        } else if !capture.reported || raw.output_latency.is_none() {
                            Some("latency-unreported")
                        } else {
                            None
                        };
                        if raw.output_latency != Some(0.) {
                            return Ok((capture, raw, placed, latency, estimate));
                        }
                        covered = Some((capture, raw, placed, latency, Some("latency-not-settled")));
                    }
                } else if raw.paused || raw.non_affine {
                    raw_fault = Some((capture.last_host, raw));
                }
            }
            wait(Duration::from_millis(25));
        }
        if covered.is_none() && let Some((host, raw)) = raw_fault {
            crate::diagnostics::event("voice-take", format!("initial raw placement fault · host {host} ns · generation {} · paused {} · non-affine {} · discontinuity {} · fault {:?}",
                raw.generation, raw.paused, raw.non_affine, raw.discontinuity, raw.fault), crate::diagnostics::Level::Warn);
        }
        covered.ok_or_else(|| invalid("Song timeline is not ready to record"))
    }
    pub fn start(
        &mut self,
        request: StartRequest,
        take_id: &str,
        wait: &mut impl FnMut(Duration),
    ) -> Result<()> {
        self.start_inner(request, take_id, wait).inspect_err(|error|
            crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn, "recording could not start", error))
    }
    fn start_inner(
        &mut self,
        request: StartRequest,
        take_id: &str,
        wait: &mut impl FnMut(Duration),
    ) -> Result<()> {
        if self.active.is_some() {
            return Err(invalid("busy"));
        }
        self.finalized = None;
        let generation = self
            .capture_generation()
            .ok_or_else(|| invalid("no-input"))?;
        if self
            .arm
            .as_ref()
            .is_some_and(|arm| arm.channel != request.channel)
        {
            return Err(invalid("no-input"));
        }
        if !request.tempo.is_finite()
            || !(0.25..=4.).contains(&request.tempo)
            || !request.transpose_semitones.is_finite()
            || request.transpose_semitones.abs() > 24.
            || request.playback_generation == 0
            || request.transport.state != "playing"
        {
            return Err(invalid("Invalid recording request"));
        }
        let readiness = std::time::Instant::now();
        let ready = self.ready(generation, request.playback_generation, wait);
        let estimated = ready.as_ref().is_ok_and(|(_, _, _, _, estimate)| estimate.is_some());
        crate::diagnostics::event("voice-take", format!(
            "readiness · take {take_id} · ready {} · placement estimated {} · {:.1} ms",
            ready.is_ok(), estimated,
            crate::diagnostics::elapsed_ms(readiness),
        ), if ready.is_err() || estimated { crate::diagnostics::Level::Warn } else { crate::diagnostics::Level::Info });
        let (capture, raw, ready_point, latency, estimate) = ready?;
        let reservation = self.store.reserve(&request.song_id, take_id)?;
        let created = chrono::Utc::now().to_rfc3339();
        let sidecar = Sidecar::recovered(&request.song_id, take_id, capture.rate as u32, 0, 0, &created)?.edit(|v| {
            v["songTitle"] = request.song_title.clone().into(); v["songArtist"] = request.song_artist.clone().into();
            v["input"] = json!({"deviceName":request.device_name,"channelIndex":request.channel});
            v["settings"] = json!([{"atSec":0,"tempo":request.tempo,"transposeSemitones":request.transpose_semitones}]);
            v["effects"] = json!(sidecar::default_effects()); v["monitoring"] = request.monitoring.into();
            v["inputLatencyFrames"] = json!(latency.input_frames); v["outputLatencyFrames"] = json!(latency.output_frames);
            v["graphLatencyFrames"] = json!(latency.graph_frames);
            if let Some(e) = estimate { v["placementEstimated"] = e.into(); }
            v["latencySource"] = if estimate.is_none() { "reported" } else { "measured-trim" }.into();
        })?;
        // Recovery metadata exists before the writer can create any samples.
        reservation.publish(&sidecar)?;
        let dir = reservation.dir()?;
        self.active = Some(Active {
            reservation,
            sidecar,
            generation,
            playback_generations: [request.playback_generation].into(),
            initial: Some(ready_point),
            latency,
            transport: request.transport,
            anchors: vec![],
            last_rate: request.tempo,
            approximate: false,
            finished: None,
            publication_attempted: false,
            coverage_warned: false,
            note: None,
            fault: false,
            first_host: 0,
            last_anchor_host: 0,
        });
        match self.client.call(Command::TakeStart {
            generation,
            take_id: take_id.into(),
            dir,
        }) {
            Ok(receipt) => {
                if let Err(error) = require_ok(&receipt) {
                    self.active = None;
                    return Err(error);
                }
            }
            Err(error) => {
                // A lost start reply can leave an exclusive writer open. Keep
                // the reservation and finish that writer as soon as the pipe
                // settles, or release it through helper_lost after EOF.
                self.active.as_mut().unwrap().fault = true;
                let _ = self.stop(None);
                return Err(error);
            }
        }
        // Freeze the actual first writer sample, never the readiness sample.
        let first_sample_started = std::time::Instant::now();
        let placed = (|| -> Result<()> {
            for _ in 0..20 {
                let capture = self.capture(generation)?;
                if let Some(first) = capture.first_host {
                    let p = self.presentation(
                        latency.aligned_host_ns(first)?,
                        request.playback_generation,
                    )?;
                    if p.covered() {
                        let active = self.active.as_mut().unwrap();
                        if capture.rate != active.sidecar.sample_rate() as f64 {
                            return Err(invalid("Capture rate changed"));
                        }
                        active.anchors.push(Anchor {
                            take_frame: 0,
                            project_frame: (p.song_seconds * capture.rate).round() as u64,
                        });
                        active.approximate = !capture.hardware;
                        active.last_rate = p.rate;
                        active.first_host = first;
                        active.last_anchor_host = first;
                        active.initial = Some(p.clone());
                        active.sidecar = active.sidecar.edit(|v| {
                            v["startPositionSec"] = json!(p.song_seconds);
                            v["anchors"] = json!(active.anchors);
                            v["timelineApproximate"] = active.approximate.into();
                        })?;
                        active.reservation.publish(&active.sidecar)?;
                        crate::diagnostics::info("voice-take", format!(
                            "placed · take {take_id} · first sample {first} ns · {:.1} ms wait · {:.3} s · {} Hz input, {} Hz output · latency input {} frames, output {} frames, graph {} frames · reported input latency {} frames · source {} · stable {} · input buffer {:?} · hardware clock {} · estimate {:?} · graph generation {} · discontinuity {} · fault {:?} · raw readiness {:.3} s · mapping start {:?} ns / {:?} s",
                            crate::diagnostics::elapsed_ms(first_sample_started), p.song_seconds, capture.rate,
                            p.sample_rate,
                            latency.input_frames, latency.output_frames, latency.graph_frames,
                            capture.input_latency, if capture.reported { "reported" } else { "unreported" }, capture.stable,
                            capture.input_buffer, capture.hardware, estimate, p.generation, p.discontinuity, p.fault,
                            raw.song_seconds, p.mapping_start_host_ns, p.mapping_start_song_seconds,
                        ));
                        return Ok(());
                    }
                    if p.paused || p.non_affine {
                        crate::diagnostics::event("voice-take", format!("initial trimmed placement fault · take {take_id} · paused {} · non-affine {} · input {} frames · output {} frames · graph {} frames",
                            p.paused, p.non_affine, latency.input_frames, latency.output_frames, latency.graph_frames), crate::diagnostics::Level::Warn);
                        return Err(invalid("Recording crossed transport boundary"));
                    }
                    // A fixed capture stamp may fall between two output
                    // callbacks. Keep its file cursor and let the next verified
                    // affine point recover the start, as on Electron.
                    let active = self.active.as_mut().unwrap();
                    if capture.rate != active.sidecar.sample_rate() as f64 {
                        return Err(invalid("Capture rate changed"));
                    }
                    active.first_host = first;
                    active.last_anchor_host = first;
                    active.approximate = true;
                    return Ok(());
                }
                wait(Duration::from_millis(50));
            }
            Err(invalid("First take sample unavailable"))
        })();
        if let Err(e) = placed {
            crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn, &format!(
                "first sample unavailable or placement failed · take {take_id} · {:.1} ms",
                crate::diagnostics::elapsed_ms(first_sample_started),
            ), &e);
            self.active.as_mut().unwrap().fault = true;
            let _ = self.stop(None);
            return Err(e);
        }
        Ok(())
    }
    /// Call at 250ms or faster while recording. Only fenced current transport
    /// facts may end a take; a history coverage miss by itself never does.
    pub fn poll(&mut self, transport: Option<&Transport>) -> Result<Option<StopResult>> {
        if self.has_finish_receipt() || self.active.as_ref().is_some_and(|take| take.fault && take.first_host == 0) {
            return self.stop(None).map(Some);
        }
        match self.sample(transport, false) {
            Ok(Some(note)) => self.stop(Some(note)).map(Some),
            Ok(None) => Ok(None),
            Err(error) => {
                if let Some(active) = &mut self.active {
                    if !active.fault {
                        crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn,
                            &format!("sampling failed · poll · take {}", active.sidecar.take_id()), &error);
                    }
                    active.fault = true;
                }
                // Keep the recovery sidecar/WAV even if finalization also fails.
                let _ = self.stop(None);
                Err(error)
            }
        }
    }
    fn sample(&mut self, transport: Option<&Transport>, force: bool) -> Result<Option<StopNote>> {
        let Some(active) = &self.active else {
            return Ok(None);
        };
        if active.finished.is_some() {
            return Ok(None);
        }
        if let Some(note) = transport.and_then(|t| boundary(&active.transport, t)) {
            return Ok(Some(note));
        }
        let generation = active.generation;
        let latency = active.latency;
        let initial = active.initial.clone();
        let lower_host = active.last_anchor_host;
        let first_host = active.first_host;
        let capture_rate = active.sidecar.sample_rate() as f64;
        let capture = self.capture(generation)?;
        if capture.rate != capture_rate || capture.gap_fault {
            let take = self.active.as_ref().unwrap().sidecar.take_id();
            crate::diagnostics::event("voice-take", format!("capture fault · take {take} · host {} · frame {:?} · overflow {} · regressions {} · {} Hz, initial {capture_rate} Hz",
                capture.last_host, capture.take_frame, capture.gap_overflow, capture.gap_regressions, capture.rate), crate::diagnostics::Level::Warn);
        }
        if capture.rate != capture_rate {
            return Err(invalid("Capture rate changed"));
        }
        if capture.gap_fault {
            return Err(invalid("Capture timestamps regressed"));
        }
        let host = capture.frame_host.unwrap_or(capture.last_host);
        let aligned = latency.aligned_host_ns(host)?;
        let trim = host - aligned;
        let p = self.recorded_presentation(aligned)?;
        let frame = if let Some(frame) = capture.take_frame {
            frame
        } else {
            if host < first_host {
                return Err(invalid("Regressing capture clock"));
            }
            ((host - first_host) as f64 * capture_rate / 1e9).round() as u64
        };
        let faulty = |p: &Presentation| {
            p.paused || p.non_affine || initial.as_ref().is_some_and(|i| p.fault_since(i))
        };
        if !p.found || (transport.is_some() && faulty(&p)) {
            let active = self.active.as_mut().unwrap();
            if !active.coverage_warned {
                active.coverage_warned = true;
                crate::diagnostics::event("voice-take", format!("timeline coverage missing · take {} · host {host} · frame {frame} · final {force} · keep recording · initial placement missing {}",
                    active.sidecar.take_id(), active.anchors.is_empty()), crate::diagnostics::Level::Warn);
            }
            if force || faulty(&p) {
                active.approximate = true;
            }
            return Ok(None);
        }
        if faulty(&p) {
            let active = self.active.as_ref().unwrap();
            crate::diagnostics::event("voice-take", format!("timeline end · take {} · host {host} · frame {frame} · final {force} · paused {} · non-affine {} · hardware clock {} · latency input/output/graph {}/{}/{} frames · initial discontinuity/fault {:?}",
                active.sidecar.take_id(), p.paused, p.non_affine, capture.hardware,
                latency.input_frames, latency.output_frames, latency.graph_frames,
                initial.as_ref().map(|point| (point.discontinuity, point.fault))), crate::diagnostics::Level::Warn);
            return Ok(Some(if p.paused {
                StopNote::Pause
            } else {
                StopNote::Seek
            }));
        }
        if self.active.as_ref().unwrap().anchors.is_empty() {
            let Some(start) = transport.zip(capture.take_frame).and_then(|(current, frame)| {
                self.active.as_ref().unwrap().inferred_start(current, frame, &p)
            }) else {
                return Ok(None);
            };
            let active = self.active.as_mut().unwrap();
            active.set_inferred_start(start, vec![
                Anchor { take_frame: 0, project_frame: (start * capture_rate).round() as u64 },
            ])?;
            active.reservation.publish(&active.sidecar)?;
        }
        // Walk back over each landed mapping, even several changes between
        // polls. Mapping-start timestamps are in the trimmed output clock.
        let mut seams = vec![];
        let mut epoch = p.clone();
        let mut upper = host.saturating_add(1);
        for count in 0..=64 {
            let Some(edge) = epoch
                .mapping_start_host_ns
                .and_then(|n| n.checked_add(trim))
            else {
                break;
            };
            if edge <= lower_host {
                break;
            }
            if count == 64 || edge >= upper {
                return Err(invalid("Invalid presentation seam"));
            }
            let song = epoch
                .mapping_start_song_seconds
                .ok_or_else(|| invalid("Missing presentation seam"))?;
            let seam_frame =
                frame as f64 + (edge as i128 - host as i128) as f64 * capture_rate / 1e9;
            if seam_frame < 0. || !seam_frame.is_finite() {
                return Err(invalid("Invalid take seam frame"));
            }
            seams.push((
                Anchor {
                    take_frame: seam_frame.round() as u64,
                    project_frame: (song * capture_rate).round() as u64,
                },
                epoch.rate,
                epoch.transpose,
            ));
            upper = edge;
            epoch = self.recorded_presentation(latency.aligned_host_ns(edge - 1)?)?;
            if !epoch.found || (transport.is_some() && faulty(&epoch)) {
                if force {
                    self.active.as_mut().unwrap().approximate = true;
                }
                return Ok(None);
            }
            if faulty(&epoch) {
                crate::diagnostics::event("voice-take", format!("timeline end · seam-history · take {} · host {host} · frame {frame} · edge {edge} · paused {} · non-affine {} · initial discontinuity/fault {:?}",
                    self.active.as_ref().unwrap().sidecar.take_id(), epoch.paused, epoch.non_affine,
                    initial.as_ref().map(|point| (point.discontinuity, point.fault))), crate::diagnostics::Level::Warn);
                return Ok(Some(if epoch.paused {
                    StopNote::Pause
                } else {
                    StopNote::Seek
                }));
            }
        }
        let active = self.active.as_mut().unwrap();
        active.approximate |= capture.take_frame.is_none();
        let had_seams = !seams.is_empty();
        for (anchor, tempo, transpose) in seams.into_iter().rev() {
            if !append_anchor(&mut active.anchors, anchor.clone())? {
                active.approximate = true;
            }
            if let Some(transpose) = transpose {
                let at = anchor.take_frame as f64 / capture_rate;
                active.sidecar = active.sidecar.edit(|v| {
                    let points = v["settings"].as_array_mut().unwrap();
                    if points.last().is_some_and(|p| {
                        p["tempo"].as_f64() == Some(tempo)
                            && p["transposeSemitones"].as_f64() == Some(transpose)
                    }) {
                        return;
                    }
                    if points.len() < sidecar::ANCHORS_MAX
                        && points.last().unwrap()["atSec"].as_f64().unwrap() < at
                    {
                        points
                            .push(json!({"atSec":at,"tempo":tempo,"transposeSemitones":transpose}));
                    }
                })?;
            }
        }
        if force
            || had_seams
            || active
                .anchors
                .last()
                .is_none_or(|a| frame.saturating_sub(a.take_frame) >= capture_rate as u64 * 2)
        {
            if !append_anchor(
                &mut active.anchors,
                Anchor {
                    take_frame: frame,
                    project_frame: (p.song_seconds * capture_rate).round() as u64,
                },
            )? && active.anchors.len() == sidecar::ANCHORS_MAX
            {
                active.approximate = true;
            }
            active.sidecar = active.sidecar.edit(|v| {
                v["anchors"] = json!(active.anchors);
                v["timelineApproximate"] = active.approximate.into();
            })?;
            // Finalization publishes the completed sidecar once. A provisional
            // refresh here would turn a publication failure into a timing fault.
            if !force {
                active.reservation.publish(&active.sidecar)?;
            }
        }
        active.last_anchor_host = host;
        active.last_rate = p.rate;
        // A missing seam cannot silently masquerade as an exact tempo map.
        if p.mapping_start_host_ns.is_none() && initial.as_ref().is_some_and(|i| i.rate != p.rate) {
            active.approximate = true;
        }
        active.initial = Some(p);
        Ok(None)
    }
    pub fn settings_changed(
        &mut self,
        tempo: f64,
        transpose: f64,
        transport: Option<&Transport>,
    ) -> Result<()> {
        if !(0.25..=4.).contains(&tempo) || !transpose.is_finite() || transpose.abs() > 24. {
            return Err(invalid("Invalid recording settings"));
        }
        self.poll(transport)?;
        let Some(active) = &mut self.active else {
            return Ok(());
        };
        if active.initial.as_ref().is_some_and(|p| p.fault.is_some()) {
            return Ok(());
        }
        active.approximate = true;
        let at = active
            .anchors
            .last()
            .map(|a| a.take_frame as f64 / active.sidecar.sample_rate() as f64)
            .unwrap_or(0.);
        active.sidecar = active.sidecar.edit(|v| {
            let points = v["settings"].as_array_mut().unwrap();
            if points
                .last()
                .is_some_and(|p| p["tempo"] == tempo && p["transposeSemitones"] == transpose)
            {
                return;
            }
            let next = json!({"atSec":at,"tempo":tempo,"transposeSemitones":transpose});
            if points.last().unwrap()["atSec"].as_f64().unwrap() >= at
                || points.len() == sidecar::ANCHORS_MAX
            {
                *points.last_mut().unwrap() = next;
            } else {
                points.push(next);
            }
        })?;
        active.reservation.publish(&active.sidecar)
    }
    pub fn monitoring_started(&mut self) -> Result<()> {
        if let Some(active) = &mut self.active {
            active.sidecar = active.sidecar.edit(|v| v["monitoring"] = true.into())?;
            active.reservation.publish(&active.sidecar)?;
        }
        Ok(())
    }
    pub(crate) fn sample_finished_start(
        &mut self,
        capture: &Value,
        transport: &Transport,
        playback_generation: u64,
        current: impl Fn() -> bool,
    ) -> Result<()> {
        let active = self.active.as_ref().unwrap();
        let receipt = active.finished.as_ref().unwrap();
        if transport != &active.transport || !active.playback_generations.contains(&playback_generation)
            || receipt["ok"] != true || receipt["deviceLost"] == true || receipt["gapOverflow"] == true
            || counter(receipt, "gapRegressions").unwrap_or(0) > 0
        {
            return Ok(());
        }
        let rate = active.sidecar.sample_rate() as f64;
        let first = active.first_host;
        let latency = active.latency;
        let frames = counter(receipt, "frames")?;
        let capture = Capture::parse(capture, active.generation)?;
        let Some((frame, host)) = capture.take_frame.zip(capture.frame_host) else {
            return Ok(());
        };
        if !current() || capture.rate != rate || capture.gap_fault || frame > frames || frames == 0
            || host < first
        {
            return Ok(());
        }
        let point = self.recorded_presentation(latency.aligned_host_ns(host)?)?;
        let active = self.active.as_mut().unwrap();
        if !current() {
            return Ok(());
        }
        if let Some(start) = active.inferred_start(transport, frame, &point) {
            let mut anchors = vec![Anchor { take_frame: 0, project_frame: (start * rate).round() as u64 }];
            append_anchor(&mut anchors, Anchor {
                take_frame: frame, project_frame: (point.song_seconds * rate).round() as u64,
            })?;
            active.set_inferred_start(start, anchors)?;
        }
        Ok(())
    }

    pub(crate) fn finish_writer(&mut self) -> Result<()> {
        let Some(active) = self.active.as_mut().filter(|take| take.finished.is_none()) else {
            return Ok(());
        };
        let take_id = active.sidecar.take_id();
        let last = active.anchors.last().map(|anchor| (anchor.take_frame, anchor.project_frame));
        let counters = active.initial.as_ref().map(|point| (point.discontinuity, point.fault));
        crate::diagnostics::info("voice-take", format!("stop requested · take {take_id} · reason {:?} · placement fault {} · last take/project frames {last:?} · initial discontinuity/fault {counters:?}", active.note, active.fault));
        self.client.call(Command::TakeFinish(active.generation))
            .and_then(|receipt| active.accept_finish_receipt(receipt))
            .inspect_err(|error| {
                crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn,
                    "finalize failed before a finish receipt", error);
            })
    }

    pub(crate) fn prepare_stop(&mut self, mut note: Option<StopNote>) {
        if note.is_none()
            && self
                .active
                .as_ref()
                .is_some_and(|a| a.finished.is_none() && a.initial.is_some() && !a.fault)
        {
            match self.sample(None, true) {
                Ok(boundary) => note = boundary,
                Err(error) => {
                    if let Some(active) = &mut self.active {
                        crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn,
                            &format!("sampling failed · final · take {}", active.sidecar.take_id()), &error);
                        active.fault = true;
                    }
                }
            }
        }
        if let Some(active) = self.active.as_mut() {
            active.note = active.note.or(note);
        }
    }

    pub fn stop(&mut self, note: Option<StopNote>) -> Result<StopResult> {
        self.prepare_stop(note);
        self.finish_writer()?;
        let Some(mut active) = self.active.take() else {
            return self
                .finalized
                .clone()
                .ok_or_else(|| invalid("No active take"));
        };
        let take_id = active.sidecar.take_id().to_owned();
        let result = (|| -> Result<StopResult> {
            let receipt = active.finished.as_ref().unwrap();
            let wav = store::wav_info(
                &active
                    .reservation
                    .dir()?
                    .join(format!("{}.wav", active.sidecar.take_id())),
            )?;
            let rate_changed = wav.rate != active.sidecar.sample_rate();
            if rate_changed {
                active.anchors.clear();
                active.fault = true;
            }
            active.anchors.retain(|a| a.take_frame <= wav.frames);
            // Only a continuous tail can be extended; transport boundaries keep
            // the last trustworthy anchor, as Electron does.
            if active.note.is_none() && !active.fault && !active.approximate {
                if let Some(last) = active.anchors.last() {
                    if wav.frames > last.take_frame {
                        let next = Anchor {
                            take_frame: wav.frames,
                            project_frame: last.project_frame
                                + ((wav.frames - last.take_frame) as f64 * active.last_rate).round()
                                    as u64,
                        };
                        if !append_anchor(&mut active.anchors, next)? {
                            active.approximate = true;
                        }
                    }
                }
            }
            let status = if receipt["deviceLost"] == true {
                "partial-device-lost"
            } else if receipt["ok"] != true
                || !wav.header_complete
                || active.fault
                || active.anchors.is_empty()
                || receipt["gapOverflow"] == true
                || counter(receipt, "gapRegressions").unwrap_or(0) > 0
            {
                "partial-error"
            } else {
                "complete"
            };
            let sidecar = active.sidecar.edit(|v| {
                v["status"] = status.into();
                v["durationSec"] = json!(wav.frames as f64 / wav.rate as f64);
                v["sampleRate"] = wav.rate.into();
                v["audio"]["byteSize"] = wav.bytes.into();
                if active.anchors.is_empty() {
                    v.as_object_mut().unwrap().remove("anchors");
                    v["latencySource"] = "measured-trim".into();
                } else {
                    v["anchors"] = json!(active.anchors);
                }
                v["timelineApproximate"] = active.approximate.into();
            })?;
            active.reservation.publish(&sidecar)?;
            crate::diagnostics::info("voice-take", format!(
                "finalized · take {take_id} · {status} · {:.3} s · {} Hz · {} frames · {} anchors",
                wav.frames as f64 / wav.rate as f64, wav.rate, wav.frames, active.anchors.len(),
            ));
            Ok(StopResult {
                take: sidecar,
                note: active.note,
            })
        })();
        match result {
            Ok(result) => {
                self.finalized = Some(result.clone());
                Ok(result)
            }
            Err(source) => {
                // The writer is closed. Give publication one retry without
                // another helper command, then release the recovery files.
                let retry_pending = !active.publication_attempted;
                crate::diagnostics::failure("voice-take", crate::diagnostics::Level::Warn, &format!(
                    "finalize failed · take {take_id} · retry pending {retry_pending}",
                ), &source);
                let error = TakePublicationError {
                    song: active.sidecar.song_id().into(),
                    take: active.sidecar.take_id().into(),
                    retry_pending,
                    source,
                };
                if retry_pending {
                    active.publication_attempted = true;
                    self.active = Some(active);
                }
                Err(error.into())
            }
        }
    }
    pub fn cancel(&mut self) -> Result<()> {
        if let Some(active) = &self.active {
            if active.finished.is_some() {
                return Err(invalid("Take is finalizing"));
            }
            require_ok(&self.client.call(Command::TakeCancel(active.generation))?)?;
            active.reservation.cancel_files()?;
        }
        self.active = None;
        self.finalized = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use protocol::{Reply, Ticket};
    use std::{collections::VecDeque, fs};
    #[derive(Default)]
    struct Fake {
        commands: Vec<Command>,
        coverage: VecDeque<bool>,
        output_latency: f64,
        generation: u64,
        taking: bool,
        dir: std::path::PathBuf,
        take: String,
        stale: bool,
        fault: u64,
        cursor: Option<(u64, u64)>,
        omit_take_frame: bool,
        presentations: std::collections::HashMap<u64, Value>,
        presentation_queue: VecDeque<Value>,
    }
    impl Helper for Fake {
        fn exchange(&mut self, ticket: Ticket, command: &Command) -> Result<Reply> {
            self.commands.push(command.clone());
            let body = match command {
                Command::CaptureBegin { generation, .. } => {
                    self.generation = *generation;
                    json!({"ok":true,"generation":generation})
                }
                Command::CaptureStats => {
                    let (host, frame) = self.cursor.unwrap_or((2_005_000_000, 240));
                    json!({"ownershipGeneration":self.generation,"sampleRate":48000,"lastSampleHostNs":"2000000000",
                    "inputLatencyFrames":480,"inputLatencySource":"reported","inputLatencyStable":true,"firstSampleCaptured":self.taking,
                    "firstSampleHostNs":"2000000000","firstSampleQuality":"hardware","takeFrame":(!self.omit_take_frame).then_some(frame),"takeFrameHostNs":host.to_string()})
                }
                Command::Presentation(host) => {
                    self.presentation_queue.pop_front().or_else(|| self.presentations.get(host).cloned()).unwrap_or_else(|| json!({"found":self.coverage.pop_front().unwrap_or(true),"generation":7,"sampleRate":48000,
                    "songSeconds":*host as f64 / 1e9,"rate":1,"outputLatencyFrames":self.output_latency,"graphLatencyFrames":0,
                    "discontinuitySerial":self.fault,"faultSerial":self.fault}))
                }
                Command::TakeStart { dir, take_id, .. } => {
                    self.taking = true;
                    self.dir = dir.clone();
                    self.take = take_id.clone();
                    fs::write(
                        dir.join(format!("{take_id}.wav")),
                        include_bytes!("../../tests/fixtures/voice-takes/orphan.wav"),
                    )?;
                    json!({"ok":true})
                }
                Command::TakeFinish(_) => {
                    self.taking = false;
                    json!({"ok":true,"generation":self.generation,"frames":480,"sampleRate":48000,"gapRegressions":0})
                }
                Command::TakeCancel(_) => { self.taking = false; json!({"ok":true}) },
                _ => json!({"ok":true}),
            };
            Ok(Reply {
                ticket: Ticket {
                    epoch: if self.stale {
                        ticket.epoch - 1
                    } else {
                        ticket.epoch
                    },
                    serial: ticket.serial,
                },
                body,
            })
        }
    }
    fn request() -> StartRequest {
        StartRequest {
            song_id: "song".into(),
            song_title: "歌 🎵".into(),
            song_artist: "Певица".into(),
            device_name: "Mic".into(),
            channel: 0,
            tempo: 1.,
            transpose_semitones: 0.,
            playback_generation: 7,
            transport: playing(),
            monitoring: false,
        }
    }
    fn playing() -> Transport {
        Transport {
            state: "playing".into(),
            seek_count: 0,
            loop_count: 0,
        }
    }
    fn service() -> (Service<Fake>, std::path::PathBuf) {
        let root = store::tests::scratch();
        let store = Store::new(&root).unwrap();
        let mut service = Service::new(
            Fake {
                output_latency: 480.,
                ..Default::default()
            },
            3,
            store,
        );
        service.arm("mic", 0).unwrap();
        (service, root)
    }
    #[test]
    fn writer_waits_for_raw_and_trimmed_coverage() {
        let (mut service, root) = service();
        service.helper_mut().coverage = VecDeque::from([false, true, false, true, true, true]);
        let mut waits = vec![];
        service
            .start(request(), "take", &mut |d| waits.push(d))
            .unwrap();
        assert_eq!(waits, vec![Duration::from_millis(25); 2]);
        let calls = &service.helper().commands;
        let start = calls
            .iter()
            .position(|c| matches!(c, Command::TakeStart { .. }))
            .unwrap();
        assert_eq!(
            calls[..start]
                .iter()
                .filter(|c| matches!(c, Command::Presentation(_)))
                .count(),
            5
        );
        assert!(calls[..start].contains(&Command::Presentation(1_980_000_000)));
        let result = service.stop(None).unwrap();
        assert!((result.take.value()["startPositionSec"].as_f64().unwrap() - 1.98).abs() < 0.001);
        drop(service);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn recording_waits_out_retired_presentation_after_a_lane_or_key_swap() {
        let (mut service, root) = service();
        service.helper_mut().presentation_queue.push_back(json!({
            "found": true, "generation": 6, "latestGeneration": 7,
            "sampleRate": 48000, "songSeconds": 1.99, "rate": 1
        }));
        let mut waits = Vec::new();
        service.start(request(), "take", &mut |wait| waits.push(wait)).unwrap();
        assert_eq!(waits, [Duration::from_millis(25)]);
        let result = service.stop(None).unwrap();
        assert_eq!(result.take.anchors().unwrap().unwrap()[0].project_frame, 95_040);
        drop(service);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn readiness_timeout_and_old_coverage_never_open_writer() {
        let (mut service, root) = service();
        service.helper_mut().output_latency = 0.;
        service.helper_mut().coverage = [true, true]
            .into_iter()
            .chain(std::iter::repeat_n(false, 80))
            .collect();
        assert!(service.start(request(), "take", &mut |_| {}).is_err());
        assert!(
            !service
                .helper()
                .commands
                .iter()
                .any(|c| matches!(c, Command::TakeStart { .. }))
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn first_sample_history_hole_recovers_only_on_a_steady_affine_clock() {
        let (mut service, root) = service();
        service.helper_mut().coverage = [true, true, false].into();
        service.start(request(), "take", &mut |_| {}).unwrap();
        assert!(service.active.as_ref().unwrap().anchors.is_empty());
        let host = 1_985_000_000;
        service.helper_mut().presentations.insert(host, json!({
            "found":true, "generation":7, "sampleRate":48000, "songSeconds":1.985, "rate":1,
            "faultSerial":0, "discontinuitySerial":0, "mappingStartHostNs":"1900000000",
            "mappingStartSongSeconds":1.9
        }));
        assert!(service.poll(Some(&playing())).unwrap().is_none());
        let take = service.stop(None).unwrap().take;
        assert_eq!(take.value()["status"], "complete");
        assert_eq!(take.value()["timelineApproximate"], true);
        assert_eq!(take.anchors().unwrap().unwrap()[0].project_frame, 95_040);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn first_sample_history_hole_stays_unplaced_without_complete_evidence() {
        let early_edge = Some("1900000000");
        let cases = [
            ("missing live transport", None, false, early_edge, 1.985),
            ("changed transport", Some(Transport { state: "pre-roll".into(), ..playing() }), false, early_edge, 1.985),
            ("estimated file cursor", Some(playing()), true, early_edge, 1.985),
            ("missing mapping edge", Some(playing()), false, None, 1.985),
            ("mapping starts after first sample", Some(playing()), false, Some("1984000000"), 1.985),
            ("negative extrapolated placement", Some(playing()), false, early_edge, 0.001),
        ];
        let mut rejected_guards = Vec::new();
        for (case, transport, omit_take_frame, edge, song_seconds) in cases {
            let (mut service, root) = service();
            service.helper_mut().coverage = [true, true, false].into();
            service.start(request(), "take", &mut |_| {}).unwrap();
            assert!(service.active.as_ref().unwrap().anchors.is_empty());
            service.helper_mut().omit_take_frame = omit_take_frame;
            service.helper_mut().presentations.insert(1_985_000_000, json!({
                "found":true, "generation":7, "sampleRate":48000, "songSeconds":song_seconds, "rate":1,
                "faultSerial":0, "discontinuitySerial":0, "mappingStartHostNs":edge,
                "mappingStartSongSeconds":1.9
            }));
            let result = service.sample(transport.as_ref(), false);
            let anchors = &service.active.as_ref().unwrap().anchors;
            if !matches!(result, Ok(None)) || !anchors.is_empty() {
                rejected_guards.push(format!("{case}: {result:?}, anchors {anchors:?}"));
            }
            service.cancel().unwrap();
            fs::remove_dir_all(root).unwrap();
        }
        assert!(rejected_guards.is_empty(), "History hole was not left unplaced: {rejected_guards:?}");
    }

    #[test]
    fn transport_boundaries_finish_once_with_main_notes() {
        for (state, seek, loops, expected) in [
            ("playing", 1, 0, StopNote::Seek),
            ("playing", 0, 1, StopNote::Seek),
            ("paused", 0, 0, StopNote::Pause),
            ("stopped", 0, 0, StopNote::Pause),
            ("completed", 0, 0, StopNote::SongEnd),
        ] {
            let (mut service, root) = service();
            service.start(request(), "take", &mut |_| {}).unwrap();
            let result = service
                .poll(Some(&Transport {
                    state: state.into(),
                    seek_count: seek,
                    loop_count: loops,
                }))
                .unwrap()
                .unwrap();
            assert_eq!(result.note, Some(expected));
            assert_eq!(result.take.value()["status"], "complete");
            assert!(!service.recording());
            assert_eq!(service.stop(None).unwrap().note, Some(expected));
            assert_eq!(
                service
                    .helper()
                    .commands
                    .iter()
                    .filter(|c| matches!(c, Command::TakeFinish(_)))
                    .count(),
                1
            );
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn capture_generation_is_monotonic_and_old_replies_cannot_arm() {
        assert!(next_generation().unwrap() < next_generation().unwrap());
        let (mut service, root) = service();
        service.disarm().unwrap();
        service.helper_mut().stale = true;
        assert!(service.arm("mic", 0).is_err());
        assert!(service.capture_generation().is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn walks_every_landed_rate_and_key_seam_between_polls() {
        let (mut service, root) = service();
        service.start(request(), "take", &mut |_| {}).unwrap();
        let mapping = |song, rate, edge: u64, edge_song, transpose| {
            json!({"found":true,"generation":7,"sampleRate":48000,
            "songSeconds":song,"rate":rate,"outputLatencyFrames":480,"graphLatencyFrames":0,"faultSerial":0,"discontinuitySerial":1,
            "mappingStartHostNs":edge.to_string(),"mappingStartSongSeconds":edge_song,"transposeSemitones":transpose})
        };
        service.helper_mut().cursor = Some((2_300_000_000, 14400));
        service
            .helper_mut()
            .presentations
            .insert(2_280_000_000, mapping(2.31, 2., 2_200_000_000, 2.15, 4.));
        service
            .helper_mut()
            .presentations
            .insert(2_199_999_999, mapping(2.15, 0.5, 2_100_000_000, 2.1, 3.));
        service
            .helper_mut()
            .presentations
            .insert(2_099_999_999, mapping(2.1, 1., 1, 0., 0.));
        assert!(service.poll(Some(&playing())).unwrap().is_none());
        let active = service.active.as_ref().unwrap();
        assert_eq!(
            active.anchors,
            vec![
                Anchor {
                    take_frame: 0,
                    project_frame: 95040
                },
                Anchor {
                    take_frame: 5760,
                    project_frame: 100800
                },
                Anchor {
                    take_frame: 10560,
                    project_frame: 103200
                },
                Anchor {
                    take_frame: 14400,
                    project_frame: 110880
                }
            ]
        );
        assert_eq!(
            active.sidecar.value()["settings"].as_array().unwrap().len(),
            3
        );
        assert_eq!(active.sidecar.value()["settings"][1]["atSec"], json!(0.12));
        assert_eq!(
            active.sidecar.value()["settings"][2]["transposeSemitones"],
            json!(4.)
        );
        service.cancel().unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn history_miss_keeps_take_and_failed_publication_keeps_fence_for_retry() {
        let (mut service, root) = service();
        service.start(request(), "take", &mut |_| {}).unwrap();
        service.helper_mut().coverage.push_back(false);
        assert!(service.poll(Some(&playing())).unwrap().is_none());
        assert!(service.recording());
        let sidepath = service
            .active
            .as_ref()
            .unwrap()
            .reservation
            .dir()
            .unwrap()
            .join("take.json");
        fs::remove_file(&sidepath).unwrap();
        fs::create_dir(&sidepath).unwrap();
        assert!(service.stop(None).is_err());
        assert!(service.recording());
        assert!(service.store.list("song").unwrap().is_empty());
        fs::remove_dir(&sidepath).unwrap();
        let result = service.stop(None).unwrap();
        assert_eq!(result.take.value()["status"], "complete");
        assert_eq!(
            service
                .helper()
                .commands
                .iter()
                .filter(|c| matches!(c, Command::TakeFinish(_)))
                .count(),
            1
        );
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn helper_loss_releases_fence_and_keeps_recovery_sidecar_and_audio() {
        let (mut service, root) = service();
        service.start(request(), "take", &mut |_| {}).unwrap();
        assert!(service.store.list("song").unwrap().is_empty());
        service.helper_lost();
        let takes = service.store.list("song").unwrap();
        assert_eq!(takes.len(), 1);
        assert_eq!(takes[0].status, "recovered");
        assert_eq!(takes[0].duration_sec, 0.01);
        assert_eq!(takes[0].effects, sidecar::default_effects());
        assert!(!service.recording());
        assert!(service.capture_generation().is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn cancel_preserves_files_on_unaccepted_reply_then_removes_them_and_keeps_arm() {
        let (mut service, root) = service();
        service.start(request(), "take", &mut |_| {}).unwrap();
        let generation = service.capture_generation();
        let dir = service.store.song_dir("song", false).unwrap();
        service.helper_mut().stale = true;
        assert!(service.cancel().is_err());
        assert!(service.recording());
        assert!(dir.join("take.wav").is_file());
        assert!(dir.join("take.json").is_file());
        assert!(service.store.list("song").unwrap().is_empty());
        service.helper_mut().stale = false;
        service.cancel().unwrap();
        service.cancel().unwrap();
        assert!(!service.recording());
        assert_eq!(service.capture_generation(), generation);
        assert!(!dir.join("take.wav").exists());
        assert!(!dir.join("take.json").exists());
        assert!(service.store.list("song").unwrap().is_empty());
        assert!(service.stop(None).is_err());
        assert_eq!(
            service
                .helper()
                .commands
                .iter()
                .filter(|c| matches!(c, Command::TakeCancel(_)))
                .count(),
            2
        );
        fs::remove_dir_all(root).unwrap();
    }
}
