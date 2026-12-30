//! GPUI-free state and wording for the voice strip, ported from VoiceStrip.tsx, voice-format.ts and
//! the controller in voice-take.ts: the take level scale, the input meter with its peak hold and
//! clip light, the input options, the record gate and the status line. Texts are returned as catalog
//! keys with arguments so the logic is testable without a catalog or a window.
use crate::voice::sidecar::Effect;
use serde_json::Value;

pub const SEGMENTS: usize = 24;
pub const HOT_FROM: usize = 17;
pub const RED_FROM: usize = 22;
/// A reading at or above this latches the clip light (voice-take.ts CLIP_DB).
pub const CLIP_DB: f64 = -0.1;
/// Take lane gain at 100 % on the Level fader (-1 dB), as `TAKE_GAIN_MAX`.
pub const TAKE_GAIN_MAX: f64 = 0.891;
pub const LEVEL_DEFAULT: u32 = 100;
/// A take whose every peak is below this has no signal in it (voice-format.ts SILENT_PEAK).
pub const SILENT_PEAK: f32 = 0.003;
/// The meter reads silent at or below this (VoiceStrip.tsx Meter).
const SILENT_DB: f64 = -59.;
/// The peak marker falls 0.5 dB per 50 ms reading in Electron.
const PEAK_FALL_DB_PER_SEC: f64 = 10.;

/// The Level fader as take gain: 100 is the native maximum, falling 60 dB over the scale to silence.
pub fn take_gain_db(level: u32) -> Option<f64> {
    if level == 0 {
        return None;
    }
    Some(20. * TAKE_GAIN_MAX.log10() - 60. * (1. - f64::from(level.min(100)) / 100.))
}

/// Linear take-lane gain; the mute chip forces silence.
pub fn take_gain(level: u32, muted: bool) -> f32 {
    match take_gain_db(level) {
        Some(db) if !muted => 10f64.powf(db / 20.).min(TAKE_GAIN_MAX) as f32,
        _ => 0.,
    }
}

pub fn meter_fraction(db: f64) -> f64 {
    ((db + 60.) / 60.).clamp(0., 1.)
}

/// `−∞` at or below -59 dB, else a whole number with a true minus sign (voice-format.ts dbText).
pub fn db_text(db: f64) -> String {
    if db <= SILENT_DB {
        "\u{2212}\u{221e}".into()
    } else if db >= 0. {
        format!("{}", db.round() as i64)
    } else {
        format!("\u{2212}{}", (-db).round() as i64)
    }
}

/// The input level as the strip draws it: live level, held peak and the latched clip light.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Meter {
    pub db: f64,
    pub peak: f64,
    pub clipped: bool,
}

impl Default for Meter {
    fn default() -> Self {
        Self { db: -120., peak: -120., clipped: false }
    }
}

impl Meter {
    /// Feed a peak reading in dBFS after `dt` seconds, or `None` for "no signal" (voice-take.ts setLevelDb).
    pub fn feed(&mut self, reading: Option<f64>, dt: f64) {
        match reading {
            None => {
                self.db = -120.;
                self.peak = -120.;
            }
            Some(db) => {
                self.db = db.clamp(-120., 0.);
                self.peak = self.db.max(self.peak - PEAK_FALL_DB_PER_SEC * dt.max(0.));
                if db >= CLIP_DB {
                    self.clipped = true;
                }
            }
        }
    }
    /// The clip light resets on click; the peak marker drops to the live level.
    pub fn reset_clip(&mut self) {
        self.peak = self.db;
        self.clipped = false;
    }
    /// The input stopped being live: the meter goes dark, the clip light stays until it is clicked.
    pub fn idle(&mut self) {
        self.db = -120.;
        self.peak = -120.;
    }
    /// Lit segments and the peak marker's segment.
    pub fn segments(&self, live: bool) -> (usize, Option<usize>) {
        let on = if live { (meter_fraction(self.db) * SEGMENTS as f64).round() as usize } else { 0 };
        let peak = (live && self.peak > SILENT_DB)
            .then(|| ((meter_fraction(self.peak) * SEGMENTS as f64).round() as usize).saturating_sub(1).min(SEGMENTS - 1));
        (on, peak)
    }
    pub fn silent(&self, live: bool) -> bool {
        !live || self.db <= SILENT_DB
    }
}

/// What the meter draws and says: lit segments, the held peak, the clip light and the tooltip. A new
/// reading needs a redraw only when this changes.
pub fn meter_look(meter: &Meter, live: bool) -> (usize, Option<usize>, bool, Text) {
    let (on, peak) = meter.segments(live);
    (on, peak, meter.clipped, meter_tip(meter, live))
}

/// A text as a catalog key and its arguments.
#[derive(Clone, Debug, PartialEq)]
pub struct Text {
    pub key: &'static str,
    pub args: Vec<(&'static str, String)>,
}

impl Text {
    pub fn key(key: &'static str) -> Self {
        Self { key, args: vec![] }
    }
    pub fn with(key: &'static str, args: Vec<(&'static str, String)>) -> Self {
        Self { key, args }
    }
}

pub fn meter_tip(meter: &Meter, live: bool) -> Text {
    if meter.silent(live) {
        Text::key("player.voice.meterNone")
    } else {
        Text::with(
            "player.voice.meterTip",
            vec![("db", db_text(meter.db)), ("peak", db_text(meter.peak))],
        )
    }
}

/// One selectable microphone input: a device channel (or the whole device when it has no channels).
#[derive(Clone, Debug, PartialEq)]
pub struct InputOption {
    pub uid: String,
    pub channel: usize,
    pub device: String,
    pub text: Text,
    /// The device has several channels: its options are grouped under its name.
    pub grouped: bool,
}

/// Parse the helper's `inputs` reply into options, one per channel (voice controller `listInputs`).
pub fn parse_inputs(reply: &Value) -> Vec<InputOption> {
    let mut options = vec![];
    for device in reply["devices"].as_array().into_iter().flatten() {
        let (Some(uid), Some(label)) = (device["uid"].as_str(), device["label"].as_str()) else {
            continue;
        };
        let channels = device["channels"].as_u64().unwrap_or(0).min(64) as usize;
        if channels == 0 {
            continue;
        }
        let names: Vec<&str> = device["channelLabels"]
            .as_array()
            .map(|names| names.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for channel in 0..channels {
            let text = if channels == 1 {
                Text::with("player.voice.inputMono", vec![("device", label.into())])
            } else if let Some(name) = names.get(channel).filter(|name| !name.is_empty()) {
                Text::with(
                    "player.voice.inputChannelLabeled",
                    vec![("device", label.into()), ("label", (*name).into())],
                )
            } else {
                Text::with(
                    "player.voice.inputChannel",
                    vec![("device", label.into()), ("n", (channel + 1).to_string())],
                )
            };
            options.push(InputOption {
                uid: uid.into(),
                channel,
                device: label.into(),
                text,
                grouped: channels > 1,
            });
        }
    }
    options
}

/// The option the saved preference points at; an empty uid means the system default input.
pub fn selected_input<'a>(
    options: &'a [InputOption],
    uid: &str,
    channel: usize,
    default_uid: Option<&str>,
) -> Option<&'a InputOption> {
    let want = if uid.is_empty() { default_uid.unwrap_or_default() } else { uid };
    let mine = || options.iter().filter(|option| option.uid == want);
    mine()
        .find(|option| option.channel == channel)
        .or_else(|| mine().next())
        .or_else(|| options.first())
}

/// The input a take arms and records: the saved choice when the list has it (an empty uid is the system
/// default), else what the picker shows. A list that is still empty keeps the saved choice.
pub fn effective_input(options: &[InputOption], uid: &str, channel: usize, default_uid: Option<&str>) -> (String, u32) {
    let saved = (uid.to_owned(), channel as u32);
    if uid.is_empty() {
        // Settings can save channel 2 while following a stereo default device.
        // Keep following the default if it changes to a mono device.
        let missing_channel = default_uid.is_some_and(|default| {
            options.iter().any(|option| option.uid == default)
                && !options.iter().any(|option| option.uid == default && option.channel == channel)
        });
        return (String::new(), if missing_channel { 0 } else { saved.1 });
    }
    let valid = options.is_empty() || options.iter().any(|option| option.uid == uid && option.channel == channel);
    if valid {
        return saved;
    }
    selected_input(options, uid, channel, default_uid).map_or(saved, |option| (option.uid.clone(), option.channel as u32))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureIntent {
    Arm,
    Record,
}

/// Keeps the strip's view of the input list current. A change of devices or of the saved choice marks
/// the list stale; the request waits until no capture is busy and none is in flight. After a fresh
/// list lands the armed input is compared once with what the take would use now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Refresh {
    stale: bool,
    rearm: bool,
    failed: bool,
    capture: Option<CaptureIntent>,
}

impl Refresh {
    pub fn changed(&mut self) {
        self.stale = true;
        self.rearm = true;
        self.failed = false;
    }

    pub fn requested(&mut self) {
        self.stale = false;
        self.failed = false;
    }

    /// Retry after a new change or an explicit request, without retrying on each player tick.
    pub fn failed(&mut self) {
        if !self.stale {
            self.stale = true;
            self.failed = true;
        }
    }
    /// True when a new list should be requested now.
    pub fn request(&mut self, capture_busy: bool, in_flight: bool) -> bool {
        if self.stale && !self.failed && !capture_busy && !in_flight {
            self.requested();
            return true;
        }
        false
    }
    /// True once, when the list is fresh and nothing is busy: time to compare the armed input.
    pub fn rearm(&mut self, capture_busy: bool, in_flight: bool) -> bool {
        if self.rearm && !self.stale && !capture_busy && !in_flight {
            self.rearm = false;
            return true;
        }
        false
    }

    /// A saved input may have returned without an inventory event. Look it up before using the fallback.
    pub fn defer_capture(&mut self, intent: CaptureIntent, options: &[InputOption], uid: &str, channel: usize) -> bool {
        if uid.is_empty() || options.iter().any(|option| option.uid == uid && option.channel == channel) {
            return false;
        }
        self.capture = Some(intent);
        true
    }

    pub fn capture_pending(&self) -> bool {
        self.capture.is_some()
    }

    pub fn take_capture(&mut self) -> Option<CaptureIntent> {
        self.capture.take()
    }
}

/// The Settings preview's typed microphone failure (mic-preview.ts `micPreviewErrorKind`) from what the
/// native input said. `None` for an error no kind fits; the caller then shows the generic text and the detail.
pub fn mic_error_key(raw: &str) -> Option<&'static str> {
    let text = raw.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|word| text.contains(word));
    if has(&["already active", "another microphone", "another native microphone", "another training microphone", "microphone owner"]) {
        Some("settings.micPreview.owner")
    } else if has(&["disconnect", "device-lost", "device lost", "unplugged", "was removed"]) {
        Some("settings.mic.disconnected")
    } else if has(&["busy", "in use", "exclusive", "notreadable"]) {
        Some("settings.micPreview.busy")
    } else if has(&["no-input", "unavailable", "not found", "no such", "notfound", "overconstrained"]) {
        Some("settings.micPreview.unavailable")
    } else {
        None
    }
}

/// The helper's `mic-permission` answer as the strip's permission state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Perm {
    #[default]
    Unknown,
    Granted,
    Denied,
}

impl Perm {
    pub fn parse(reply: &Value) -> Self {
        match reply["permission"].as_str() {
            Some("granted") => Self::Granted,
            Some("denied" | "restricted") => Self::Denied,
            _ => Self::Unknown,
        }
    }
}

/// Why Record is unavailable (voice-take.ts recordBlock), most specific first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordBlock {
    NoSong,
    Starting,
    Error,
    Perm,
    Missing,
}

pub struct Gate {
    pub song: bool,
    pub starting: bool,
    pub error: bool,
    pub perm: Perm,
    pub inputs_missing: bool,
}

pub fn record_block(gate: &Gate) -> Option<RecordBlock> {
    if !gate.song {
        Some(RecordBlock::NoSong)
    } else if gate.starting {
        Some(RecordBlock::Starting)
    } else if gate.error {
        Some(RecordBlock::Error)
    } else if gate.perm == Perm::Denied {
        Some(RecordBlock::Perm)
    } else if gate.inputs_missing {
        Some(RecordBlock::Missing)
    } else {
        None
    }
}

pub fn block_text(block: RecordBlock) -> Option<&'static str> {
    Some(match block {
        RecordBlock::NoSong => return None,
        RecordBlock::Starting => "player.voice.recordWhyStarting",
        RecordBlock::Error => "player.voice.recordWhyError",
        RecordBlock::Perm => "player.voice.recordWhyPerm",
        RecordBlock::Missing => "player.voice.recordWhyMissing",
    })
}

/// What a failed voice request means to the strip. Helper failures arrive as their typed reason
/// (`busy`, `permission`, `device-lost`), never as prose.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Failure {
    Busy,
    Permission,
    DeviceLost,
    NoInput,
    NoBridge,
    Monitor,
    Generic,
}

pub fn classify_failure(reason: &str) -> Failure {
    match reason {
        "busy" => Failure::Busy,
        "permission" => Failure::Permission,
        "no-input" => Failure::NoInput,
        "device-lost" | "partial-device-lost" | "input-lost" => Failure::DeviceLost,
        // `Backend::voice` has no helper behind it (voice_command's own wording).
        "Voice is unavailable" => Failure::NoBridge,
        "monitor-failed" | "monitor-unavailable" => Failure::Monitor,
        _ => Failure::Generic,
    }
}

pub fn failure_key(failure: Failure) -> &'static str {
    match failure {
        Failure::Busy => "player.voice.errBusy",
        Failure::Permission => "player.voice.permNeeded",
        Failure::DeviceLost => "player.voice.errDeviceLost",
        Failure::NoInput => "player.voice.inputMissing",
        Failure::NoBridge => "player.voice.errNoBridge",
        Failure::Monitor => "player.voice.errMonitor",
        Failure::Generic => "player.voice.errGeneric",
    }
}

/// The transient take lane's failure text (voice-format.ts laneText); the conform worker reports its
/// own fixed codes, `cancelled` and the size limits.
pub fn lane_failure_key(reason: &str) -> &'static str {
    match reason {
        "cancelled" => "player.voice.laneCancelled",
        "Invalid conform duration or rate" => "player.voice.laneTooLong",
        "Conform cache full" | "Conform queue full" => "player.voice.laneMemory",
        _ => "player.voice.laneFailed",
    }
}

/// Clip tags: only what differs from the song, with units (voice-format.ts takeTags).
pub fn take_tags(tempo: f64, transpose: f64, shifted: bool, changed: bool) -> Vec<Text> {
    let mut tags = vec![];
    if (tempo - 1.).abs() > 1e-4 {
        tags.push(Text::with("player.voice.tagTempo", vec![("tempo", format!("{}", (tempo * 100.).round() as i64))]));
    }
    if transpose != 0. {
        tags.push(Text::with("player.voice.tagPitch", vec![("transpose", signed(transpose))]));
    }
    if shifted {
        tags.push(Text::key("player.voice.voiceShifted"));
    }
    if changed {
        tags.push(Text::key("player.voice.tagChanged"));
    }
    tags
}

pub fn signed(value: f64) -> String {
    if value > 0. {
        format!("+{value}")
    } else if value < 0. {
        format!("\u{2212}{}", -value)
    } else {
        "0".into()
    }
}

/// No peak of the take reaches the noise floor: nothing was recorded.
pub fn take_is_silent(peaks: &[f32]) -> bool {
    !peaks.is_empty() && peaks.iter().all(|peak| *peak < SILENT_PEAK)
}

/// The route line of the Voice track settings dialog (VoiceTrackSettings.tsx routeLine) while the
/// monitor runs: its input and output, the buffer and the round trip. GPUI's round trip is always an
/// estimate (nothing measures it against a loopback), so there is no measured variant.
pub fn route_line(device: &str, frames: u32, ms: f64, delayed: bool) -> Text {
    Text::with(
        if delayed { "player.voice.routeEstimatedDelayed" } else { "player.voice.routeEstimated" },
        vec![("device", device.into()), ("frames", frames.to_string()), ("ms", format!("{}", ms.round() as i64))],
    )
}

/// An edit from the Voice track settings dialog to the take's Pitch follow effect.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum EffectEdit {
    Toggle,
    /// Semitones, -12 to +12 as the slider offers.
    Offset(f64),
    PreserveFormants,
}

/// Apply `edit` to the Pitch follow slot. The offset and formants only change while the effect is on
/// (their controls are disabled otherwise); false when nothing changed.
pub fn edit_effects(effects: &mut [Effect], edit: EffectEdit) -> bool {
    let Some(slot) = effects.iter_mut().find(|slot| slot.id == "pitch-follow") else {
        return false;
    };
    match edit {
        EffectEdit::Toggle => slot.enabled = !slot.enabled,
        _ if !slot.enabled => return false,
        EffectEdit::Offset(semitones) => slot.params.manual_offset_semitones = semitones.round().clamp(-12., 12.),
        EffectEdit::PreserveFormants => slot.params.preserve_formants = !slot.params.preserve_formants,
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mic_list(uids: &[&str]) -> Vec<InputOption> {
        let devices: Vec<_> = uids
            .iter()
            .map(|uid| json!({"uid": uid, "label": uid, "channels": 1, "isDefault": false}))
            .collect();
        parse_inputs(&json!({ "devices": devices }))
    }

    #[test]
    fn microphone_failures_get_their_typed_text() {
        assert_eq!(mic_error_key("A microphone recording is already active"), Some("settings.micPreview.owner"));
        assert_eq!(mic_error_key("The input was disconnected"), Some("settings.mic.disconnected"));
        assert_eq!(mic_error_key("busy"), Some("settings.micPreview.busy"));
        assert_eq!(mic_error_key("Selected native input or channel is unavailable"), Some("settings.micPreview.unavailable"));
        assert_eq!(mic_error_key("something odd"), None);
    }

    #[test]
    fn an_unchanged_silent_meter_needs_no_redraw() {
        let mut meter = Meter::default();
        let before = meter_look(&meter, true);
        for _ in 0..5 {
            meter.feed(None, 0.1);
        }
        assert_eq!(meter_look(&meter, true), before, "silence after silence draws the same");
        meter.feed(Some(-20.), 0.1);
        assert_ne!(meter_look(&meter, true), before, "a level lights segments");
        let lit = meter_look(&meter, true);
        meter.feed(Some(-20.01), 0.1);
        assert_eq!(meter_look(&meter, true), lit, "a sub-pixel wobble in the same rounded level is not a redraw");
        meter.feed(Some(0.), 0.1);
        assert!(meter_look(&meter, true).2, "clipping lights the LED");
    }

    #[test]
    fn a_saved_mic_that_appears_later_is_what_record_uses() {
        // The song opened before the USB mic was plugged in: the saved choice is not in the list.
        let before = mic_list(&["builtin"]);
        assert_eq!(effective_input(&before, "usb", 0, None), ("builtin".to_owned(), 0));
        // The inventory event marks the list stale; once idle it is asked again and the mic is there.
        let mut refresh = Refresh::default();
        refresh.changed();
        assert!(refresh.request(false, false));
        let after = mic_list(&["builtin", "usb"]);
        assert_eq!(effective_input(&after, "usb", 0, None), ("usb".to_owned(), 0));
        // An empty list (nothing answered yet) never rewrites the saved choice.
        assert_eq!(effective_input(&[], "usb", 0, None), ("usb".to_owned(), 0));
    }

    #[test]
    fn saved_default_channel_falls_back_to_first_channel_when_default_becomes_mono() {
        let options = parse_inputs(&json!({"devices": [
            {"uid": "interface", "label": "Stereo interface", "channels": 2},
            {"uid": "built-in", "label": "Mono microphone", "channels": 1},
        ]}));
        assert_eq!(effective_input(&options, "", 1, Some("interface")), (String::new(), 1));
        assert_eq!(effective_input(&options, "", 1, Some("built-in")), (String::new(), 0));
        assert_eq!(effective_input(&options, "", 1, None), (String::new(), 1));
    }

    #[test]
    fn record_checks_for_a_late_saved_mic_without_an_inventory_event() {
        let before = mic_list(&["builtin"]);
        let mut refresh = Refresh::default();
        assert_eq!(effective_input(&before, "usb", 0, None).0, "builtin");
        assert!(!refresh.request(false, false), "no inventory event came");
        assert!(refresh.defer_capture(CaptureIntent::Record, &before, "usb", 0),
            "Record must wait for a fresh list before using the known fallback");
        let after = mic_list(&["builtin", "usb"]);
        assert_eq!(refresh.take_capture(), Some(CaptureIntent::Record));
        assert_eq!(effective_input(&after, "usb", 0, None), ("usb".to_owned(), 0));
        assert_eq!(refresh.take_capture(), None, "one reply consumes the Record intent");
        assert!(!refresh.defer_capture(CaptureIntent::Record, &after, "usb", 0),
            "a known saved input needs no new request");
    }

    #[test]
    fn refresh_waits_for_an_idle_capture_and_rearms_once() {
        let mut refresh = Refresh::default();
        assert!(!refresh.request(false, false), "nothing changed, nothing to ask");
        refresh.changed();
        assert!(!refresh.request(true, false), "a busy capture keeps it pending");
        assert!(!refresh.request(false, true), "a request already in flight is not doubled");
        assert!(!refresh.rearm(false, false), "no re-arm while the list is stale");
        assert!(refresh.request(false, false));
        assert!(!refresh.request(false, false), "asked once");
        assert!(!refresh.rearm(false, true), "the answer has not landed");
        assert!(!refresh.rearm(true, false));
        assert!(refresh.rearm(false, false));
        assert!(!refresh.rearm(false, false), "re-arm once");
        // A change while a request is in flight asks again after it lands.
        refresh.changed();
        assert!(!refresh.request(false, true));
        assert!(refresh.request(false, false));
    }

    #[test]
    fn failed_list_request_keeps_stale_state_without_retrying_on_ticks() {
        let mut refresh = Refresh::default();
        refresh.changed();
        assert!(refresh.request(false, false));
        refresh.failed();
        assert!(!refresh.rearm(false, false), "the old list cannot trigger a re-arm");
        assert!(!refresh.request(false, false), "a failed request does not retry on the next tick");
        refresh.changed();
        assert!(refresh.request(false, false), "a later inventory change permits a retry");
        refresh.failed();
        refresh.requested(); // The user explicitly asks for a fresh list.
        assert!(refresh.rearm(false, false));
        assert!(!refresh.request(false, false));
    }

    #[test]
    fn take_gain_follows_the_electron_scale() {
        assert_eq!(take_gain(0, false), 0.);
        assert_eq!(take_gain(100, true), 0.);
        assert!((take_gain(100, false) - 0.891).abs() < 1e-6);
        // 60 dB under the maximum at the bottom of the scale.
        assert!((take_gain_db(1).unwrap() - (20. * 0.891f64.log10() - 59.4)).abs() < 1e-9);
        assert!(take_gain(50, false) < take_gain(80, false));
        // The lane clamps above unity, so there is no boost to offer.
        assert!(take_gain(100, false) <= 1.);
    }

    #[test]
    fn meter_latches_clip_until_clicked_and_holds_the_peak() {
        let mut meter = Meter::default();
        meter.feed(Some(-6.), 0.1);
        assert!(!meter.clipped);
        meter.feed(Some(-30.), 0.1);
        // The marker fell 1 dB in 0.1 s from -6 and the live level is far below it.
        assert!((meter.peak - -7.).abs() < 1e-9);
        meter.feed(Some(-0.1), 0.1);
        assert!(meter.clipped);
        meter.feed(Some(-40.), 0.1);
        assert!(meter.clipped, "the clip light stays until it is clicked");
        meter.reset_clip();
        assert!(!meter.clipped);
        assert_eq!(meter.peak, meter.db);
        meter.feed(None, 0.1);
        assert_eq!((meter.db, meter.peak), (-120., -120.));
    }

    #[test]
    fn meter_segments_match_the_electron_bar() {
        let mut meter = Meter::default();
        meter.feed(Some(0.), 0.);
        let (on, peak) = meter.segments(true);
        assert_eq!((on, peak), (SEGMENTS, Some(SEGMENTS - 1)));
        assert_eq!(meter.segments(false), (0, None));
        assert!(meter.silent(false));
        meter.feed(Some(-60.), 0.);
        assert!(meter.silent(true));
        assert_eq!(meter_tip(&meter, true).key, "player.voice.meterNone");
        meter.feed(Some(-12.), 0.);
        let tip = meter_tip(&meter, true);
        assert_eq!(tip.key, "player.voice.meterTip");
        assert_eq!(tip.args[0].1, "\u{2212}12");
        assert_eq!(db_text(-80.), "\u{2212}\u{221e}");
        assert_eq!(db_text(0.2), "0");
    }

    #[test]
    fn inputs_group_channels_and_name_them() {
        let reply = json!({"ok": true, "devices": [
            {"uid": "a", "label": "Solo", "channels": 1, "channelLabels": []},
            {"uid": "b", "label": "Rack", "channels": 3, "channelLabels": ["Vocal", "", "Guitar"]},
            {"uid": "c", "label": "Dead", "channels": 0}
        ]});
        let options = parse_inputs(&reply);
        assert_eq!(options.len(), 4);
        assert_eq!(options[0].text.key, "player.voice.inputMono");
        assert!(!options[0].grouped);
        assert_eq!(options[1].text.key, "player.voice.inputChannelLabeled");
        assert_eq!(options[1].text.args[1].1, "Vocal");
        assert_eq!(options[2].text.key, "player.voice.inputChannel");
        assert_eq!(options[2].text.args[1].1, "2");
        assert!(options[2].grouped);
        let found = selected_input(&options, "b", 2, None).unwrap();
        assert_eq!((found.uid.as_str(), found.channel), ("b", 2));
        // An unknown channel falls back to the device's first one, an unknown device to the first input.
        assert_eq!(selected_input(&options, "b", 9, None).unwrap().channel, 0);
        assert_eq!(selected_input(&options, "gone", 0, None).unwrap().uid, "a");
        assert_eq!(selected_input(&options, "", 1, Some("b")).unwrap().channel, 1);
        assert!(selected_input(&[], "a", 0, None).is_none());
    }

    #[test]
    fn record_gate_has_one_reason_in_priority_order() {
        let gate = |song, starting, error, perm, missing| {
            record_block(&Gate { song, starting, error, perm, inputs_missing: missing })
        };
        assert_eq!(gate(false, true, true, Perm::Denied, true), Some(RecordBlock::NoSong));
        assert_eq!(gate(true, true, true, Perm::Denied, true), Some(RecordBlock::Starting));
        assert_eq!(gate(true, false, true, Perm::Denied, true), Some(RecordBlock::Error));
        assert_eq!(gate(true, false, false, Perm::Denied, true), Some(RecordBlock::Perm));
        assert_eq!(gate(true, false, false, Perm::Unknown, true), Some(RecordBlock::Missing));
        assert_eq!(gate(true, false, false, Perm::Granted, false), None);
        assert_eq!(block_text(RecordBlock::Perm), Some("player.voice.recordWhyPerm"));
        assert_eq!(block_text(RecordBlock::NoSong), None);
        assert_eq!(Perm::parse(&json!({"permission": "denied"})), Perm::Denied);
        assert_eq!(Perm::parse(&json!({"permission": "granted"})), Perm::Granted);
        assert_eq!(Perm::parse(&json!({"permission": "undetermined"})), Perm::Unknown);
    }

    #[test]
    fn failures_map_on_the_typed_reason_not_on_prose() {
        assert_eq!(classify_failure("busy"), Failure::Busy);
        assert_eq!(classify_failure("permission"), Failure::Permission);
        assert_eq!(classify_failure("partial-device-lost"), Failure::DeviceLost);
        assert_eq!(classify_failure("no-input"), Failure::NoInput);
        assert_eq!(failure_key(Failure::NoInput), "player.voice.inputMissing");
        assert_eq!(classify_failure("Voice is unavailable"), Failure::NoBridge);
        assert_eq!(classify_failure("The input is busy"), Failure::Generic);
        assert_eq!(failure_key(Failure::Busy), "player.voice.errBusy");
        // The lane reasons come from the conform worker's own error text.
        let cancelled = crate::voice::conform::Cancellation::default();
        cancelled.cancel();
        let error = cancelled.check().unwrap_err().to_string();
        assert_eq!(lane_failure_key(&error), "player.voice.laneCancelled");
        assert_eq!(lane_failure_key("anything else"), "player.voice.laneFailed");
    }

    #[test]
    fn tags_name_only_what_differs() {
        assert!(take_tags(1., 0., false, false).is_empty());
        let tags = take_tags(0.9, -2., true, true);
        let keys: Vec<_> = tags.iter().map(|tag| tag.key).collect();
        assert_eq!(
            keys,
            ["player.voice.tagTempo", "player.voice.tagPitch", "player.voice.voiceShifted", "player.voice.tagChanged"]
        );
        assert_eq!(tags[0].args[0].1, "90");
        assert_eq!(tags[1].args[0].1, "\u{2212}2");
        assert!(take_is_silent(&[0.001, 0.002]));
        assert!(!take_is_silent(&[0.001, 0.5]));
        assert!(!take_is_silent(&[]), "a take without peaks yet is not called silent");
    }

    #[test]
    fn effect_edits_stay_in_range_and_need_the_effect_on() {
        let mut effects = crate::voice::sidecar::default_effects();
        assert!(edit_effects(&mut effects, EffectEdit::Offset(40.)));
        assert_eq!(effects[0].params.manual_offset_semitones, 12.);
        assert!(edit_effects(&mut effects, EffectEdit::Offset(-2.4)));
        assert_eq!(effects[0].params.manual_offset_semitones, -2.);
        assert!(edit_effects(&mut effects, EffectEdit::PreserveFormants));
        assert!(effects[0].params.preserve_formants);
        assert!(edit_effects(&mut effects, EffectEdit::Toggle));
        assert!(!effects[0].enabled);
        // Bypassed: the offset and formants controls are disabled, so they change nothing.
        assert!(!edit_effects(&mut effects, EffectEdit::Offset(5.)));
        assert!(!edit_effects(&mut effects, EffectEdit::PreserveFormants));
        assert_eq!((effects[0].params.manual_offset_semitones, effects[0].params.preserve_formants), (-2., true));
        // The sidecar accepts what the dialog produces.
        crate::voice::sidecar::validate_effects(&effects).unwrap();
        assert!(!edit_effects(&mut [], EffectEdit::Toggle));
    }

    #[test]
    fn route_line_names_the_estimate_and_the_late_marker() {
        let line = route_line("A \u{2192} B", 128, 11.6, false);
        assert_eq!(line.key, "player.voice.routeEstimated");
        assert_eq!(line.args[2].1, "12");
        assert_eq!(route_line("A", 64, 4., true).key, "player.voice.routeEstimatedDelayed");
    }
}
