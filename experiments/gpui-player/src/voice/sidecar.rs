//! Electron's additive v1 format. Keep the original JSON tree so unknown additive
//! metadata (including nested metadata) survives read/edit/write without loss.
use super::{Result, invalid};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{fs, io, path::Path};
#[cfg(any(windows, test))]
use std::time::Duration;

pub const ANCHORS_MAX: usize = 20_000;
pub const EFFECTS_MAX: usize = 16;
pub const SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Publish a synced file from the same directory in one atomic replacement.
pub(super) fn replace(temp: &Path, dest: &Path) -> io::Result<()> {
    #[cfg(windows)]
    return retry_windows_replace(|| fs::rename(temp, dest), std::thread::sleep);
    #[cfg(not(windows))]
    fs::rename(temp, dest)
}

#[cfg(any(windows, test))]
fn retry_windows_replace(
    mut replace: impl FnMut() -> io::Result<()>,
    mut wait: impl FnMut(Duration),
) -> io::Result<()> {
    // Scanners may deny replacement while holding the existing sidecar. Keep
    // that recovery record in place and retry the same rename for up to 385 ms.
    let mut backoff = [10, 25, 50, 100, 200].into_iter();
    loop {
        match replace() {
            // ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION.
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32 | 33)) => {
                let Some(ms) = backoff.next() else {
                    return Err(error);
                };
                wait(Duration::from_millis(ms));
            }
            result => return result,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EffectParams {
    pub manual_offset_semitones: f64,
    pub preserve_formants: bool,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Effect {
    pub id: String,
    pub enabled: bool,
    pub params: EffectParams,
}
pub fn default_effects() -> Vec<Effect> {
    vec![Effect {
        id: "pitch-follow".into(),
        enabled: true,
        params: EffectParams {
            manual_offset_semitones: 0.,
            preserve_formants: false,
        },
    }]
}
pub fn validate_effects(effects: &[Effect]) -> Result<()> {
    if effects.len() > EFFECTS_MAX
        || effects.len() > 1
        || effects.iter().any(|e| {
            e.id != "pitch-follow"
                || !e.params.manual_offset_semitones.is_finite()
                || e.params.manual_offset_semitones.abs() > 24.
        })
    {
        return Err(invalid("Invalid take effects"));
    }
    Ok(())
}
pub fn parse_effects(value: &Value) -> Result<Vec<Effect>> {
    let effects: Vec<Effect> = serde_json::from_value(value.clone())?;
    validate_effects(&effects)?;
    Ok(effects)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Anchor {
    pub take_frame: u64,
    pub project_frame: u64,
}
pub fn validate_anchors(points: &[Anchor]) -> Result<()> {
    if points.is_empty()
        || points.len() > ANCHORS_MAX
        || points[0].take_frame != 0
        || points
            .iter()
            .any(|p| p.take_frame > SAFE_INTEGER || p.project_frame > SAFE_INTEGER)
        || points
            .windows(2)
            .any(|p| p[0].take_frame >= p[1].take_frame || p[0].project_frame >= p[1].project_frame)
    {
        return Err(invalid("Invalid take anchors"));
    }
    Ok(())
}

pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}
pub(super) fn number(value: &Value, name: &str) -> Result<f64> {
    value[name]
        .as_f64()
        .filter(|n| n.is_finite())
        .ok_or_else(|| invalid("Invalid take number"))
}
pub(super) fn uint(value: &Value, name: &str) -> Result<u64> {
    // JS validators accept 1.0 as an integer too.
    let n = number(value, name)?;
    if n < 0. || n.fract() != 0. || n > SAFE_INTEGER as f64 {
        return Err(invalid("Invalid take integer"));
    }
    Ok(n as u64)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Sidecar(Value);
/// A list holds metadata only. Twenty thousand anchors per take belong to the
/// selected take, never every row in the library (ADR 0019 memory budget).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub take_id: String,
    pub song_id: String,
    pub created_at: String,
    pub start_position_sec: f64,
    pub user_offset_sec: f64,
    pub duration_sec: f64,
    pub status: String,
    pub name: Option<String>,
    pub tempo: f64,
    pub transpose_semitones: f64,
    pub settings_changed: bool,
    pub timeline_approximate: bool,
    pub effects: Vec<Effect>,
}
impl Sidecar {
    pub fn summary(&self) -> Result<Summary> {
        let v = self.value();
        Ok(Summary {
            take_id: self.take_id().into(),
            song_id: self.song_id().into(),
            created_at: v["createdAt"].as_str().unwrap().into(),
            start_position_sec: number(v, "startPositionSec")?,
            user_offset_sec: v["userOffsetSec"].as_f64().unwrap_or(0.),
            duration_sec: number(v, "durationSec")?,
            status: v["status"].as_str().unwrap().into(),
            name: v["name"].as_str().map(Into::into),
            tempo: number(&v["settings"][0], "tempo")?,
            transpose_semitones: number(&v["settings"][0], "transposeSemitones")?,
            settings_changed: v["settings"].as_array().unwrap().len() > 1,
            timeline_approximate: v["timelineApproximate"] == true || v.get("anchors").is_none(),
            effects: self.effects()?,
        })
    }
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        Self::new(serde_json::from_slice(bytes)?)
    }
    pub fn new(value: Value) -> Result<Self> {
        let s = Self(value);
        let v = &s.0;
        if v["version"].as_u64() != Some(1)
            || !valid_id(s.take_id())
            || !valid_id(s.song_id())
            || v["channels"].as_u64() != Some(1)
            || v["audio"]["format"] != "wav-pcm16"
            || v["audio"]["fileName"] != format!("{}.wav", s.take_id())
        {
            return Err(invalid("Invalid take identity"));
        }
        for key in ["songTitle", "songArtist", "createdAt"] {
            if !v[key].is_string() {
                return Err(invalid("Invalid take text"));
            }
        }
        for key in ["startPositionSec", "durationSec"] {
            if number(v, key)? < 0. {
                return Err(invalid("Invalid take duration"));
            }
        }
        if !(8000..=768000).contains(&uint(v, "sampleRate")?)
            || !v["input"]["deviceName"].is_string()
            || !v["monitoring"].is_boolean()
            || !matches!(
                v["latencySource"].as_str(),
                Some("reported" | "measured-trim")
            )
            || !matches!(
                v["status"].as_str(),
                Some("complete" | "recovered" | "partial-device-lost" | "partial-error")
            )
            || !(v["name"].is_null() || v["name"].is_string())
            || !(v["audio"]["checksum"].is_null() || v["audio"]["checksum"].is_string())
            || !(v["matchPercent"].is_null()
                || v["matchPercent"]
                    .as_f64()
                    .is_some_and(|n| n.is_finite() && (0. ..=100.).contains(&n)))
        {
            return Err(invalid("Invalid take metadata"));
        }
        uint(&v["input"], "channelIndex")?;
        uint(&v["audio"], "byteSize")?;
        for key in [
            "inputLatencyFrames",
            "outputLatencyFrames",
            "graphLatencyFrames",
        ] {
            uint(v, key)?;
        }
        if let Some(offset) = v.get("userOffsetSec") {
            if !offset
                .as_f64()
                .is_some_and(|n| n.is_finite() && n.abs() <= 36000.)
            {
                return Err(invalid("Invalid take offset"));
            }
        }
        if let Some(estimate) = v.get("placementEstimated") {
            if !matches!(
                estimate.as_str(),
                Some("latency-unreported" | "latency-not-settled")
            ) {
                return Err(invalid("Invalid placement estimate"));
            }
        }
        if v.get("timelineApproximate")
            .is_some_and(|n| !n.is_boolean())
        {
            return Err(invalid("Invalid timeline marker"));
        }
        let settings = v["settings"]
            .as_array()
            .filter(|a| !a.is_empty() && a.len() <= ANCHORS_MAX)
            .ok_or_else(|| invalid("Invalid take settings"))?;
        let mut last = -1.;
        for (i, p) in settings.iter().enumerate() {
            let at = number(p, "atSec")?;
            if at < last
                || (i == 0 && at != 0.)
                || !(0.25..=4.).contains(&number(p, "tempo")?)
                || number(p, "transposeSemitones")?.abs() > 24.
            {
                return Err(invalid("Invalid take settings"));
            }
            last = at;
        }
        if v.get("anchors").is_some() {
            validate_anchors(&s.anchors()?.unwrap())?;
        }
        if let Some(effects) = v.get("effects") {
            parse_effects(effects)?;
        }
        Ok(s)
    }
    pub fn value(&self) -> &Value {
        &self.0
    }
    pub fn bytes(&self) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec_pretty(&self.0)?)
    }
    pub fn take_id(&self) -> &str {
        self.0["takeId"].as_str().unwrap_or("")
    }
    pub fn song_id(&self) -> &str {
        self.0["songId"].as_str().unwrap_or("")
    }
    pub fn sample_rate(&self) -> u32 {
        self.0["sampleRate"].as_f64().unwrap() as u32
    }
    pub fn effects(&self) -> Result<Vec<Effect>> {
        self.0
            .get("effects")
            .map(parse_effects)
            .unwrap_or_else(|| Ok(default_effects()))
    }
    pub fn anchors(&self) -> Result<Option<Vec<Anchor>>> {
        self.0
            .get("anchors")
            .map(|v| {
                let points = v
                    .as_array()
                    .ok_or_else(|| invalid("Invalid take anchors"))?;
                points
                    .iter()
                    .map(|p| {
                        let object = p
                            .as_object()
                            .ok_or_else(|| invalid("Invalid take anchor"))?;
                        if object
                            .keys()
                            .any(|k| k != "takeFrame" && k != "projectFrame")
                        {
                            return Err(invalid("Invalid take anchor field"));
                        }
                        Ok(Anchor {
                            take_frame: uint(p, "takeFrame")?,
                            project_frame: uint(p, "projectFrame")?,
                        })
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()
    }
    pub fn edit(&self, edit: impl FnOnce(&mut Value)) -> Result<Self> {
        let mut value = self.0.clone();
        edit(&mut value);
        Self::new(value)
    }
    pub fn recovered(
        song_id: &str,
        take_id: &str,
        rate: u32,
        frames: u64,
        bytes: u64,
        created_at: &str,
    ) -> Result<Self> {
        Self::new(
            json!({"version":1,"takeId":take_id,"songId":song_id,"songTitle":"","songArtist":"",
            "createdAt":created_at,"startPositionSec":0,"durationSec":frames as f64 / rate as f64,
            "sampleRate":rate,"channels":1,"inputLatencyFrames":0,"outputLatencyFrames":0,"graphLatencyFrames":0,
            "latencySource":"measured-trim","input":{"deviceName":"","channelIndex":0},
            "settings":[{"atSec":0,"tempo":1,"transposeSemitones":0}],"matchPercent":null,"monitoring":false,
            "status":"recovered","name":null,"audio":{"fileName":format!("{take_id}.wav"),"format":"wav-pcm16","byteSize":bytes,"checksum":null}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sharing_violations_retry_the_same_atomic_replace() {
        let root = super::super::store::tests::scratch();
        let dest = root.join("take.json");
        let temp = root.join("publish.tmp");
        fs::write(&dest, b"recovery").unwrap();
        fs::write(&temp, b"finished").unwrap();
        let mut errors = [32, 5, 33, 32, 32].into_iter();
        let mut waits = Vec::new();
        retry_windows_replace(
            || match errors.next() {
                Some(code) => Err(io::Error::from_raw_os_error(code)),
                None => fs::rename(&temp, &dest),
            },
            |delay| {
                assert_eq!(fs::read(&dest).unwrap(), b"recovery");
                assert_eq!(fs::read(&temp).unwrap(), b"finished");
                waits.push(delay.as_millis());
            },
        )
        .unwrap();
        assert_eq!(waits, [10, 25, 50, 100, 200]);
        assert_eq!(fs::read(&dest).unwrap(), b"finished");
        assert!(!temp.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replace_stops_on_permanent_error_or_exhausted_backoff() {
        for (code, expected_attempts, expected_wait_ms) in [(3, 1, 0), (32, 6, 385)] {
            let mut attempts = 0;
            let mut wait_ms = 0;
            let error = retry_windows_replace(
                || {
                    attempts += 1;
                    Err(io::Error::from_raw_os_error(code))
                },
                |delay| wait_ms += delay.as_millis(),
            )
            .unwrap_err();
            assert_eq!(error.raw_os_error(), Some(code));
            assert_eq!(attempts, expected_attempts);
            assert_eq!(wait_ms, expected_wait_ms);
        }
    }

    #[test]
    fn gpui_fixture_matches_rust_sidecar_writer() {
        let output = Sidecar::recovered("song-gpui", "gpui-take", 48000, 48000, 96044, "2026-12-17T00:00:00.000Z").unwrap().edit(|v| {
            v["songTitle"] = json!("夜に駆ける 🎵"); v["songArtist"] = json!("Певица");
            v["startPositionSec"] = json!(12); v["inputLatencyFrames"] = json!(128);
            v["outputLatencyFrames"] = json!(256); v["graphLatencyFrames"] = json!(64);
            v["latencySource"] = json!("reported"); v["input"] = json!({"deviceName":"Микрофон 日本語","channelIndex":0});
            v["settings"] = json!([{"atSec":0,"tempo":1,"transposeSemitones":-2}]);
            v["effects"] = json!([{"id":"pitch-follow","enabled":false,"params":{"manualOffsetSemitones":2,"preserveFormants":true}}]);
            v["anchors"] = json!([{"takeFrame":0,"projectFrame":576000},{"takeFrame":48000,"projectFrame":624000}]);
            v["matchPercent"] = json!(97.5); v["monitoring"] = json!(true); v["status"] = json!("complete"); v["name"] = json!("Вокал 🎤");
        }).unwrap();
        let fixture = Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/gpui-sidecar.json"
        ))
        .unwrap();
        // JSON numeric spelling is immaterial to TS; compare through decoded JS
        // compatible values after normalizing the one duration floating point.
        assert_eq!(
            output.value()["durationSec"].as_f64(),
            fixture.value()["durationSec"].as_f64()
        );
        let output = output
            .edit(|v| v["durationSec"] = fixture.value()["durationSec"].clone())
            .unwrap();
        assert_eq!(Sidecar::parse(&output.bytes().unwrap()).unwrap(), fixture);
    }
    #[test]
    fn electron_roundtrip_preserves_every_field() {
        for bytes in [
            include_bytes!("../../tests/fixtures/voice-takes/electron-complete.json").as_slice(),
            include_bytes!("../../tests/fixtures/voice-takes/electron-legacy.json").as_slice(),
        ] {
            let original: Value = serde_json::from_slice(bytes).unwrap();
            let sidecar = Sidecar::parse(bytes).unwrap();
            assert_eq!(
                serde_json::from_slice::<Value>(&sidecar.bytes().unwrap()).unwrap(),
                original
            );
        }
    }
    #[test]
    fn effect_validation_matches_shared_vectors() {
        let cases: Value = serde_json::from_slice(include_bytes!(
            "../../tests/fixtures/voice-takes/effects.json"
        ))
        .unwrap();
        for c in cases.as_array().unwrap() {
            assert_eq!(
                parse_effects(&c["effects"]).is_ok(),
                c["valid"].as_bool().unwrap(),
                "{}",
                c["name"]
            );
        }
    }
    #[test]
    fn malformed_identity_and_anchors_are_rejected() {
        let s = Sidecar::parse(include_bytes!(
            "../../tests/fixtures/voice-takes/electron-complete.json"
        ))
        .unwrap();
        for (key, value) in [
            ("takeId", json!("../escape")),
            ("effects", Value::Null),
            (
                "anchors",
                json!([{ "takeFrame": 0,"projectFrame":0,"extra":true }]),
            ),
            (
                "anchors",
                json!([{ "takeFrame": 0,"projectFrame":0 },{"takeFrame":0,"projectFrame":1}]),
            ),
        ] {
            assert!(s.edit(|v| v[key] = value).is_err());
        }
        assert_eq!(
            Sidecar::parse(include_bytes!(
                "../../tests/fixtures/voice-takes/electron-legacy.json"
            ))
            .unwrap()
            .effects()
            .unwrap(),
            default_effects()
        );
    }
}
