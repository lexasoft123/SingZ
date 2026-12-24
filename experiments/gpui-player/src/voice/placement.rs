//! Wall-clock latency trim precedes historical timeline lookup. Input and output
//! may have different sample rates; never subtract song seconds at today's tempo.
use super::{
    Result, invalid,
    protocol::counter,
    sidecar::{ANCHORS_MAX, Anchor},
};
use serde_json::Value;

#[derive(Clone, Copy, Debug)]
pub struct Latency {
    pub input_frames: f64,
    pub output_frames: f64,
    pub graph_frames: f64,
    pub input_rate: f64,
    pub output_rate: f64,
}
impl Latency {
    pub fn aligned_host_ns(self, host: u64) -> Result<u64> {
        if host == 0
            || !self.input_rate.is_finite()
            || self.input_rate <= 0.
            || !self.output_rate.is_finite()
            || self.output_rate <= 0.
            || [self.input_frames, self.output_frames, self.graph_frames]
                .iter()
                .any(|n| !n.is_finite() || *n < 0.)
        {
            return Err(invalid("Clock unavailable"));
        }
        let trim = ((self.input_frames / self.input_rate
            + (self.output_frames + self.graph_frames) / self.output_rate)
            * 1e9)
            .round();
        if !trim.is_finite() || trim >= host as f64 {
            return Err(invalid("Clock unavailable"));
        }
        Ok(host - trim as u64)
    }
}

#[derive(Clone, Debug)]
pub struct Presentation {
    pub found: bool,
    pub paused: bool,
    pub non_affine: bool,
    pub generation: u64,
    pub song_seconds: f64,
    pub rate: f64,
    pub sample_rate: f64,
    pub output_latency: Option<f64>,
    pub graph_latency: f64,
    pub discontinuity: u64,
    pub fault: Option<u64>,
    pub mapping_start_host_ns: Option<u64>,
    pub mapping_start_song_seconds: Option<f64>,
    pub transpose: Option<f64>,
}
impl Presentation {
    pub fn parse(v: &Value, expected_generation: u64) -> Result<Self> {
        let generation = counter(v, "generation")?;
        let found = v["found"]
            .as_bool()
            .ok_or_else(|| invalid("Missing presentation coverage"))?;
        // Native history misses have no point generation (often zero), but
        // carry the current graph as latestGeneration. They may be retried;
        // an actually found point from an old graph must never be accepted.
        if generation != expected_generation
            && (found || counter(v, "latestGeneration").ok() != Some(expected_generation))
        {
            return Err(invalid("Stale presentation generation"));
        }
        let optional = |key| v[key].as_f64().filter(|n| n.is_finite() && *n >= 0.);
        let p = Self {
            found,
            paused: v["paused"].as_bool().unwrap_or(false),
            non_affine: v["seekDuringCallback"] == true || v["nonAffine"] == true,
            generation,
            song_seconds: optional("songSeconds").unwrap_or(0.),
            rate: optional("rate").unwrap_or(1.),
            sample_rate: optional("sampleRate").unwrap_or(0.),
            output_latency: optional("outputLatencyFrames"),
            graph_latency: optional("graphLatencyFrames").unwrap_or(0.),
            discontinuity: counter(v, "discontinuitySerial").unwrap_or(0),
            fault: counter(v, "faultSerial").ok(),
            mapping_start_host_ns: counter(v, "mappingStartHostNs").ok(),
            mapping_start_song_seconds: optional("mappingStartSongSeconds"),
            transpose: v["transposeSemitones"]
                .as_f64()
                .filter(|n| n.is_finite() && n.abs() <= 24.),
        };
        if found
            && (optional("songSeconds").is_none()
                || p.sample_rate <= 0.
                || (!(0.25..=4.).contains(&p.rate) && !(p.paused && p.rate == 0.)))
        {
            return Err(invalid("Invalid presentation mapping"));
        }
        Ok(p)
    }
    pub fn covered(&self) -> bool {
        self.found && !self.paused && !self.non_affine
    }
    pub fn fault_since(&self, initial: &Self) -> bool {
        self.non_affine
            || match (initial.fault, self.fault) {
                (Some(a), Some(b)) => a != b,
                _ => self.discontinuity != initial.discontinuity,
            }
    }
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transport {
    pub state: String,
    pub seek_count: u64,
    pub loop_count: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopNote {
    Seek,
    Pause,
    SongEnd,
}
impl StopNote {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Seek => "seek",
            Self::Pause => "pause",
            Self::SongEnd => "song-end",
        }
    }
}
pub fn boundary(initial: &Transport, current: &Transport) -> Option<StopNote> {
    if current.state == "completed" {
        Some(StopNote::SongEnd)
    } else if matches!(current.state.as_str(), "paused" | "stopped") {
        Some(StopNote::Pause)
    } else if current.seek_count != initial.seek_count || current.loop_count != initial.loop_count {
        Some(StopNote::Seek)
    } else {
        None
    }
}
/// Capture-coordinate anchors, bounded independently of take duration.
pub fn append_anchor(anchors: &mut Vec<Anchor>, next: Anchor) -> Result<bool> {
    if let Some(last) = anchors.last() {
        if next.take_frame == last.take_frame {
            return if next.project_frame == last.project_frame {
                Ok(false)
            } else {
                Err(invalid("Regressing take timeline"))
            };
        }
        if next.take_frame < last.take_frame || next.project_frame <= last.project_frame {
            return Err(invalid("Regressing take timeline"));
        }
    } else if next.take_frame != 0 {
        return Err(invalid("Missing first take anchor"));
    }
    if anchors.len() >= ANCHORS_MAX {
        return Ok(false);
    }
    anchors.push(next);
    Ok(true)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trims_before_historical_rate_lookup() {
        let latency = Latency {
            input_frames: 480.,
            output_frames: 441.,
            graph_frames: 441.,
            input_rate: 48000.,
            output_rate: 44100.,
        };
        let host = 2_010_000_000;
        let aligned = latency.aligned_host_ns(host).unwrap();
        assert_eq!(aligned, 1_980_000_000);
        // Historical rate seam at 2s: a 30ms latency straddles the seam.
        let song_at = |ns: u64| {
            if ns < 2_000_000_000 {
                (ns as f64 / 1e9) * 0.5
            } else {
                1. + (ns - 2_000_000_000) as f64 / 1e9
            }
        };
        assert!((song_at(aligned) - 0.99).abs() < 0.001);
        assert!((song_at(host) - 0.99).abs() > 0.001);
    }
    #[test]
    fn faults_change_but_affine_tempo_seams_continue() {
        let mut a = Presentation::parse(&serde_json::json!({"found":true,"generation":3,"songSeconds":1,"sampleRate":48000,"rate":1,"faultSerial":2,"discontinuitySerial":2}), 3).unwrap();
        let initial = a.clone();
        a.discontinuity += 1;
        assert!(!a.fault_since(&initial));
        a.fault = Some(3);
        assert!(a.fault_since(&initial));
        assert!(
            Presentation::parse(&serde_json::json!({"generation":2,"found":false}), 3).is_err()
        );
        assert!(
            Presentation::parse(
                &serde_json::json!({"generation":0,"latestGeneration":3,"found":false}),
                3
            )
            .is_ok()
        );
        assert!(
            Presentation::parse(
                &serde_json::json!({"generation":2,"latestGeneration":3,"found":true}),
                3
            )
            .is_err()
        );
    }
}
