//! Audio buffer size: choices, per-device preferences and the helper's receipt.
//!
//! The Rust twin of `src/shared/audio-buffer.ts`: the same power-of-two sizes, the same
//! default, the same per-device map and the same "every target device must accept the size"
//! rule. The map lives in GPUI's `audio.json` under `bufferFrames` and is sent to the audio
//! helper with the `buffers-*` commands (ADR 0019, "Buffer size (macOS)").
use crate::audio_devices::{Device, Inventory};
use serde_json::Value;
use std::collections::BTreeMap;

pub const DEFAULT_FRAMES: u32 = 128;
pub const SIZES: [u32; 9] = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096];
/// `<device uid> -> frames`, only valid sizes (see [`preferences`]).
pub type Preferences = BTreeMap<String, u32>;
/// The helper rejects a device token above this many bytes (`protocol::uid_token`).
const WIRE_UID_LIMIT: usize = 1800;
/// Saved devices kept, and replayed to the helper at once. The whole sequence is one burst on the
/// integration queue (128 requests), so it must stay well below it; the saved file is held to the same bound.
pub const MAX_SAVED: usize = 100;

/// A device's supported buffer sizes (`bufferMin`, `bufferMax`, `bufferFundamental`).
/// All zero means the host did not report a range.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Range {
    pub minimum: u32,
    pub maximum: u32,
    pub fundamental: u32,
}

pub fn valid_size(frames: u64) -> bool {
    SIZES.iter().any(|size| u64::from(*size) == frames)
}

/// Main's filter: an object of non-empty, NUL-free UIDs (at most 4096 bytes) with a valid size,
/// at most 256 entries. Anything else is dropped, never repaired.
pub fn preferences(value: &Value) -> Preferences {
    let Some(map) = value.as_object() else { return Preferences::new() };
    map.iter()
        .filter(|(uid, frames)| {
            !uid.is_empty() && uid.len() <= 4096 && !uid.contains('\0') && frames.as_u64().is_some_and(valid_size)
        })
        .take(256)
        .map(|(uid, frames)| (uid.clone(), frames.as_u64().unwrap() as u32))
        .collect()
}

/// The devices a size applies to: the selected (else default) output and the selected (else
/// default) input, each once.
pub fn target_uids(inventory: &Inventory, output: &str, input: &str) -> Vec<String> {
    let known = |uid: &str| !uid.is_empty() && inventory.devices.iter().any(|d| d.uid == uid);
    let output = if known(output) { output } else { inventory.default_output.as_str() };
    let input = if known(input) { input } else { inventory.default_input.as_str() };
    let mut targets: Vec<String> = vec![];
    for uid in [output, input] {
        if !uid.is_empty() && !targets.iter().any(|t| t == uid) {
            targets.push(uid.to_owned());
        }
    }
    targets
}

/// The sizes every target device accepts. Empty when there is no device or one reports no range.
pub fn choices(devices: &[&Device]) -> Vec<u32> {
    if devices.is_empty() {
        return vec![];
    }
    SIZES
        .into_iter()
        .filter(|frames| {
            devices.iter().all(|device| {
                let b = device.buffer;
                b.minimum > 0
                    && b.maximum >= b.minimum
                    && *frames >= b.minimum
                    && *frames <= b.maximum
                    && (b.fundamental == 0 || frames % b.fundamental == 0)
            })
        })
        .collect()
}

/// One buffer's duration: `1.33`, or `1.33–2.67` when the devices run at different rates, or `—`.
pub fn milliseconds(frames: u32, devices: &[&Device]) -> String {
    let mut durations: Vec<(f64, String)> = vec![];
    for device in devices {
        if device.sample_rate.is_finite() && device.sample_rate > 0. {
            let text = format!("{:.2}", 1000. * f64::from(frames) / device.sample_rate);
            if !durations.iter().any(|(_, known)| *known == text) {
                durations.push((text.parse().unwrap_or(0.), text));
            }
        }
    }
    durations.sort_by(|a, b| a.0.total_cmp(&b.0));
    match durations.as_slice() {
        [] => "—".into(),
        [only] => only.1.clone(),
        [first, .., last] => format!("{}–{}", first.1, last.1),
    }
}

/// What the Buffer size control shows: `Some(frames)` when every target has the same saved
/// size (the default when it has none), `None` when they differ ("Mixed buffer sizes").
pub fn shown_size(saved: &Preferences, targets: &[String]) -> Option<u32> {
    let mut sizes: Vec<u32> = targets.iter().map(|uid| saved.get(uid).copied().unwrap_or(DEFAULT_FRAMES)).collect();
    sizes.sort_unstable();
    sizes.dedup();
    match sizes.as_slice() {
        [] => Some(DEFAULT_FRAMES),
        [only] => Some(*only),
        _ => None,
    }
}

/// The preferences with `frames` set for every target.
pub fn with_size(saved: &Preferences, targets: &[String], frames: u32) -> Preferences {
    let mut next = saved.clone();
    for uid in targets {
        next.insert(uid.clone(), frames);
    }
    next
}

/// Why the helper did not apply the saved size yet or at all.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    /// A take is recording: the size applies as soon as it stops.
    TakeRecording,
    /// Not macOS CoreAudio.
    UnsupportedPlatform,
}

/// The helper's `buffers` / `buffers-apply` receipt, reduced to what the UI says.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Status {
    pub ok: bool,
    pub pending: bool,
    pub reason: Option<Reason>,
    /// Typed text only: the raw helper error is never shown.
    pub failed: bool,
    pub preferences: Preferences,
    pub output_requested: u32,
    pub output_obtained: u32,
    pub input_requested: u32,
    pub input_obtained: u32,
}

impl Status {
    pub fn parse(receipt: &Value) -> Self {
        let frames = |key: &str| receipt[key].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(0);
        let reason = match receipt["reason"].as_str() {
            Some("take-recording") => Some(Reason::TakeRecording),
            Some("unsupported-platform") => Some(Reason::UnsupportedPlatform),
            _ => None,
        };
        let ok = receipt["ok"] == true;
        Self {
            ok,
            pending: receipt["pending"] == true,
            reason,
            failed: !ok && reason != Some(Reason::UnsupportedPlatform),
            preferences: preferences(&receipt["preferences"]),
            output_requested: frames("outputRequestedFrames"),
            output_obtained: frames("outputBufferFrames"),
            input_requested: frames("inputRequestedFrames"),
            input_obtained: frames("inputBufferFrames"),
        }
    }
    pub fn unsupported(&self) -> bool {
        self.reason == Some(Reason::UnsupportedPlatform)
    }
}

/// The `buffers-begin`, `buffers-add` x n, `buffers-apply` sequence for a whole map. Entries whose
/// device token the wire cannot carry are left out, as the helper would refuse the sequence.
pub fn commands(map: &Preferences) -> Vec<crate::voice::protocol::Command> {
    use crate::voice::protocol::Command;
    let entries: Vec<_> = map.iter().filter(|(uid, _)| !uid.is_empty() && uid.len() <= WIRE_UID_LIMIT).take(MAX_SAVED).collect();
    let mut sequence = vec![Command::BuffersBegin(entries.len() as u32)];
    sequence.extend(entries.into_iter().map(|(uid, frames)| Command::BuffersAdd { uid: uid.clone(), frames: *frames }));
    sequence.push(Command::BuffersApply);
    sequence
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn device(uid: &str, rate: f64, minimum: u32, maximum: u32, fundamental: u32) -> Device {
        Device {
            uid: uid.into(),
            label: uid.into(),
            inputs: 2,
            outputs: 2,
            sample_rate: rate,
            buffer: Range { minimum, maximum, fundamental },
            ..Default::default()
        }
    }

    #[test]
    fn preferences_keep_only_what_main_keeps() {
        let raw = json!({"a": 256, "": 128, "b": 100, "c": "128", "d": 4096, "e\u{0}": 64, "f": 8192});
        let kept = preferences(&raw);
        assert_eq!(kept, BTreeMap::from([("a".to_owned(), 256), ("d".to_owned(), 4096)]));
        assert!(preferences(&json!([1, 2])).is_empty() && preferences(&Value::Null).is_empty());
        let many: serde_json::Map<String, Value> = (0..300).map(|n| (format!("u{n:03}"), json!(128))).collect();
        assert_eq!(preferences(&Value::Object(many)).len(), 256);
    }

    #[test]
    fn choices_need_every_target_to_accept_the_size() {
        let a = device("a", 48000., 16, 4096, 0);
        let b = device("b", 44100., 64, 512, 32);
        assert_eq!(choices(&[&a]), SIZES);
        assert_eq!(choices(&[&a, &b]), [64, 128, 256, 512]);
        assert!(choices(&[]).is_empty());
        // A device that reports no range means no choice, never a guessed one.
        assert!(choices(&[&device("c", 48000., 0, 0, 0)]).is_empty());
        assert!(choices(&[&device("d", 48000., 128, 64, 0)]).is_empty());
    }

    #[test]
    fn milliseconds_show_one_value_a_range_or_a_dash() {
        let a = device("a", 48000., 16, 4096, 0);
        let b = device("b", 44100., 16, 4096, 0);
        assert_eq!(milliseconds(128, &[&a]), "2.67");
        assert_eq!(milliseconds(128, &[&a, &b]), "2.67–2.90");
        assert_eq!(milliseconds(128, &[&a, &a]), "2.67");
        assert_eq!(milliseconds(128, &[&device("x", 0., 1, 2, 0)]), "—");
        assert_eq!(milliseconds(128, &[]), "—");
    }

    #[test]
    fn targets_resolve_defaults_and_dedupe() {
        let inventory = Inventory {
            devices: vec![device("out", 48000., 16, 4096, 0), device("in", 48000., 16, 4096, 0)],
            default_output: "out".into(),
            default_input: "in".into(),
        };
        assert_eq!(target_uids(&inventory, "", ""), ["out", "in"]);
        assert_eq!(target_uids(&inventory, "in", "in"), ["in"]);
        // A saved device that vanished falls back to the default, as the desktop does.
        assert_eq!(target_uids(&inventory, "gone", "in"), ["out", "in"]);
        assert!(target_uids(&Inventory::default(), "x", "y").is_empty());
    }

    #[test]
    fn shown_size_is_mixed_when_targets_differ() {
        let targets = vec!["out".to_owned(), "in".to_owned()];
        assert_eq!(shown_size(&Preferences::new(), &targets), Some(DEFAULT_FRAMES));
        let saved = BTreeMap::from([("out".to_owned(), 256)]);
        assert_eq!(shown_size(&saved, &targets), None);
        assert_eq!(shown_size(&with_size(&saved, &targets, 64), &targets), Some(64));
        assert_eq!(shown_size(&saved, &[]), Some(DEFAULT_FRAMES));
    }

    #[test]
    fn receipts_name_pending_unsupported_and_failed_without_raw_text() {
        let pending = Status::parse(&json!({"ok": true, "pending": true, "reason": "take-recording", "error": "",
            "preferences": {"u": 256}, "outputRequestedFrames": 256, "outputBufferFrames": 256,
            "inputRequestedFrames": 128, "inputBufferFrames": 128}));
        assert!(pending.ok && pending.pending && pending.reason == Some(Reason::TakeRecording));
        assert_eq!((pending.output_obtained, pending.input_requested), (256, 128));
        let unsupported = Status::parse(&json!({"ok": false, "reason": "unsupported-platform", "error": "Buffer size requires CoreAudio"}));
        assert!(unsupported.unsupported() && !unsupported.failed);
        let failed = Status::parse(&json!({"ok": false, "reason": "", "error": "/Users/someone/path"}));
        assert!(failed.failed && !failed.unsupported());
    }

    #[test]
    fn the_command_sequence_counts_only_carriable_devices() {
        use crate::voice::protocol::Command;
        let map = BTreeMap::from([("a".to_owned(), 64), ("x".repeat(1801), 128)]);
        let lines: Vec<_> = commands(&map).iter().map(|c| c.line().unwrap()).collect();
        assert_eq!(lines, ["buffers-begin 1", "buffers-add 61 64", "buffers-apply"]);
        assert_eq!(commands(&Preferences::new()), [Command::BuffersBegin(0), Command::BuffersApply]);
        // A file with far more devices than anyone has never overflows the request queue.
        let many: Preferences = (0..400).map(|n| (format!("d{n:03}"), 128)).collect();
        let sequence = commands(&many);
        assert_eq!(sequence.len(), MAX_SAVED + 2);
        assert!(sequence.len() < 128);
        assert_eq!(sequence[0], Command::BuffersBegin(MAX_SAVED as u32));
    }
}
