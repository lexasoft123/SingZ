//! Playback-owned take lease. No take source is ever part of a Project.
use super::*;
use crate::voice::{
    LaneOmission, TAKE_LANE, TakeMix,
    conform::{Cancellation, Conformed},
};

pub(super) struct Installed {
    // Keep the cache file pinned until native playback replaces its descriptor.
    _source: Conformed,
    mix: TakeMix,
}

#[derive(Debug)]
pub(super) struct Fault(pub(super) String);

impl std::fmt::Display for Fault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Fault {}

impl Connection {
    pub(super) fn set_take_lane(
        &mut self,
        song: &str,
        source: Option<Conformed>,
        cancellation: &Cancellation,
        mix: TakeMix,
    ) -> Result<Option<LaneOmission>> {
        cancellation.check()?;
        let directory = self
            .project_dir
            .as_ref()
            .and_then(|path| path.to_str())
            .context("No song loaded")?;
        ensure!(
            crate::voice::song_id::stable_song_id(directory, Some(directory)) == song,
            "Voice song changed"
        );
        ensure!(!self.voice_recording(), "A take is recording or finalizing");
        if source.is_none() && self.take_lane.is_none() {
            return Ok(None);
        }

        let status = self.command("status")?;
        let nodes = status
            .graph_nodes
            .saturating_sub(if self.take_lane.is_some() { 3 } else { 0 });
        if source.is_some() {
            if let Some(reason) =
                LaneOmission::check(status.explicit_graph, self.loaded_lanes.len(), nodes)
            {
                return Ok(Some(reason));
            }
            ensure!(!status.empty_project, "No song loaded");
        }

        // Derive the order from the active native inventory and validate all
        // IDs against the owned sources before staging any commands.
        let mut sources = Vec::new();
        for id in status.lane_ids.iter().filter(|id| id.as_str() != TAKE_LANE) {
            let lane = self
                .loaded_lanes
                .iter()
                .find(|lane| &lane.id == id)
                .context("Unexpected native song lane")?;
            sources.push((id.clone(), lane.file.clone()));
        }
        ensure!(
            sources.len() == self.loaded_lanes.len()
                && status.lane_ids.iter().any(|id| id == TAKE_LANE) == self.take_lane.is_some(),
            "Native voice lane inventory changed"
        );
        if let Some(conformed) = &source {
            sources.push((TAKE_LANE.into(), conformed.path.clone()));
        }

        self.replace_runtime_lanes(&sources, false, || cancellation.check())
            .map_err(|error| match error {
                LaneReplaceFailure::Refused(message) => anyhow::anyhow!(message),
                LaneReplaceFailure::Disconnected(message)
                | LaneReplaceFailure::Committed(message) => Fault(message).into(),
            })?;
        self.take_lane = source.map(|source| Installed {
            _source: source,
            mix,
        });
        self.apply_take_mix(false)?;
        Ok(None)
    }

    pub(super) fn set_take_mix(&mut self, mix: TakeMix) -> Result<()> {
        if let Some(lane) = &mut self.take_lane {
            lane.mix = mix;
            self.apply_take_mix(self.voice_recording())?;
        }
        Ok(())
    }

    pub(super) fn apply_take_mix(&mut self, suppressed: bool) -> Result<()> {
        let Some(lane) = &self.take_lane else {
            return Ok(());
        };
        let mix = lane.mix;
        let command = lane_command(self.loaded_lanes.len(), mix, suppressed);
        let status = self
            .command(&command)
            .map_err(|error| Fault(error.to_string()))?;
        if status
            .lane_ids
            .get(self.loaded_lanes.len())
            .is_none_or(|id| id != TAKE_LANE)
        {
            return Err(Fault("Native take mix addressed a different lane".into()).into());
        }
        Ok(())
    }
}

/// The native lane command for the take, appended after the song lanes. Suppression must also
/// clear solo so it cannot silence the accompaniment during capture.
pub(super) fn lane_command(index: usize, mix: TakeMix, suppressed: bool) -> String {
    format!(
        "lane {index} {} {} {}",
        mix.gain(),
        u8::from(mix.muted || suppressed),
        u8::from(mix.solo && !suppressed)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn take_mix_defaults_to_the_native_maximum_and_scales_the_lane_command() {
        let mix = TakeMix::default();
        assert!((mix.gain() - 0.891).abs() < 1e-6);
        assert_eq!(lane_command(2, mix, false), "lane 2 0.891 0 0");
        let quiet = TakeMix { level: 0, muted: true, solo: true };
        // Suppressed while recording: muted, and solo cleared so it cannot silence the song.
        assert_eq!(lane_command(2, quiet, true), "lane 2 0 1 0");
        assert_eq!(lane_command(1, TakeMix { solo: true, ..mix }, true), "lane 1 0.891 1 0");
        // The command accepts the native range 0..=4; the fader never exceeds the maximum.
        assert!(TakeMix { level: 100, ..mix }.gain() <= 1.);
    }
}
