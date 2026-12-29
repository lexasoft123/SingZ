//! Live edits whose native command must wait for the Save's media receipt.
use super::*;
use std::{
    collections::VecDeque,
    path::{Component, Path, PathBuf},
};

pub(super) enum TrackEdit {
    Add(Vec<PathBuf>),
    Remove(String),
    Rename {
        id: String,
        name: String,
        preview: bool,
    },
}

#[derive(Default)]
pub(super) struct SaveEdits {
    pub epoch: u64,
    pub rate: Option<(f32, i32)>,
    pub carry: Option<carry_line::Desired>,
    pub tracks: VecDeque<TrackEdit>,
}

impl SaveEdits {
    pub(super) fn reanchor_track_adds(&mut self, from: &Path, to: &Path) {
        for edit in &mut self.tracks {
            if let TrackEdit::Add(paths) = edit {
                reanchor_track_paths(paths, from, to);
            }
        }
    }
}

pub(super) fn reanchor_track_paths(paths: &mut [PathBuf], from: &Path, to: &Path) {
    for path in paths {
        let relative = path
            .strip_prefix(from)
            .ok()
            .filter(|rest| {
                !rest.as_os_str().is_empty()
                    && rest.components().all(|c| matches!(c, Component::Normal(_)))
            })
            .map(Path::to_path_buf)
            .or_else(|| {
                // A picker can return a noncanonical directory (for example a Windows
                // path without the verbatim prefix). The leaf may already be gone.
                let parent = path.parent()?.canonicalize().ok()?;
                Some(parent.strip_prefix(from).ok()?.join(path.file_name()?))
            });
        if let Some(relative) = relative {
            // The Add worker checks and decodes this path and reports a missing
            // file through its usual validation. Never fall back to the old copy.
            *path = to.join(relative);
        }
    }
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

    pub(super) fn has_queued_track_edits(&self) -> bool {
        self.save_edits.epoch == self.native_epoch && !self.save_edits.tracks.is_empty()
    }

    pub(super) fn discard_queued_track_edits(&mut self) -> Option<String> {
        if !self.has_queued_track_edits() {
            return None;
        }
        self.save_edits.tracks.clear();
        Some(i18n::t("app.tracks.queuedNotApplied"))
    }

    pub(super) fn flush_save_edits(&mut self, cx: &mut Context<Self>) {
        if !self.has_save_edits()
            || self.source_saving
            || self.source_publication_reading()
            || self.audio_recovery.is_some()
        {
            return;
        }
        if !self.saving
            && self.custom_tracks_blocked(cx)
            && let Some(message) = self.discard_queued_track_edits()
        {
            if let Some(notice) = &mut self.notice {
                notice.append_line(&message);
            } else {
                self.notice = Some(Notice::error(message));
            }
            cx.notify();
        }
        if !self.saving && (self.tracks_audio_failed || self.project.is_none()) {
            if let Some((_, transpose)) = self.save_edits.rate {
                let key = if transpose != self.transpose {
                    "app.native.transposeNotApplied"
                } else {
                    "app.native.tempoNotApplied"
                };
                let message = i18n::tv(key, &[("error", i18n::t("player.failure.prepare"))]);
                if let Some(notice) = &mut self.notice {
                    notice.append_line(&message);
                } else {
                    self.notice = Some(Notice::error(message));
                }
                cx.notify();
            }
            if self.save_edits.carry.is_some() {
                let message = i18n::tv(
                    "app.native.trainingNotApplied",
                    &[("error", i18n::t("player.failure.providerFailure"))],
                );
                if let Some(notice) = &mut self.notice {
                    notice.append_line(&message);
                } else {
                    self.notice = Some(Notice::error(message));
                }
                cx.notify();
            }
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
