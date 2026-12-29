//! Live edits whose native command must wait for the Save's media receipt.
use super::*;
use std::{collections::VecDeque, path::PathBuf};

pub(super) enum TrackEdit {
    Add(Vec<PathBuf>),
    Remove(String),
    Rename { id: String, name: String },
}

#[derive(Default)]
pub(super) struct SaveEdits {
    pub epoch: u64,
    pub rate: Option<(f32, i32)>,
    pub carry: Option<carry_line::Desired>,
    pub tracks: VecDeque<TrackEdit>,
}

impl Player {
    pub(super) fn save_edits_mut(&mut self) -> &mut SaveEdits {
        if self.save_edits.epoch != self.native_epoch {
            self.save_edits = SaveEdits {
                epoch: self.native_epoch,
                ..Default::default()
            };
        }
        &mut self.save_edits
    }

    pub(super) fn has_save_edits(&self) -> bool {
        self.save_edits.epoch == self.native_epoch
            && (self.save_edits.rate.is_some()
                || self.save_edits.carry.is_some()
                || !self.save_edits.tracks.is_empty())
    }

    pub(super) fn edit_during_save(&self) -> bool {
        self.saving || self.has_save_edits()
    }

    pub(super) fn flush_save_edits(&mut self, cx: &mut Context<Self>) {
        if !self.has_save_edits() {
            return;
        }
        if !self.saving && self.custom_tracks_blocked(cx) && !self.save_edits.tracks.is_empty() {
            self.save_edits.tracks.clear();
            let message = i18n::t("app.tracks.queuedNotApplied");
            if let Some(notice) = &mut self.notice {
                notice.append_line(&message);
            } else {
                self.notice = Some(Notice::error(message));
            }
            cx.notify();
        }
        if !self.saving && (self.tracks_audio_failed || self.project.is_none()) {
            self.save_edits = SaveEdits::default();
            return;
        }
        if self.loading
            || self.source_blocks_player()
            || self.metronome_flight.metronome.is_some()
            || self.delete_flight.delete.is_some()
            || self.project_delete.read(cx).is_open()
        {
            return;
        }
        if let Some((rate, transpose)) = self.save_edits.rate.take() {
            self.request_rate_pair(rate, transpose, cx);
        } else if let Some(desired) = self.save_edits.carry.take() {
            self.change_carry(desired, cx);
        } else if !self.saving
            && !self.custom_track_commands_pending()
            && !self.custom_track_other_operations_pending()
            && let Some(edit) = self.save_edits.tracks.pop_front()
        {
            self.apply_track_edit(edit, cx);
        }
    }
}
