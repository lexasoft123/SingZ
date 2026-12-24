//! Live voice monitoring: Speaker, level, delay pill and typed reasons (ADR 0019, WP5).
//!
//! The Rust twin of the desktop's monitor controller (`src/main/voice-monitor.ts` for the
//! state machine, `VoiceStrip.tsx` / `voice-format.ts` for the words). Monitoring goes
//! through the audio helper's common mixer: `monitor-begin` joins the output the song is
//! already playing on, so turning it on never parks or reopens playback, and a level change
//! is a `monitor-gain` on the same generation.
//!
//! Nothing here touches GPUI or the helper. [`Model`] is a plain state machine: it hands out
//! at most one voice command at a time (`next`), takes the helper's reply back (`complete`)
//! and says what to draw (`View`). The host (Settings today, a voice strip tomorrow) sends
//! the commands on the integration actor and polls the replies off the UI thread.
use crate::audio_buffer;
use crate::i18n::{t, tv};
use crate::voice::protocol::Command;
use serde_json::Value;

pub const GAIN_MIN_DB: f64 = -60.;
/// The slider's range is the desktop's (`src/shared/voice-monitor-gain.ts`) and the helper's.
pub const GAIN_MAX_DB: f64 = 36.;
/// Above this level the line "High gain: feedback risk" shows (the desktop's `VOICE_MONITOR_GAIN_HIGH_DB`).
pub const GAIN_HIGH_DB: f64 = 12.;
/// First-use level: -12 dB was too quiet for a typical microphone and interface gain.
pub const GAIN_DEFAULT_DB: f64 = -6.;
/// A buffer at or above this is what makes the monitor noticeably late.
pub const LARGE_BUFFER_FRAMES: u32 = 256;

pub fn clamp_gain(db: f64) -> f64 {
    if db.is_finite() { db.clamp(GAIN_MIN_DB, GAIN_MAX_DB) } else { GAIN_DEFAULT_DB }
}

/// Why monitoring is unavailable or stopped. Typed: the helper's `error` and `detail` text can
/// carry device names and paths, so only these reach the screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    RouteLatency,
    RouteBluetooth,
    RouteFeedback,
    RouteWireless,
    NoInput,
    Permission,
    Platform,
    DeviceLost,
    Error,
}

impl Reason {
    /// Every typed reason, for the locale fit check.
    #[cfg(feature = "ui-tests")]
    pub const ALL: [Reason; 9] = [
        Self::RouteLatency, Self::RouteBluetooth, Self::RouteFeedback, Self::RouteWireless, Self::NoInput,
        Self::Permission, Self::Platform, Self::DeviceLost, Self::Error,
    ];
    /// Any token the helper sends that is not in the list is a plain `Error`.
    pub fn parse(token: &str) -> Self {
        match token {
            "route-latency" => Self::RouteLatency,
            "route-bluetooth" => Self::RouteBluetooth,
            "route-feedback" => Self::RouteFeedback,
            "route-wireless" => Self::RouteWireless,
            "no-input" => Self::NoInput,
            "permission" => Self::Permission,
            "platform" => Self::Platform,
            "device-lost" => Self::DeviceLost,
            _ => Self::Error,
        }
    }
    pub fn token(self) -> &'static str {
        match self {
            Self::RouteLatency => "route-latency",
            Self::RouteBluetooth => "route-bluetooth",
            Self::RouteFeedback => "route-feedback",
            Self::RouteWireless => "route-wireless",
            Self::NoInput => "no-input",
            Self::Permission => "permission",
            Self::Platform => "platform",
            Self::DeviceLost => "device-lost",
            Self::Error => "error",
        }
    }
    pub fn key(self) -> &'static str {
        match self {
            Self::RouteLatency => "player.voice.monReasonLatency",
            Self::RouteBluetooth => "player.voice.monReasonBluetooth",
            Self::RouteFeedback => "player.voice.monReasonFeedback",
            Self::RouteWireless => "player.voice.monReasonWireless",
            Self::NoInput => "player.voice.monReasonNoInput",
            Self::Permission => "player.voice.monReasonPermission",
            Self::Platform => "player.voice.monReasonPlatform",
            Self::DeviceLost => "player.voice.monReasonDeviceLost",
            Self::Error => "player.voice.monReasonError",
        }
    }
    pub fn text(self) -> String {
        t(self.key())
    }
    /// The reason belongs to the last attempt, not to the route: the singer may try again.
    pub fn retryable(self) -> bool {
        matches!(self, Self::DeviceLost | Self::Error)
    }
}

/// Native notes with a localized string: an explicit allowlist, never rendered raw.
const KNOWN_WARNINGS: [(&str, &str); 3] = [
    ("route-feedback-risk", "player.voice.monFeedbackRisk"),
    ("Audio buffer changed externally; saved size was not restored", "player.voice.monitorWarningBufferChanged"),
    ("Virtual or unclassified route: latency is estimated", "player.voice.monitorWarningVirtualRoute"),
];

/// One note as a sentence. A feedback risk reads as itself; the other known notes ride in
/// "Monitoring note: {text}"; anything else is the generic note.
pub fn warning_text(warning: &str) -> String {
    match KNOWN_WARNINGS.iter().find(|(token, _)| *token == warning) {
        Some((token, key)) if *token == "route-feedback-risk" => t(key),
        Some((_, key)) => tv("player.voice.monitorWarning", &[("text", t(key))]),
        None => t("player.voice.monitorWarningGeneric"),
    }
}

/// The round trip the helper reports, always an estimate (nothing measures it against a loopback).
#[derive(Clone, Debug, PartialEq)]
pub struct Latency {
    pub round_trip_ms: f64,
    pub round_trip_frames: f64,
    pub buffer_frames: u32,
    /// Over the 10 ms same-device budget.
    pub delayed: bool,
}

impl Latency {
    pub fn parse(value: &Value) -> Option<Self> {
        let number = |key: &str| value[key].as_f64().filter(|n| n.is_finite() && *n >= 0.);
        let ms = number("roundTripMs")?;
        // A status before the route settles reports zeros: no pill until there is a number.
        (ms > 0.).then(|| Self {
            round_trip_ms: ms,
            round_trip_frames: number("roundTripFrames").unwrap_or(0.),
            buffer_frames: number("bufferFrames").map_or(0, |n| n as u32),
            delayed: value["delayed"] == true,
        })
    }
    /// "12 ms".
    pub fn badge(&self) -> String {
        tv("player.voice.monitorBadge", &[("ms", format!("{}", self.round_trip_ms.round() as i64))])
    }
    /// The round trip in ms and frames plus the buffer, then only the causes really present.
    pub fn tip(&self, input_name: Option<&str>, output_name: Option<&str>) -> String {
        let mut parts = vec![tv(
            "player.voice.monitorBadgeEstimated",
            &[
                ("ms", format!("{}", self.round_trip_ms.round() as i64)),
                ("frames", format!("{}", self.round_trip_frames.round() as i64)),
                ("buffer", self.buffer_frames.to_string()),
            ],
        )];
        if self.delayed {
            let (a, b) = (input_name.map(str::trim).unwrap_or(""), output_name.map(str::trim).unwrap_or(""));
            if !a.is_empty() && !b.is_empty() && a != b {
                parts.push(t("player.voice.monitorBadgeDifferentDevicesTip"));
            }
            if self.buffer_frames >= LARGE_BUFFER_FRAMES {
                parts.push(t("player.voice.monitorBadgeLargeBufferTip"));
            }
        }
        parts.join(". ")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Availability {
    /// Not asked yet.
    Unknown,
    Available,
    Unavailable(Reason),
}

/// The input being monitored. An empty uid is never sent: the host resolves the default first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    pub uid: String,
    pub channel: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Probe,
    Begin,
    End,
    Gain,
    Status,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Want {
    Nothing,
    On,
    Off,
}

/// A helper failure that only means "ask again": the song changed under the request or the
/// actor was busy. It never turns the monitor off.
fn transient(error: &str) -> bool {
    error.contains("Voice song changed") || error.contains("Native audio is busy")
}

#[derive(Debug)]
pub struct Model {
    supported: bool,
    route: Option<Route>,
    availability: Availability,
    on: bool,
    generation: u64,
    gain_db: f64,
    sent_gain: bool,
    latency: Option<Latency>,
    warnings: Vec<String>,
    want: Want,
    probe: bool,
    status: bool,
    inflight: Option<(u64, Op)>,
    serial: u64,
    retries: u8,
    end_attempts: u8,
    hint: bool,
    hint_spent: bool,
    announcement: Option<bool>,
}

impl Model {
    pub fn new(supported: bool, gain_db: f64) -> Self {
        Self {
            supported,
            route: None,
            availability: if supported { Availability::Unknown } else { Availability::Unavailable(Reason::Platform) },
            on: false,
            generation: 0,
            gain_db: clamp_gain(gain_db),
            sent_gain: true,
            latency: None,
            warnings: vec![],
            want: Want::Nothing,
            probe: false,
            status: false,
            inflight: None,
            serial: 0,
            retries: 0,
            end_attempts: 0,
            hint: false,
            hint_spent: false,
            announcement: None,
        }
    }

    pub fn supported(&self) -> bool {
        self.supported
    }
    pub fn on(&self) -> bool {
        self.on
    }
    pub fn availability(&self) -> &Availability {
        &self.availability
    }
    pub fn gain_db(&self) -> f64 {
        self.gain_db
    }
    pub fn latency(&self) -> Option<&Latency> {
        self.latency.as_ref()
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    /// A command is in flight or wanted: the host keeps polling replies.
    #[cfg(feature = "ui-tests")]
    pub fn fixture_on(&mut self) {
        self.on = true;
        self.gain_db = 20.;
        self.availability = Availability::Available;
        self.latency = Some(Latency { round_trip_ms: 123., round_trip_frames: 5904., buffer_frames: 512, delayed: true });
        self.warnings = KNOWN_WARNINGS.iter().map(|(token, _)| (*token).to_owned()).collect();
        self.hint = true;
    }
    #[cfg(feature = "ui-tests")]
    pub fn fixture_reason(&mut self, reason: Reason) {
        self.availability = Availability::Unavailable(reason);
    }
    /// The saved level, read at start: before anything has been sent.
    pub fn set_gain_loaded(&mut self, db: f64) {
        if !self.on && self.sent_gain {
            self.gain_db = clamp_gain(db);
        }
    }
    pub fn warnings_len(&self) -> usize {
        self.warnings.len()
    }
    pub fn is_status(&self, serial: u64) -> bool {
        self.inflight == Some((serial, Op::Status))
    }
    pub fn needs_poll(&self) -> bool {
        self.inflight.is_some() || self.on || self.want != Want::Nothing
    }
    /// Turning on is requested or in flight.
    pub fn starting(&self) -> bool {
        !self.on && (self.want == Want::On || self.inflight.is_some_and(|(_, op)| op == Op::Begin))
    }
    pub fn stopping(&self) -> bool {
        self.want == Want::Off || self.inflight.is_some_and(|(_, op)| op == Op::End)
    }
    /// `Some(true)` after monitoring came on, `Some(false)` after it went off: spoken once.
    pub fn take_announcement(&mut self) -> Option<bool> {
        self.announcement.take()
    }

    /// The input the Speaker would monitor, or none. A changed route stops a running monitor.
    pub fn set_route(&mut self, route: Option<Route>) {
        if self.route == route && self.availability != Availability::Unknown {
            return;
        }
        let was_running = self.on || self.starting();
        self.route = route;
        if was_running {
            self.want = Want::Off;
        }
        self.probe = self.supported;
        if self.route.is_none() && self.supported && !self.on {
            self.availability = Availability::Unavailable(Reason::NoInput);
        } else if matches!(self.availability, Availability::Unavailable(Reason::NoInput)) && self.route.is_some() {
            self.availability = Availability::Unknown;
        }
    }
    /// Ask the helper again whether this route can be monitored (device list or output changed).
    pub fn reprobe(&mut self) {
        self.probe = self.supported;
    }

    pub fn can_toggle(&self) -> bool {
        self.supported
            && (self.on
                || self.starting()
                || matches!(&self.availability, Availability::Available | Availability::Unknown)
                || matches!(&self.availability, Availability::Unavailable(reason) if reason.retryable()))
            && (self.route.is_some() || self.on)
    }
    /// The Speaker was pressed. Returns whether it did anything.
    pub fn toggle(&mut self) -> bool {
        if !self.can_toggle() {
            return false;
        }
        self.want = if self.on || self.starting() { Want::Off } else { Want::On };
        self.retries = 0;
        true
    }
    /// The level slider moved. The latest value wins; a run of moves is one `monitor-gain`.
    pub fn set_gain(&mut self, db: f64) {
        let db = clamp_gain(db);
        if (db - self.gain_db).abs() < f64::EPSILON {
            return;
        }
        self.gain_db = db;
        self.sent_gain = false;
    }
    /// The audio helper stopped answering: monitoring is shown off and says why. Returns the
    /// generation to release with a best-effort `monitor-end`, so a helper that is only slow can
    /// never keep the microphone audible while the app says it is off.
    pub fn helper_lost(&mut self) -> Option<u64> {
        let was_on = self.on || self.starting();
        let held = (was_on || self.generation != 0 && self.inflight.is_some_and(|(_, op)| op == Op::Begin)).then_some(self.generation);
        self.on = false;
        self.latency = None;
        self.warnings.clear();
        self.want = Want::Nothing;
        self.status = false;
        self.inflight = None;
        self.sent_gain = true;
        self.hint = false;
        // The reason stays visible until the route or the device list is asked about again.
        if self.supported {
            self.availability = Availability::Unavailable(Reason::Error);
        }
        if was_on {
            self.announcement = Some(false);
        }
        held
    }
    /// The status poll is due (about twice a second while monitoring).
    pub fn poll_due(&mut self) {
        self.status = self.on;
    }

    /// The next command to send, if one is wanted and none is in flight. Priority: stop, start,
    /// level, availability, status.
    pub fn next(&mut self) -> Option<(u64, Command)> {
        if self.inflight.is_some() || !self.supported {
            return None;
        }
        let (op, command) = if self.want == Want::Off && self.on {
            (Op::End, Command::MonitorEnd(self.generation))
        } else if self.want == Want::Off {
            self.want = Want::Nothing;
            return None;
        } else if self.want == Want::On && !self.on {
            let Some(route) = self.route.clone() else {
                self.want = Want::Nothing;
                self.availability = Availability::Unavailable(Reason::NoInput);
                return None;
            };
            let generation = match crate::voice::next_generation() {
                Ok(generation) => generation,
                Err(_) => {
                    self.want = Want::Nothing;
                    self.availability = Availability::Unavailable(Reason::Error);
                    return None;
                }
            };
            self.generation = generation;
            // The level rides on the begin; a move after this point is a new `monitor-gain`.
            self.sent_gain = true;
            (Op::Begin, Command::MonitorBegin { generation, uid: route.uid, channel: route.channel, gain_db: self.gain_db })
        } else if self.on && !self.sent_gain {
            self.sent_gain = true;
            (Op::Gain, Command::MonitorGain(self.gain_db))
        } else if self.probe && !self.on {
            let Some(route) = self.route.clone() else {
                self.probe = false;
                return None;
            };
            self.probe = false;
            (Op::Probe, Command::MonitorAvailability { uid: route.uid, channel: route.channel })
        } else if self.status && self.on {
            self.status = false;
            (Op::Status, Command::MonitorStatus)
        } else {
            return None;
        };
        self.serial += 1;
        self.inflight = Some((self.serial, op));
        Some((self.serial, command))
    }

    fn off(&mut self, reason: Option<Reason>) {
        let was_on = self.on;
        self.on = false;
        self.latency = None;
        self.warnings.clear();
        self.status = false;
        self.sent_gain = true;
        self.want = Want::Nothing;
        self.end_attempts = 0;
        if self.hint {
            self.hint = false;
            self.hint_spent = true;
        }
        if let Some(reason) = reason {
            self.availability = Availability::Unavailable(reason);
        }
        if was_on {
            self.announcement = Some(false);
        }
    }
    fn adopt_status(&mut self, reply: &Value) {
        if let Some(gain) = reply["gainDb"].as_f64().filter(|g| g.is_finite()).filter(|_| self.sent_gain) {
            // The helper may start a risky route quieter than asked: show what is applied, unless
            // the slider has moved on since the request went out (that move is still to be sent).
            self.gain_db = clamp_gain(gain);
        }
        if let Some(latency) = Latency::parse(&reply["latency"]) {
            self.latency = Some(latency);
        }
        self.warnings = reply["warnings"]
            .as_array()
            .map(|notes| notes.iter().filter_map(|n| n.as_str()).take(8).map(str::to_owned).collect())
            .unwrap_or_default();
    }

    /// The reply (or failure) of the command `serial`. A reply for an older command, or one the
    /// helper restart orphaned, is ignored.
    pub fn complete(&mut self, serial: u64, outcome: Result<Value, String>) {
        let Some((current, op)) = self.inflight else { return };
        if current != serial {
            return;
        }
        self.inflight = None;
        let ok = outcome.as_ref().is_ok_and(|reply| reply["ok"] == true);
        let reason = |reply: &Value| Reason::parse(reply["reason"].as_str().unwrap_or(""));
        match (op, outcome) {
            (Op::Probe, Ok(reply)) if ok => {
                self.availability = if reply["available"] == true { Availability::Available } else { Availability::Unavailable(reason(&reply)) };
            }
            (Op::Probe, Ok(reply)) => self.availability = Availability::Unavailable(reason(&reply)),
            (Op::Probe, Err(error)) => {
                if transient(&error) && self.retries < 2 {
                    self.retries += 1;
                    self.probe = true;
                } else {
                    self.availability = Availability::Unavailable(Reason::Error);
                }
            }
            (Op::Begin, Ok(reply)) if ok => {
                self.on = true;
                self.retries = 0;
                self.availability = Availability::Available;
                self.adopt_status(&reply);
                self.hint = !self.hint_spent;
                self.announcement = Some(true);
                self.status = false;
                if self.want == Want::On {
                    self.want = Want::Nothing;
                }
            }
            (Op::Begin, Ok(reply)) => {
                self.want = Want::Nothing;
                self.availability = Availability::Unavailable(reason(&reply));
            }
            (Op::Begin, Err(error)) => {
                if transient(&error) && self.retries < 2 {
                    self.retries += 1;
                } else {
                    self.want = Want::Nothing;
                    self.availability = Availability::Unavailable(Reason::Error);
                }
            }
            (Op::End, Ok(_)) => self.off(None),
            (Op::End, Err(_)) => {
                // Unknown ownership is never assumed released: ask again, then give up loudly.
                self.end_attempts += 1;
                if self.end_attempts >= 3 {
                    self.off(Some(Reason::Error));
                }
            }
            (Op::Gain, Ok(reply)) if ok => {
                // Show what the helper applied, unless the slider has already moved on.
                if self.sent_gain {
                    if let Some(gain) = reply["gainDb"].as_f64().filter(|g| g.is_finite()) {
                        self.gain_db = clamp_gain(gain);
                    }
                }
            }
            (Op::Gain, Ok(_)) => {
                // The helper refused a level change on a monitor it cannot tell us about: close it.
                self.want = Want::Off;
                self.availability = Availability::Unavailable(Reason::Error);
            }
            (Op::Gain, Err(error)) => {
                if transient(&error) {
                    self.sent_gain = false;
                } else {
                    self.want = Want::Off;
                    self.availability = Availability::Unavailable(Reason::Error);
                }
            }
            (Op::Status, Ok(reply)) => {
                if reply["ok"] == true && reply["running"] == true && reply["lost"] != true {
                    self.adopt_status(&reply);
                } else {
                    let why = match reply["reason"].as_str().filter(|r| !r.is_empty()) {
                        Some(token) => Reason::parse(token),
                        None if reply["lost"] == true => Reason::DeviceLost,
                        None => Reason::Error,
                    };
                    self.off(Some(why));
                }
            }
            (Op::Status, Err(_)) => {}
        }
    }

    /// Everything the host draws, in words.
    /// VoiceTrackSettings.tsx routeLine: why the monitor is unavailable, else the one common output,
    /// else the route with its buffer and estimated delay.
    fn route_text(&self, unavailable: Option<Reason>, input_name: Option<&str>, output_name: Option<&str>) -> String {
        if let Some(reason) = unavailable {
            return reason.text();
        }
        let Some(latency) = self.latency.as_ref().filter(|_| self.on) else {
            return match output_name {
                Some(device) => tv("player.voice.routeOutput", &[("device", device.into())]),
                None => t("player.voice.routeIdle"),
            };
        };
        let output = output_name.map_or_else(|| t("settings.common.systemDefault"), str::to_owned);
        let device = match input_name {
            Some(input) if input != output => {
                tv("player.voice.routeDevices", &[("input", input.into()), ("output", output)])
            }
            _ => output,
        };
        let line = crate::voice_strip_model::route_line(&device, latency.buffer_frames, latency.round_trip_ms, latency.delayed);
        tv(line.key, &line.args.iter().map(|(key, value)| (*key, value.clone())).collect::<Vec<_>>())
    }

    pub fn view(&self, input_name: Option<&str>, output_name: Option<&str>) -> View {
        let unavailable = match &self.availability {
            Availability::Unavailable(reason) if !self.on => Some(*reason),
            _ => None,
        };
        let enabled = self.can_toggle();
        View {
            on: self.on,
            pending: self.starting() || self.stopping(),
            enabled,
            label: t(if self.on { "player.voice.monitorOn" } else { "player.voice.monitorOff" }),
            state: t(if self.on { "player.voice.announceMonitorOn" } else { "player.voice.monitorOff" }),
            reason: unavailable,
            reason_text: unavailable.map(Reason::text),
            gain_db: self.gain_db,
            gain_text: format!("{} dB", self.gain_db.round() as i64),
            gain_label: t("player.voice.monitorLevel"),
            high_gain: (self.gain_db > GAIN_HIGH_DB).then(|| t("player.voice.monitorHighGain")),
            badge: self.on.then(|| self.latency.as_ref()).flatten().map(|l| (l.badge(), l.tip(input_name, output_name), l.delayed)),
            // The feedback risk reads first: the strip shows only the first line.
            route: self.route_text(unavailable, input_name, output_name),
            feedback_risk: self.on && self.warnings.iter().any(|w| w == "route-feedback-risk"),
            warnings: if self.on {
                let mut ordered: Vec<&String> = self.warnings.iter().collect();
                ordered.sort_by_key(|w| w.as_str() != "route-feedback-risk");
                ordered.into_iter().map(|w| warning_text(w)).collect()
            } else { vec![] },
            hint: (self.on && self.hint).then(|| t("player.voice.monitorHint")),
        }
    }
}

/// What the Speaker row shows. Only localized, typed text: no helper error string is in here.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub on: bool,
    /// Starting or stopping: the control waits rather than toggling twice.
    pub pending: bool,
    pub enabled: bool,
    /// The Speaker's accessible name: "Monitor my voice (off)" / "Monitoring on. Click to turn off".
    pub label: String,
    /// The Speaker's visible text, contained in its accessible name: "Monitoring on" / "Monitor my voice (off)".
    pub state: String,
    pub reason: Option<Reason>,
    pub reason_text: Option<String>,
    pub gain_db: f64,
    pub gain_text: String,
    pub gain_label: String,
    /// "High gain: feedback risk", above +12 dB.
    pub high_gain: Option<String>,
    /// The pill ("12 ms"), its tooltip, and whether the route is flagged delayed.
    pub badge: Option<(String, String, bool)>,
    /// The Voice track settings' route line: the common output, plus buffer and delay while monitoring.
    pub route: String,
    /// The route can feed the microphone back into itself; its warning reads first.
    pub feedback_risk: bool,
    pub warnings: Vec<String>,
    pub hint: Option<String>,
}

/// The buffer size control's words and state, for the audio section.
#[derive(Clone, Debug, PartialEq)]
pub struct BufferView {
    pub label: String,
    /// `(frames, text)` rows, "256 frames · 5.33 ms".
    pub options: Vec<(u32, String)>,
    /// Row to show selected: the saved size when every target agrees.
    pub selected: Option<usize>,
    /// "Mixed buffer sizes" or "256 frames (saved, unavailable)" when no row matches.
    pub placeholder: Option<String>,
    pub enabled: bool,
    pub hints: Vec<String>,
    pub notes: Vec<BufferNote>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BufferNote {
    pub id: &'static str,
    pub text: String,
    pub warn: bool,
}

pub fn buffer_view(
    saved: &audio_buffer::Preferences,
    targets: &[String],
    devices: &[&crate::audio_devices::Device],
    status: Option<&audio_buffer::Status>,
    busy: bool,
    supported: bool,
) -> BufferView {
    let choices = audio_buffer::choices(devices);
    let shown = audio_buffer::shown_size(saved, targets);
    let options: Vec<(u32, String)> = choices
        .iter()
        .map(|frames| {
            (
                *frames,
                tv("settings.buffer.option", &[("frames", frames.to_string()), ("ms", audio_buffer::milliseconds(*frames, devices))]),
            )
        })
        .collect();
    let selected = shown.and_then(|frames| options.iter().position(|(size, _)| *size == frames));
    let placeholder = match shown {
        // A device that reports no range offers no choice and has nothing to say about a size.
        _ if options.is_empty() => None,
        None => Some(t("settings.buffer.mixed")),
        Some(frames) if selected.is_none() => Some(tv("settings.buffer.savedUnavailable", &[("frames", frames.to_string())])),
        Some(_) => None,
    };
    let unsupported = !supported || status.is_some_and(audio_buffer::Status::unsupported);
    let mut notes = vec![];
    if let Some(status) = status {
        if status.pending && status.reason == Some(audio_buffer::Reason::TakeRecording) {
            notes.push(BufferNote { id: "settings-buffer-pending", text: t("settings.buffer.pending"), warn: true });
        }
        if status.output_obtained > 0 {
            notes.push(BufferNote {
                id: "settings-buffer-output",
                text: tv("settings.buffer.outputStatus", &[("requested", status.output_requested.to_string()), ("actual", status.output_obtained.to_string())]),
                warn: false,
            });
        }
        if status.input_obtained > 0 {
            notes.push(BufferNote {
                id: "settings-buffer-input",
                text: tv("settings.buffer.inputStatus", &[("requested", status.input_requested.to_string()), ("actual", status.input_obtained.to_string())]),
                warn: false,
            });
        }
        if status.failed {
            // Typed: the helper's own error text can name paths and devices.
            notes.push(BufferNote { id: "settings-buffer-failed", text: tv("settings.buffer.failed", &[("error", t("main.error.unknownError"))]), warn: true });
        }
    }
    if unsupported {
        notes.push(BufferNote { id: "settings-buffer-unsupported", text: t("settings.buffer.unsupported"), warn: false });
    }
    BufferView {
        label: t("settings.buffer.label"),
        enabled: !busy && !unsupported && !options.is_empty(),
        options,
        selected,
        placeholder,
        hints: vec![t("settings.buffer.hint"), t("settings.buffer.applyHint")],
        notes,
    }
}

/// The Speaker glyph: crossed out while monitoring is off or cannot be turned on.
pub fn speaker_icon(on: bool, enabled: bool) -> singz_uikit::NativeIcon {
    use singz_uikit::{tokens::{ACCENT, DIM, FAINT}, TransportIcon};
    if on {
        singz_uikit::colored_icon(TransportIcon::Speaker, ACCENT)
    } else {
        singz_uikit::colored_icon(TransportIcon::SpeakerMuted, if enabled { DIM } else { FAINT })
    }
}

/// Which request a reply belongs to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tag {
    Monitor(u64),
    /// One step of the buffer sequence; `last` carries the receipt.
    Buffer { last: bool },
    /// A best-effort `monitor-end` for a monitor the app gave up on; its reply is not read.
    Release,
}

const STATUS_EVERY: std::time::Duration = std::time::Duration::from_millis(500);
const BUFFERS_EVERY: std::time::Duration = std::time::Duration::from_millis(1000);
/// A status poll that fails this many times in a row means the helper is gone.
const STATUS_FAILURES: u8 = 3;

/// Everything Settings keeps for live monitoring and buffer sizes, without GPUI: the monitor
/// [`Model`], the saved buffer map, the last buffer receipt and the replies still in flight.
/// The host calls [`Hub::step`] on a short timer while [`Hub::active`], sends what it returns
/// on the integration actor, and hands each receiver back with [`Hub::sent`].
pub struct Hub {
    pub monitor: Model,
    saved: audio_buffer::Preferences,
    loaded: bool,
    status: Option<audio_buffer::Status>,
    buffers_supported: bool,
    enabled: bool,
    flights: Vec<(Tag, crate::voice::Responses)>,
    /// Buffer requests emitted and not yet answered.
    buffer_outstanding: usize,
    buffer_failed: bool,
    /// A step of the sequence was refused before the helper saw it.
    buffer_unreached: bool,
    buffer_next: Option<audio_buffer::Preferences>,
    buffer_query: bool,
    /// The helper must receive the saved map once per process, before anything else changes it.
    seeded: bool,
    /// A request that never reached the helper (fenced, busy, queue full) is sent again, a few times.
    buffer_retries: u8,
    buffer_retry_at: Option<std::time::Instant>,
    last_status: Option<std::time::Instant>,
    last_buffers: Option<std::time::Instant>,
    status_failures: u8,
    /// Generations to release with a best-effort `monitor-end` after the monitor was given up.
    release: Vec<u64>,
    visible: bool,
}

impl Hub {
    /// `enabled`: this build and run may talk to the audio helper. `monitor_supported` and
    /// `buffers_supported` are the platform (macOS for both today).
    pub fn new(enabled: bool, monitor_supported: bool, buffers_supported: bool, gain_db: f64) -> Self {
        Self {
            monitor: Model::new(monitor_supported, gain_db),
            saved: Default::default(),
            loaded: false,
            status: None,
            buffers_supported,
            enabled,
            flights: vec![],
            buffer_outstanding: 0,
            buffer_failed: false,
            buffer_unreached: false,
            buffer_next: None,
            buffer_query: false,
            seeded: false,
            buffer_retries: 0,
            buffer_retry_at: None,
            last_status: None,
            last_buffers: None,
            status_failures: 0,
            release: vec![],
            visible: false,
        }
    }
    pub fn buffers_supported(&self) -> bool {
        self.buffers_supported
    }
    pub fn saved(&self) -> &audio_buffer::Preferences {
        &self.saved
    }
    pub fn buffer_status(&self) -> Option<&audio_buffer::Status> {
        self.status.as_ref()
    }
    /// A size change or a status query is in flight: the select waits.
    pub fn buffer_busy(&self) -> bool {
        self.buffer_outstanding > 0 || self.buffer_next.is_some()
    }

    /// The map read from `audio.json`. The first one is also sent to the helper (once per
    /// process; a restarted helper gets it from the session replay).
    pub fn loaded(&mut self, saved: audio_buffer::Preferences) {
        self.saved = saved;
        self.loaded = true;
        if self.enabled && self.buffers_supported && !self.seeded {
            self.seeded = true;
            if !self.saved.is_empty() {
                self.buffer_next = Some(self.saved.clone());
            }
        }
    }
    /// A size was saved: show it and send the whole map.
    pub fn saved_map(&mut self, saved: audio_buffer::Preferences) {
        self.saved = saved.clone();
        self.loaded = true;
        self.seeded = true;
        if self.enabled && self.buffers_supported {
            self.buffer_next = Some(saved);
        }
    }
    /// Settings was shown or hidden. Showing asks the helper how the buffers stand. A running
    /// monitor is unaffected: the strip and the title-bar chip show and stop it (ADR 0019, decision 7).
    pub fn set_visible(&mut self, visible: bool) -> bool {
        if self.visible == visible {
            return false;
        }
        self.visible = visible;
        if visible {
            if self.enabled && self.buffers_supported {
                self.buffer_query = true;
            }
            self.monitor.reprobe();
        }
        true
    }
    /// Whether the timer must keep running.
    pub fn active(&self) -> bool {
        self.enabled
            && (!self.flights.is_empty()
                || self.monitor.needs_poll()
                || self.buffer_outstanding > 0
                || self.buffer_next.is_some()
                || self.buffer_query
                || self.buffer_retry_at.is_some()
                || self.status.as_ref().is_some_and(|s| s.pending))
    }

    /// Drains replies, fires due polls and returns the requests to send now. Returns whether
    /// anything drawn changed.
    pub fn step(&mut self, now: std::time::Instant) -> (Vec<(Tag, Command)>, bool) {
        if !self.enabled {
            return (vec![], false);
        }
        let before = self.signature();
        let mut done = vec![];
        let mut index = 0;
        while index < self.flights.len() {
            use std::sync::mpsc::TryRecvError;
            let outcome = match self.flights[index].1.try_recv() {
                Ok(Ok(crate::voice::Response::Native(value))) => Some(Ok(value)),
                Ok(Ok(_)) => Some(Err("Unexpected reply".to_owned())),
                Ok(Err(error)) => Some(Err(error)),
                Err(TryRecvError::Disconnected) => Some(Err("Audio helper exited".to_owned())),
                Err(TryRecvError::Empty) => None,
            };
            match outcome {
                Some(outcome) => done.push((self.flights.remove(index).0, outcome)),
                None => index += 1,
            }
        }
        for (tag, outcome) in done {
            self.finish(tag, outcome, now);
        }
        if self.monitor.on() && self.last_status.is_none_or(|at| now.duration_since(at) >= STATUS_EVERY) {
            self.last_status = Some(now);
            self.monitor.poll_due();
        }
        if self.status.as_ref().is_some_and(|s| s.pending)
            && self.buffer_outstanding == 0
            && self.last_buffers.is_none_or(|at| now.duration_since(at) >= BUFFERS_EVERY)
        {
            self.buffer_query = true;
        }
        let mut out = vec![];
        if let Some((serial, command)) = self.monitor.next() {
            out.push((Tag::Monitor(serial), command));
        }
        out.extend(self.release.drain(..).map(|generation| (Tag::Release, Command::MonitorEnd(generation))));
        if self.buffer_outstanding == 0 {
            if self.buffer_retry_at.is_some_and(|at| now >= at) && self.buffer_next.is_none() {
                self.buffer_retry_at = None;
                self.buffer_next = Some(self.saved.clone());
            }
            let sequence = if let Some(map) = self.buffer_next.take() {
                self.buffer_query = false;
                audio_buffer::commands(&map)
            } else if std::mem::take(&mut self.buffer_query) {
                vec![Command::Buffers]
            } else {
                vec![]
            };
            if !sequence.is_empty() {
                self.buffer_failed = false;
                self.buffer_unreached = false;
                self.buffer_outstanding = sequence.len();
                self.last_buffers = Some(now);
                let last = sequence.len() - 1;
                out.extend(sequence.into_iter().enumerate().map(|(i, c)| (Tag::Buffer { last: i == last }, c)));
            }
        }
        if let Some(on) = self.monitor.take_announcement() {
            crate::a11y::announce(t(if on { "player.voice.announceMonitorOn" } else { "player.voice.announceMonitorOff" }));
        }
        let changed = before != self.signature();
        (out, changed)
    }
    /// What is drawn from this state, in one comparable value: a frame is asked for only when it moves.
    fn signature(&self) -> String {
        let monitor = &self.monitor;
        format!(
            "{:?}|{}|{}|{}|{:?}|{:?}|{}|{:?}|{}|{:?}",
            monitor.availability(), monitor.on(), monitor.starting(), monitor.stopping(),
            monitor.latency().map(|l| (l.round_trip_ms.round() as i64, l.delayed)),
            monitor.warnings_len(), monitor.gain_db().round(),
            self.status.as_ref().map(|s| (s.ok, s.pending, s.failed, s.output_requested, s.output_obtained, s.input_requested, s.input_obtained)),
            self.buffer_busy(), self.saved,
        )
    }
    /// The integration actor took (or refused) a request.
    pub fn sent(&mut self, tag: Tag, result: Result<crate::voice::Responses, String>, now: std::time::Instant) -> bool {
        let before = self.signature();
        match result {
            Ok(responses) => self.flights.push((tag, responses)),
            Err(error) => self.finish(tag, Err(error), now),
        }
        before != self.signature()
    }
    fn finish(&mut self, tag: Tag, outcome: Result<Value, String>, now: std::time::Instant) {
        match tag {
            Tag::Monitor(serial) => {
                let was_status = matches!(self.monitor_op_is_status(serial), true);
                if was_status {
                    // A busy actor or a song change under the poll says nothing about the helper.
                    match &outcome {
                        Err(error) if transient(error) => {}
                        Err(_) => self.status_failures = self.status_failures.saturating_add(1),
                        Ok(_) => self.status_failures = 0,
                    }
                    if self.status_failures >= STATUS_FAILURES {
                        self.status_failures = 0;
                        self.release.extend(self.monitor.helper_lost());
                        return;
                    }
                }
                self.monitor.complete(serial, outcome);
            }
            Tag::Release => {}
            Tag::Buffer { last } => {
                self.buffer_outstanding = self.buffer_outstanding.saturating_sub(1);
                match &outcome {
                    Ok(reply) if reply["ok"] == true || last => {}
                    Err(_) => {
                        self.buffer_failed = true;
                        self.buffer_unreached = true;
                    }
                    _ => self.buffer_failed = true,
                }
                if last {
                    self.buffer_outstanding = 0;
                    let mut status = match outcome {
                        Ok(reply) => audio_buffer::Status::parse(&reply),
                        Err(_) => audio_buffer::Status { failed: true, ..Default::default() },
                    };
                    status.failed |= self.buffer_failed && !status.unsupported();
                    if self.buffer_unreached && self.buffer_retries < 3 && self.enabled {
                        // The helper never saw (all of) it: send the saved map again in a moment.
                        self.buffer_retries += 1;
                        self.buffer_retry_at = Some(now + std::time::Duration::from_millis(1000));
                    } else if !self.buffer_unreached {
                        self.buffer_retries = 0;
                    }
                    // Spoken once, when the line first appears.
                    let (was_pending, was_failed) = self.status.as_ref().map_or((false, false), |s| (s.pending, s.failed));
                    if status.pending && !was_pending {
                        crate::a11y::announce(t("settings.buffer.pending"));
                    } else if status.failed && !was_failed {
                        crate::a11y::announce(tv("settings.buffer.failed", &[("error", t("main.error.unknownError"))]));
                    }
                    self.status = Some(status);
                }
            }
        }
    }
    /// The longest forms of the monitor and buffer lines, for the locale fit check.
    #[cfg(feature = "ui-tests")]
    pub fn fixture(&mut self, on: Option<bool>, reason: Option<Reason>) {
        self.monitor = Model::new(true, GAIN_DEFAULT_DB);
        self.monitor.set_route(Some(Route { uid: "fixture".into(), channel: 0 }));
        self.buffers_supported = true;
        self.status = None;
        if on == Some(true) {
            self.monitor.fixture_on();
            self.status = Some(audio_buffer::Status {
                ok: false, pending: true, reason: Some(audio_buffer::Reason::TakeRecording), failed: true,
                output_requested: 4096, output_obtained: 4096, input_requested: 4096, input_obtained: 4096, ..Default::default()
            });
        } else if let Some(reason) = reason {
            self.monitor.fixture_reason(reason);
            self.buffers_supported = false;
        }
    }
    /// Test readback: the whole voice state as the drivers assert on it.
    #[cfg(feature = "ui-tests")]
    pub fn snapshot(&self) -> Value {
        let availability = match self.monitor.availability() {
            Availability::Unknown => "unknown".to_owned(),
            Availability::Available => "available".to_owned(),
            Availability::Unavailable(reason) => format!("unavailable:{}", reason.token()),
        };
        serde_json::json!({
            "enabled": self.enabled, "visible": self.visible, "flights": self.flights.len(),
            "monitor": {
                "on": self.monitor.on(), "starting": self.monitor.starting(), "stopping": self.monitor.stopping(),
                "generation": self.monitor.generation(), "gainDb": self.monitor.gain_db(), "availability": availability,
                "roundTripMs": self.monitor.latency().map(|l| l.round_trip_ms),
            },
            "buffer": {
                "supported": self.buffers_supported, "busy": self.buffer_busy(), "saved": self.saved, "loaded": self.loaded,
                "status": self.status.as_ref().map(|s| serde_json::json!({
                    "ok": s.ok, "pending": s.pending, "reason": s.reason.map(|r| format!("{r:?}")), "failed": s.failed, "preferences": s.preferences,
                    "outputRequested": s.output_requested, "outputObtained": s.output_obtained,
                    "inputRequested": s.input_requested, "inputObtained": s.input_obtained,
                })),
            },
        })
    }
    fn monitor_op_is_status(&self, serial: u64) -> bool {
        self.monitor.is_status(serial)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn route() -> Option<Route> {
        Some(Route { uid: "mic".into(), channel: 0 })
    }
    fn begin_ok(gain: f64) -> Value {
        json!({"ok": true, "reason": "", "gainDb": gain, "warnings": [],
            "latency": {"roundTripMs": 12.4, "roundTripFrames": 595, "bufferFrames": 128, "delayed": false}})
    }
    fn on_model() -> Model {
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        assert!(m.toggle());
        let (serial, command) = m.next().unwrap();
        assert!(matches!(command, Command::MonitorBegin { gain_db, .. } if gain_db == -6.));
        m.complete(serial, Ok(begin_ok(-6.)));
        assert!(m.on());
        m
    }

    #[test]
    fn reasons_map_to_keys_and_unknown_tokens_are_a_plain_error() {
        for reason in [
            Reason::RouteLatency, Reason::RouteBluetooth, Reason::RouteFeedback, Reason::RouteWireless, Reason::NoInput,
            Reason::Permission, Reason::Platform, Reason::DeviceLost, Reason::Error,
        ] {
            assert_eq!(Reason::parse(reason.token()), reason);
            assert!(!reason.text().is_empty() && reason.text() != reason.key());
        }
        assert_eq!(Reason::parse("stale-generation"), Reason::Error);
        assert_eq!(Reason::parse(""), Reason::Error);
    }

    #[test]
    fn warnings_are_allowlisted_and_never_raw() {
        assert_eq!(warning_text("route-feedback-risk"), t("player.voice.monFeedbackRisk"));
        assert!(warning_text("Virtual or unclassified route: latency is estimated").contains(&t("player.voice.monitorWarningVirtualRoute")));
        let unknown = warning_text("/Users/someone/Private Mic changed");
        assert_eq!(unknown, t("player.voice.monitorWarningGeneric"));
        assert!(!unknown.contains("someone"));
    }

    #[test]
    fn turning_on_sends_one_begin_and_the_reply_turns_it_on_with_the_applied_gain() {
        let mut m = Model::new(true, -6.);
        assert!(!m.toggle(), "no input route yet");
        m.set_route(route());
        assert!(m.toggle() && m.starting());
        let (serial, command) = m.next().unwrap();
        let generation = match command {
            Command::MonitorBegin { generation, uid, channel, gain_db } => {
                assert_eq!((uid.as_str(), channel, gain_db), ("mic", 0, -6.));
                generation
            }
            other => panic!("{other:?}"),
        };
        assert!(m.next().is_none(), "one command in flight at a time");
        // The helper started a feedback-risk route quieter than asked.
        let mut reply = begin_ok(-40.);
        reply["warnings"] = json!(["route-feedback-risk"]);
        m.complete(serial, Ok(reply));
        assert!(m.on() && !m.starting());
        assert_eq!(m.gain_db(), -40.);
        assert_eq!(m.generation(), generation);
        assert_eq!(m.take_announcement(), Some(true));
        let view = m.view(Some("Mic"), Some("Out"));
        assert_eq!(view.badge.as_ref().unwrap().0, "12 ms");
        assert_eq!(view.warnings, [t("player.voice.monFeedbackRisk")]);
        assert_eq!(view.hint.as_deref(), Some(t("player.voice.monitorHint").as_str()));
        assert_eq!(view.label, t("player.voice.monitorOn"));
    }

    #[test]
    fn gain_changes_are_one_latest_wins_command_on_the_same_generation() {
        let mut m = on_model();
        let generation = m.generation();
        for db in [-30., -20., -12.] {
            m.set_gain(db);
        }
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorGain(-12.));
        m.set_gain(-8.);
        assert!(m.next().is_none(), "the next level waits for the first reply");
        m.complete(serial, Ok(json!({"ok": true, "gainDb": -12.})));
        assert_eq!(m.next().unwrap().1, Command::MonitorGain(-8.));
        assert_eq!(m.generation(), generation, "a level change never restarts the monitor");
        assert!(m.on());
    }

    #[test]
    fn turning_off_ends_the_current_generation_and_a_stale_reply_is_ignored() {
        let mut m = on_model();
        let generation = m.generation();
        assert!(m.toggle() && m.stopping());
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorEnd(generation));
        m.complete(serial + 1, Ok(json!({"ok": true})));
        assert!(m.on(), "a reply for another command changes nothing");
        m.complete(serial, Ok(json!({"ok": true})));
        assert!(!m.on());
        assert_eq!(m.take_announcement(), Some(false));
        assert!(m.view(None, None).badge.is_none());
    }

    #[test]
    fn a_refused_begin_names_its_typed_reason_and_stays_off() {
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": false, "reason": "route-bluetooth", "error": "/Users/someone/AirPods"})));
        assert!(!m.on() && !m.starting());
        let view = m.view(None, None);
        assert_eq!(view.reason, Some(Reason::RouteBluetooth));
        assert_eq!(view.reason_text.as_deref(), Some(t("player.voice.monReasonBluetooth").as_str()));
        assert!(!view.reason_text.unwrap().contains("someone"));
        assert!(!view.enabled, "a route known to be late cannot be switched on");
    }

    #[test]
    fn a_fenced_begin_is_retried_twice_then_reported_as_an_error() {
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        for _ in 0..2 {
            let (serial, _) = m.next().unwrap();
            m.complete(serial, Err("Voice song changed".into()));
            assert!(m.starting() && !m.on());
        }
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Err("Voice song changed".into()));
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::Error));
        assert!(!m.starting());
    }

    #[test]
    fn status_poll_updates_latency_and_a_lost_monitor_turns_off_with_a_reason() {
        let mut m = on_model();
        m.poll_due();
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorStatus);
        m.complete(serial, Ok(json!({"ok": true, "running": true, "lost": false, "gainDb": -6.,
            "latency": {"roundTripMs": 20.6, "roundTripFrames": 990, "bufferFrames": 256, "delayed": true}, "warnings": []})));
        let view = m.view(Some("Mic"), Some("Speakers"));
        let (badge, tip, delayed) = view.badge.unwrap();
        assert_eq!(badge, "21 ms");
        assert!(delayed && tip.contains(&t("player.voice.monitorBadgeDifferentDevicesTip")) && tip.contains(&t("player.voice.monitorBadgeLargeBufferTip")));
        m.poll_due();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": true, "running": false, "lost": true, "reason": "device-lost"})));
        assert!(!m.on());
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::DeviceLost));
        assert_eq!(m.take_announcement(), Some(false));
    }

    #[test]
    fn a_helper_that_went_away_leaves_the_monitor_off_with_a_plain_error() {
        let mut m = on_model();
        m.helper_lost();
        assert!(!m.on() && !m.needs_poll());
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::Error));
        assert_eq!(m.take_announcement(), Some(false));
    }

    #[test]
    fn a_changed_route_stops_a_running_monitor() {
        let mut m = on_model();
        m.set_route(Some(Route { uid: "other".into(), channel: 1 }));
        assert!(m.stopping());
        assert!(matches!(m.next().unwrap().1, Command::MonitorEnd(_)));
    }

    #[test]
    fn an_unsupported_platform_never_sends_and_says_why() {
        let mut m = Model::new(false, -6.);
        m.set_route(route());
        assert!(!m.toggle() && m.next().is_none());
        let view = m.view(None, None);
        assert!(!view.enabled);
        assert_eq!(view.reason, Some(Reason::Platform));
        assert_eq!(view.reason_text.as_deref(), Some(t("player.voice.monReasonPlatform").as_str()));
    }

    #[test]
    fn availability_probe_marks_the_route_and_a_missing_route_is_no_input() {
        let mut m = Model::new(true, -6.);
        m.set_route(None);
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::NoInput));
        m.set_route(route());
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorAvailability { uid: "mic".into(), channel: 0 });
        m.complete(serial, Ok(json!({"ok": true, "available": false, "reason": "route-latency", "detail": "C:\\private"})));
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::RouteLatency));
        m.reprobe();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": true, "available": true})));
        assert_eq!(*m.availability(), Availability::Available);
        assert!(m.view(None, None).enabled);
    }

    #[test]
    fn a_failed_end_is_retried_and_never_assumed_released() {
        let mut m = on_model();
        m.toggle();
        for _ in 0..2 {
            let (serial, _) = m.next().unwrap();
            m.complete(serial, Err("Audio helper exited".into()));
            assert!(m.on(), "ownership stays until the helper confirms");
        }
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Err("Audio helper exited".into()));
        assert!(!m.on());
        assert_eq!(*m.availability(), Availability::Unavailable(Reason::Error));
    }

    #[test]
    fn the_headphones_hint_shows_only_for_the_first_monitoring_episode() {
        let mut m = on_model();
        assert!(m.view(None, None).hint.is_some());
        m.toggle();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": true})));
        m.toggle();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(begin_ok(-6.)));
        assert!(m.on() && m.view(None, None).hint.is_none());
    }

    #[test]
    fn buffer_view_lists_choices_marks_the_saved_size_and_names_pending() {
        use crate::audio_devices::Device;
        let device = Device { uid: "out".into(), sample_rate: 48000., buffer: audio_buffer::Range { minimum: 16, maximum: 4096, fundamental: 0 }, ..Default::default() };
        let devices = [&device];
        let targets = vec!["out".to_owned()];
        let saved = audio_buffer::Preferences::from([("out".to_owned(), 256)]);
        let view = buffer_view(&saved, &targets, &devices, None, false, true);
        assert_eq!(view.options.len(), 9);
        assert_eq!(view.options[view.selected.unwrap()].0, 256);
        assert!(view.options[view.selected.unwrap()].1.contains("5.33"));
        assert!(view.enabled && view.placeholder.is_none());
        let pending = audio_buffer::Status::parse(&json!({"ok": true, "pending": true, "reason": "take-recording", "outputRequestedFrames": 128, "outputBufferFrames": 128}));
        let view = buffer_view(&saved, &targets, &devices, Some(&pending), false, true);
        assert!(view.notes.iter().any(|n| n.id == "settings-buffer-pending" && n.text == t("settings.buffer.pending")));
        assert!(view.notes.iter().any(|n| n.id == "settings-buffer-output"));
        let mixed = buffer_view(&saved, &["out".to_owned(), "in".to_owned()], &devices, None, false, true);
        assert_eq!(mixed.placeholder.as_deref(), Some(t("settings.buffer.mixed").as_str()));
        let unavailable = buffer_view(&audio_buffer::Preferences::from([("out".to_owned(), 8192 / 2 * 2)]), &targets, &devices, None, false, true);
        assert_eq!(unavailable.selected, None);
        let off_mac = buffer_view(&saved, &targets, &devices, None, false, false);
        assert!(!off_mac.enabled && off_mac.notes.iter().any(|n| n.id == "settings-buffer-unsupported" && n.text == t("settings.buffer.unsupported")));
        // Busy waits for the helper; no range reported means no choices and a disabled control.
        assert!(!buffer_view(&saved, &targets, &devices, None, true, true).enabled);
        assert!(!buffer_view(&saved, &targets, &[&Device::default()], None, false, true).enabled);
    }

    fn reply(value: Value) -> crate::voice::Responses {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        tx.send(Ok(crate::voice::Response::Native(value))).unwrap();
        rx
    }
    fn receipt(pending: bool, requested: u32, obtained: u32) -> Value {
        json!({"ok": true, "pending": pending, "reason": if pending { "take-recording" } else { "" },
            "outputRequestedFrames": requested, "outputBufferFrames": obtained, "preferences": {}})
    }
    fn now() -> std::time::Instant {
        std::time::Instant::now()
    }

    #[test]
    fn a_hub_that_may_not_talk_to_the_helper_sends_nothing() {
        let mut hub = Hub::new(false, true, true, -6.);
        hub.loaded(audio_buffer::Preferences::from([("a".into(), 256)]));
        hub.saved_map(audio_buffer::Preferences::from([("a".into(), 512)]));
        hub.set_visible(true);
        hub.monitor.set_route(route());
        assert!(hub.monitor.toggle());
        let (commands, _) = hub.step(now());
        assert!(commands.is_empty() && !hub.active());
    }

    #[test]
    fn the_saved_map_is_sent_once_at_launch_then_on_every_change_as_one_sequence() {
        let mut hub = Hub::new(true, true, true, -6.);
        hub.loaded(audio_buffer::Preferences::from([("a".into(), 256), ("b".into(), 64)]));
        let (commands, _) = hub.step(now());
        assert_eq!(commands.iter().map(|(_, c)| c.clone()).collect::<Vec<_>>(), audio_buffer::commands(&hub.saved().clone()));
        assert!(matches!(commands.last().unwrap().0, Tag::Buffer { last: true }));
        assert!(commands[..commands.len() - 1].iter().all(|(tag, _)| *tag == Tag::Buffer { last: false }));
        // Nothing more goes out while the sequence is unanswered, and a change waits behind it.
        hub.saved_map(audio_buffer::Preferences::from([("a".into(), 128), ("b".into(), 64)]));
        assert!(hub.buffer_busy() && hub.step(now()).0.is_empty());
        for (tag, _) in &commands {
            let value = if matches!(tag, Tag::Buffer { last: true }) { receipt(false, 256, 256) } else { json!({"ok": true}) };
            hub.sent(*tag, Ok(reply(value)), now());
        }
        let (second, _) = hub.step(now());
        assert!(second.is_empty() || second.iter().any(|(_, c)| matches!(c, Command::BuffersBegin(2))), "{second:?}");
        // A map loaded again is never re-sent as a launch seed: only a change sends.
        let mut hub = Hub::new(true, true, true, -6.);
        hub.loaded(Default::default());
        assert!(hub.step(now()).0.is_empty());
    }

    #[test]
    fn a_take_recording_receipt_keeps_asking_until_it_applies() {
        let mut hub = Hub::new(true, true, true, -6.);
        hub.saved_map(audio_buffer::Preferences::from([("a".into(), 128)]));
        let t0 = now();
        let (commands, _) = hub.step(t0);
        for (tag, _) in commands {
            let value = if matches!(tag, Tag::Buffer { last: true }) { receipt(true, 256, 256) } else { json!({"ok": true}) };
            hub.sent(tag, Ok(reply(value)), t0);
        }
        hub.step(t0);
        assert!(hub.buffer_status().unwrap().pending && hub.active());
        assert!(hub.step(t0 + std::time::Duration::from_millis(500)).0.is_empty(), "not before a second has passed");
        let (query, _) = hub.step(t0 + std::time::Duration::from_millis(1100));
        assert_eq!(query.len(), 1);
        assert_eq!(query[0].1, Command::Buffers);
        hub.sent(query[0].0, Ok(reply(receipt(false, 128, 128))), t0);
        hub.step(t0 + std::time::Duration::from_millis(1200));
        assert!(!hub.buffer_status().unwrap().pending && !hub.active());
    }

    #[test]
    fn a_refused_buffer_request_is_a_typed_failure_not_raw_text() {
        let mut hub = Hub::new(true, true, true, -6.);
        hub.saved_map(audio_buffer::Preferences::from([("a".into(), 128)]));
        let (commands, _) = hub.step(now());
        for (tag, _) in commands {
            hub.sent(tag, Err("/Users/someone/private path failed".into()), now());
        }
        let status = hub.buffer_status().unwrap();
        assert!(status.failed);
        let view = buffer_view(hub.saved(), &["a".into()], &[], Some(status), false, true);
        let note = view.notes.iter().find(|n| n.id == "settings-buffer-failed").unwrap();
        assert!(!note.text.contains("someone") && note.warn);
    }

    fn hub_with_monitor_on() -> (Hub, std::time::Instant) {
        let mut hub = Hub::new(true, true, true, -6.);
        hub.monitor.set_route(route());
        hub.monitor.toggle();
        let (commands, _) = hub.step(now());
        let (tag, _) = commands.into_iter().find(|(_, c)| matches!(c, Command::MonitorBegin { .. })).unwrap();
        let t0 = now();
        hub.sent(tag, Ok(reply(begin_ok(-6.))), t0);
        (hub, t0)
    }

    /// One status poll, answered with `outcome`; the poll is due at once, then every half second.
    fn poll(hub: &mut Hub, at: std::time::Instant, outcome: Result<Value, String>) -> Vec<(Tag, Command)> {
        let (commands, _) = hub.step(at);
        let (tag, _) = commands.iter().find(|(_, c)| *c == Command::MonitorStatus).cloned().expect("a status poll is due");
        hub.sent(tag, outcome.map(reply), at);
        commands
    }

    #[test]
    fn a_monitor_runs_on_when_settings_is_hidden() {
        let (mut hub, t0) = hub_with_monitor_on();
        hub.set_visible(true);
        assert!(hub.set_visible(false));
        poll(&mut hub, t0 + std::time::Duration::from_millis(600), Ok(json!({"ok": true, "running": true, "lost": false, "gainDb": -6.})));
        let (commands, _) = hub.step(t0 + std::time::Duration::from_millis(700));
        assert!(hub.monitor.on());
        assert!(!commands.iter().any(|(_, c)| matches!(c, Command::MonitorEnd(_))), "{commands:?}");
    }

    #[test]
    fn three_failed_polls_mean_the_helper_is_gone_and_release_the_monitor_best_effort() {
        let (mut hub, t0) = hub_with_monitor_on();
        let generation = hub.monitor.generation();
        let mut released = vec![];
        for round in 0..3u64 {
            let at = t0 + std::time::Duration::from_millis(600 * (round + 1));
            poll(&mut hub, at, Err("Audio helper exited".into()));
            assert_eq!(hub.monitor.on(), round < 2, "round {round}");
            let (commands, _) = hub.step(at);
            released.extend(commands.into_iter().filter(|(t, _)| *t == Tag::Release));
        }
        assert!(!hub.monitor.on(), "three failed polls");
        assert_eq!(*hub.monitor.availability(), Availability::Unavailable(Reason::Error));
        assert_eq!(released.len(), 1, "one best-effort release");
        assert_eq!(released[0].1, Command::MonitorEnd(generation));
        // Its reply, good or bad, is not read and changes nothing.
        hub.sent(Tag::Release, Err("Audio helper exited".into()), now());
        assert!(!hub.monitor.on());
    }

    #[test]
    fn busy_and_song_change_polls_never_count_as_a_lost_helper() {
        let (mut hub, t0) = hub_with_monitor_on();
        for round in 0..6u64 {
            let error = if round % 2 == 0 { "Native audio is busy" } else { "Voice song changed" };
            poll(&mut hub, t0 + std::time::Duration::from_millis(600 * (round + 1)), Err(error.into()));
        }
        assert!(hub.monitor.on(), "transient refusals leave the monitor on");
        // They do not reset the count either: two real failures around them still add up.
        poll(&mut hub, t0 + std::time::Duration::from_millis(5000), Err("Audio helper exited".into()));
        poll(&mut hub, t0 + std::time::Duration::from_millis(5600), Err("Native audio is busy".into()));
        poll(&mut hub, t0 + std::time::Duration::from_millis(6200), Err("Audio helper exited".into()));
        assert!(hub.monitor.on());
        poll(&mut hub, t0 + std::time::Duration::from_millis(6800), Err("Audio helper exited".into()));
        assert!(!hub.monitor.on());
    }

    #[test]
    fn a_level_moved_during_the_begin_round_trip_is_kept_and_sent_after() {
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        let (serial, command) = m.next().unwrap();
        assert!(matches!(command, Command::MonitorBegin { gain_db, .. } if gain_db == -6.));
        m.set_gain(-20.);
        // The helper starts quieter than asked and says so; the singer's newer move still wins.
        m.complete(serial, Ok(begin_ok(-12.)));
        assert!(m.on());
        assert_eq!(m.gain_db(), -20.);
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorGain(-20.));
        m.complete(serial, Ok(json!({"ok": true, "gainDb": -20.})));
        assert_eq!(m.gain_db(), -20.);
        // With no move in between, what the helper applied is what shows.
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(begin_ok(-12.)));
        assert_eq!(m.gain_db(), -12.);
        assert!(m.next().is_none());
    }

    #[test]
    fn the_level_range_is_the_desktops_and_a_high_level_is_flagged() {
        assert_eq!((GAIN_MIN_DB, GAIN_MAX_DB, GAIN_DEFAULT_DB, GAIN_HIGH_DB), (-60., 36., -6., 12.));
        assert_eq!(clamp_gain(99.), 36.);
        assert_eq!(clamp_gain(-99.), -60.);
        assert_eq!(clamp_gain(f64::NAN), -6.);
        let mut m = on_model();
        assert!(m.view(None, None).high_gain.is_none());
        m.set_gain(12.);
        assert!(m.view(None, None).high_gain.is_none(), "12 dB is the limit, not over it");
        m.set_gain(13.);
        assert_eq!(m.view(None, None).high_gain, Some(t("player.voice.monitorHighGain")));
        m.set_gain(40.);
        assert_eq!(m.gain_db(), 36.);
        let (serial, command) = m.next().unwrap();
        assert_eq!(command, Command::MonitorGain(36.));
        // The helper may apply less than asked; what it applied is what shows.
        m.complete(serial, Ok(json!({"ok": true, "gainDb": 30.})));
        assert_eq!(m.gain_db(), 30.);
    }

    #[test]
    fn after_a_lost_device_the_speaker_still_turns_on_again_but_a_route_reason_does_not() {
        let mut m = on_model();
        m.poll_due();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": true, "running": false, "lost": true, "reason": "device-lost"})));
        let view = m.view(None, None);
        assert_eq!(view.reason, Some(Reason::DeviceLost));
        assert!(view.enabled, "the text says to turn monitoring on again");
        assert!(m.toggle() && matches!(m.next().unwrap().1, Command::MonitorBegin { .. }));
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        let (serial, _) = m.next().unwrap();
        m.complete(serial, Ok(json!({"ok": false, "reason": "route-bluetooth"})));
        assert!(!m.view(None, None).enabled && !m.toggle());
    }

    #[test]
    fn a_buffer_sequence_the_helper_never_saw_is_sent_again_a_bounded_number_of_times() {
        let mut hub = Hub::new(true, true, true, -6.);
        hub.loaded(audio_buffer::Preferences::from([("a".into(), 256)]));
        let mut at = now();
        for attempt in 0..5 {
            let (commands, _) = hub.step(at);
            if attempt == 4 {
                assert!(commands.is_empty(), "the first send and three resends are enough: {commands:?}");
                break;
            }
            assert_eq!(commands.len(), 3, "attempt {attempt}");
            for (tag, _) in commands {
                hub.sent(tag, Err("Voice song changed".into()), at);
            }
            assert!(hub.step(at).0.is_empty(), "not again at once");
            at += std::time::Duration::from_millis(1100);
        }
        // A receipt that says the helper refused is not resent: that would only repeat the refusal.
        let mut hub = Hub::new(true, true, true, -6.);
        hub.loaded(audio_buffer::Preferences::from([("a".into(), 256)]));
        let (commands, _) = hub.step(now());
        for (tag, _) in commands {
            let value = if matches!(tag, Tag::Buffer { last: true }) { json!({"ok": false, "error": "x"}) } else { json!({"ok": true}) };
            hub.sent(tag, Ok(reply(value)), now());
        }
        hub.step(now());
        assert!(hub.step(now() + std::time::Duration::from_secs(5)).0.is_empty());
        assert!(hub.buffer_status().unwrap().failed);
    }

    #[test]
    fn the_feedback_risk_reads_before_other_notes() {
        let mut m = Model::new(true, -6.);
        m.set_route(route());
        m.toggle();
        let (serial, _) = m.next().unwrap();
        let mut reply = begin_ok(-6.);
        reply["warnings"] = json!(["Virtual or unclassified route: latency is estimated", "route-feedback-risk", "something new"]);
        m.complete(serial, Ok(reply));
        let warnings = m.view(None, None).warnings;
        assert_eq!(warnings[0], t("player.voice.monFeedbackRisk"));
        assert_eq!(warnings.len(), 3);
    }
}
