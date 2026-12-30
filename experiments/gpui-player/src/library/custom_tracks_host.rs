//! User-added lane controls. Filesystem inspection and decoding stay backend-owned.
use super::*;
use std::path::PathBuf;

pub(super) fn custom_track_name(slot: usize, label: SharedString, color: u32) -> Stateful<Div> {
    let hint = i18n::t("player.lane.renameTitle");
    let tooltip: SharedString = format!("{label} · {hint}").into();
    div()
        .id(("lane-name", slot))
        .role(gpui_kit::accesskit::Role::Label)
        .aria_label(label.clone())
        .aria_description(hint)
        .min_w_0()
        .flex_1()
        .max_h(px(35.))
        .overflow_hidden()
        .text_size(px(14.5))
        .line_height(px(17.5))
        .line_clamp(2)
        .font_family(singz_uikit::tokens::DISPLAY_700)
        .font_weight(FontWeight::NORMAL)
        .text_color(rgb(color))
        .child(label)
        .cursor_text()
        .tooltip(move |window, cx| {
            gpui_kit::component::tooltip::Tooltip::new(tooltip.clone())
                .max_w(px(420.))
                .font_family(singz_uikit::tokens::DISPLAY_400)
                .text_size(px(12.))
                .build(window, cx)
        })
}

impl Player {
    pub(super) fn track_probe(&self, id: String, d: Stateful<Div>) -> Stateful<Div> {
        // These are the mounted lane controls' stable action IDs. Their names
        // use the same localized source copy and current track title as the UI.
        let mut d = d;
        if let Some((action, slot)) = id.rsplit_once('-') {
            if let Ok(slot) = slot.parse::<usize>() {
                if slot < self.gain.len() {
                    let track = self.lane_label(slot);
                    let name = match action {
                        "mute" => Some(format!("{} · {track}", i18n::t(if self.muted[slot] { "player.lane.unmute" } else { "player.lane.mute" }))),
                        "solo" => Some(format!("{} · {track}", i18n::t(if self.solo[slot] { "player.lane.unsolo" } else { "player.lane.solo" }))),
                        "gain" => Some(format!("{} · {track}", i18n::t("player.lane.volume"))),
                        "edit" => Some(i18n::tv("player.lane.rename", &[("track", track.to_string())])),
                        "remove" => Some(i18n::tv("player.lane.remove", &[("track", track.to_string())])),
                        _ => None,
                    };
                    if let Some(name) = name { d = d.aria_label(name); }
                    if matches!(action, "mute" | "solo") {
                        let on = if action == "mute" { self.muted[slot] } else { self.solo[slot] };
                        d = d.aria_toggled(if on { Toggled::True } else { Toggled::False });
                    }
                }
            }
        }
        #[cfg(feature = "ui-tests")]
        {
            let bounds = self.track_bounds.clone();
            return d.relative().child(
                canvas(
                    move |b, _, _| {
                        bounds.borrow_mut().insert(id.clone(), b);
                        b
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            );
        }
        #[cfg(not(feature = "ui-tests"))]
        {
            let _ = id;
            d
        }
    }
    pub(super) fn disconnected_custom_lanes(
        &mut self,
        epoch: u64,
        serial: u64,
        error: String,
        cx: &mut Context<Self>,
    ) {
        if self.native_epoch != epoch || self.tracks_flight.tracks_pending.settle(epoch, serial).is_none() {
            return;
        }
        self.tracks_audio_failed = true;
        self.track_rename = None;
        self.playing = false;
        self.playhead.stop_projection();

        self.notice = Some(Notice::error(format!(
            "{error} Your previous tracks are retained. Retry the output route in Settings to resume playback."
        )));
        cx.notify();
    }
    pub(super) fn failed_custom_lanes(
        &mut self,
        epoch: u64,
        serial: u64,
        project: integration::Project,
        error: String,
        cx: &mut Context<Self>,
    ) {
        if self.native_epoch != epoch || self.tracks_flight.tracks_pending.settle(epoch, serial).is_none() {
            return;
        }
        self.tracks_audio_failed = true;
        self.track_rename = None;
        self.playing = false;
        self.playhead.stop_projection();

        self.muted = project.muted;
        self.solo = project.solo;
        self.gain = project.gain.map(|v| (v * 100.).round() as u8);
        let empty = project.empty_tracks;
        self.project = Some(project);
        if empty {
            self.empty_timeline(cx);
        }
        #[cfg(feature = "ui-tests")]
        {
            self.last_playback_status = None;
        }
        self.settings.update(cx, |settings, cx| settings.set_playback_status(None, cx));
        self.edit_seq += 1;
        waveform::set_project_peaks(std::array::from_fn(|_| vec![0.]), waveform::ProjectPeakToken {
            epoch: self.native_epoch,
            graph_generation: self.native_graph,
        });
        self.notice = Some(Notice::error(format!(
            "{error} Your requested tracks are retained. Save the project or retry the output route in Settings to resume playback."
        )));
        cx.notify();
    }
    pub(super) fn lane_color(&self, slot: usize) -> u32 {
        self.project
            .as_ref()
            .and_then(|p| p.lane_specs.iter().find(|l| l.slot == slot))
            .and_then(|l| u32::from_str_radix(l.color.trim_start_matches('#'), 16).ok())
            .unwrap_or_else(|| COLORS.get(slot).copied().unwrap_or(0xc7e06a))
    }
    pub(super) fn lane_label(&self, slot: usize) -> SharedString {
        if slot == 5 && self.project.as_ref().is_some_and(|p| p.original) {
            return crate::i18n::t("stem.original").into();
        }
        if let Some(lane)=self.project.as_ref().and_then(|p|p.lane_specs.iter().find(|lane|lane.slot==slot)) {
            return match lane.id.as_str() {
                "vocals"|"drums"|"bass"|"guitar"|"piano"|"other"=>crate::i18n::t(&format!("stem.{}",lane.id)).into(),
                _=>self.queued_track_name(&lane.id).unwrap_or(&lane.label).to_owned().into(),
            };
        }
        ["vocals","drums","bass","guitar","piano","other"].get(slot)
            .map(|id|crate::i18n::t(&format!("stem.{id}")))
            .unwrap_or_else(||crate::i18n::t(if slot==6{"app.split.backingVocalsLabel"}else{"player.track.untitled"})).into()
    }
    fn first_save_holds_tracks(&self) -> bool {
        self.source_saving || self.source_publication_reading()
    }

    fn queued_track_name(&self, id: &str) -> Option<&str> {
        if !self.has_queued_track_edits() {
            return None;
        }
        self.save_edits.tracks.iter().rev().find_map(|edit| match edit {
            save_edits_host::TrackEdit::Rename { id: lane, name, preview: true } if lane == id => {
                Some(name.as_str())
            }
            _ => None,
        })
    }

    fn custom_track_source_blocked(&self) -> bool {
        (self.source_job.is_some() && !self.source_saving)
            || self.source_publication_failure().is_some()
    }

    pub(super) fn custom_tracks_blocked(&self, cx: &App) -> bool {
        self.lyrics_editor_open || self.queued_tracks_invalid(cx)
    }

    pub(super) fn queued_tracks_invalid(&self, cx: &App) -> bool {
        self.backend.is_none()
            || self.project.is_none()
            || self.tracks_audio_failed
            || self.loading
            || self.audio_recovery.is_some()
            || self.custom_track_source_blocked()
            || self.rename_pending.is_some()
            || self.import_pending.is_some()
            || self.project_library_moving
            || self.delete_flight.delete.is_some()
            || self.project_delete.read(cx).is_open()
            || !self.lyrics_sidebar_needs.is_empty()
    }

    pub(super) fn custom_track_other_operations_pending(&self) -> bool {
        self.transport_flight.counting_in
            || self.lyrics_flight.lyrics_editor_pending.is_some()
            || self.lyrics_flight.lyrics_alignment.is_some()
            || self.lyrics_flight.lyrics_sidebar.is_some()
            || self.lyrics_sidebar_download_waiting
            || self.lyrics_sidebar_next.is_some()
    }

    pub(super) fn custom_track_commands_pending(&self) -> bool {
        self.rate_busy() || self.carry_flight.carry.is_some()
            || self.tracks_flight.tracks_pending.is_some()
            || self.metronome_flight.metronome.is_some()
    }

    fn can_edit_custom_tracks(&self, cx: &App) -> bool {
        !self.custom_tracks_blocked(cx) && !self.custom_track_other_operations_pending()
            && !self.export_save_waiting()
            && (self.saving || self.first_save_holds_tracks() || self.has_queued_track_edits()
                || (!self.custom_track_commands_pending()
                    && !self.metronome_flight.metronome_save_requested
                    && !self.metronome_flight.metronome_save_waiting))
    }

    fn refuse_track_edit(&mut self, cx: &mut Context<Self>) {
        let message = "Wait for the current project operation before changing tracks.";
        if self.source_publication.is_some() {
            // First Save leaves the mixer usable while its published media is read.
            self.show_rename_error(message.into(), cx);
        } else {
            self.notice = Some(Notice::information(message));
            cx.notify();
        }
    }
    pub(super) fn begin_track_name(
        &mut self,
        slot: usize,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.custom_tracks_blocked(cx)
            || (!self.export_save_waiting() && !self.can_edit_custom_tracks(cx))
        {
            self.refuse_track_edit(cx);
            return;
        }
        let Some(lane) = self
            .project
            .as_ref()
            .and_then(|p| p.lane_specs.iter().find(|l| l.slot == slot && l.custom))
        else {
            return;
        };
        let id = lane.id.clone();
        let label = self.lane_label(slot).to_string();
        self.track_rename = Some((self.native_epoch, id));
        self.track_name_input.update(cx, |input, cx| {
            input.set_value(label, window, cx);
            input.focus(window, cx);
            input.select_all(window, cx);
        });
        cx.notify();
    }
    pub(super) fn commit_track_name(&mut self, cx: &mut Context<Self>) {
        let Some((epoch, id)) = self.track_rename.take() else {
            return;
        };
        if epoch != self.native_epoch {
            return;
        }
        self.track_focus_after_name = true;
        if self.custom_track_source_blocked() {
            self.refuse_track_edit(cx);
            return;
        }
        let name = self.track_name_input.read(cx).value().trim().to_owned();
        if !name.is_empty() {
            let preview = self.first_save_holds_tracks();
            let edit = save_edits_host::TrackEdit::Rename { id, name, preview };
            if preview || self.tracks_flight.tracks_pending.is_some()
                || (!self.saving && self.has_queued_track_edits())
            {
                self.save_edits_mut().tracks.push_back(edit);
            } else {
                self.apply_track_edit(edit, cx);
            }
        }
        cx.notify();
    }
    pub(super) fn browse_custom_tracks(&mut self, cx: &mut Context<Self>) {
        if self.backend.is_none() {
            return;
        }
        if !self.can_edit_custom_tracks(cx) {
            self.refuse_track_edit(cx);
            return;
        }
        let epoch = self.native_epoch;
        #[cfg(feature = "ui-tests")]
        if std::env::var_os("SINGZ_GPUI_EMPTY_PROJECT_TEST").is_some() {
            if let Some(paths) = self.empty_picker_paths.pop_front() {
                self.add_custom_tracks(paths, cx);
                return;
            }
        }
        #[cfg(feature = "ui-tests")]
        if std::env::var_os("SINGZ_GPUI_CUSTOM_TRACK_TEST").is_some()
            || gated_env!("SINGZ_GPUI_DURING_SAVE_TEST").is_some()
        {
            if let Ok(files) = std::env::var("SINGZ_GPUI_CUSTOM_TRACK_FILES") {
                if let Ok(paths) = serde_json::from_str::<Vec<PathBuf>>(&files) {
                    self.add_custom_tracks(paths, cx);
                    return;
                }
            }
        }
        let working_dir = self.project.as_ref().filter(|_| self.source_working).map(|p| p.dir.clone());
        let prompt = crate::system_ui::prompt_for_paths(cx, PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some(crate::i18n::t("main.dialog.addAudioTracks").into()),
        });
        cx.spawn(async move |this, cx| match prompt.await {
            Ok(Ok(Some(mut paths))) => {
                let _ = this.update(cx, |this, cx| {
                    if this.native_epoch == epoch {
                        if let Some(from) = working_dir.as_ref()
                            && let Some(project) = this.project.as_ref()
                            && !this.source_working
                        {
                            save_edits_host::reanchor_track_paths(&mut paths, from, &project.dir);
                        }
                        this.request_track_edit(save_edits_host::TrackEdit::Add(paths), cx);
                    }
                });
            }
            Ok(Err(error)) => {
                let _ = this.update(cx, |this, cx| {
                    if this.native_epoch == epoch {
                        this.notice = Some(Notice::error(error.to_string()));
                        cx.notify();
                    }
                });
            }
            _ => {}
        })
        .detach();
    }
    #[cfg(feature = "ui-tests")]
    pub(super) fn add_custom_tracks(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
        self.request_track_edit(save_edits_host::TrackEdit::Add(paths), cx);
    }

    pub(super) fn remove_custom_track(&mut self, slot: usize, cx: &mut Context<Self>) {
        let Some(id) = self.project.as_ref().and_then(|project|
            project.lane_specs.iter().find(|lane| lane.slot == slot && lane.custom)
        ).map(|lane| lane.id.clone()) else {
            return;
        };
        self.request_track_edit(save_edits_host::TrackEdit::Remove(id), cx);
    }

    fn request_track_edit(&mut self, edit: save_edits_host::TrackEdit, cx: &mut Context<Self>) {
        if matches!(&edit, save_edits_host::TrackEdit::Add(paths) if paths.is_empty()) {
            return;
        }
        if !self.can_edit_custom_tracks(cx) {
            self.refuse_track_edit(cx);
        } else if self.saving || self.first_save_holds_tracks() || self.has_queued_track_edits() {
            self.save_edits_mut().tracks.push_back(edit);
            cx.notify();
        } else {
            self.apply_track_edit(edit, cx);
        }
    }

    pub(super) fn apply_track_edit(&mut self, edit: save_edits_host::TrackEdit, cx: &mut Context<Self>) {
        use save_edits_host::TrackEdit;
        if let TrackEdit::Rename { id, name, .. } = edit {
            if let Some(lane) = self.project.as_mut().and_then(|project|
                project.lane_specs.iter_mut().find(|lane| lane.id == id && lane.custom)
            ) && lane.label != name
            {
                lane.label = name;
                self.edit_seq += 1;
                cx.notify();
            }
            return;
        }
        let Some(mut candidate) = self.project.clone() else {
            return;
        };
        let id = match edit {
            TrackEdit::Add(paths) => {
                self.replace_custom_lanes_with_paths(candidate, paths, cx);
                return;
            }
            TrackEdit::Remove(id) => id,
            TrackEdit::Rename { .. } => unreachable!(),
        };
        // Slots can be reused by an earlier queued edit. Resolve by lane ID
        // against the reanchored project only when this operation can run.
        let Some(slot) = candidate.lane_specs.iter().find(|lane| lane.id == id && lane.custom)
            .map(|lane| lane.slot)
        else {
            return;
        };
        candidate.lane_specs.retain(|l| l.slot != slot);
        candidate.lanes.retain(|(i, _)| *i != slot);
        candidate.empty_tracks = candidate.lanes.is_empty();
        if candidate.empty_tracks {
            candidate.original = false;
            candidate.looping = false;
            candidate.selection = None;
            candidate.view = None;
        }
        candidate.gain[slot] = 1.;
        candidate.muted[slot] = false;
        candidate.solo[slot] = false;
        self.replace_custom_lanes_with_paths(candidate, vec![], cx);
    }
    fn replace_custom_lanes_with_paths(
        &mut self,
        mut candidate: integration::Project,
        paths: Vec<PathBuf>,
        cx: &mut Context<Self>,
    ) {
        // The UI remains on the accepted graph until the native replacement succeeds.
        let current = self.project.as_ref().unwrap();
        candidate.voice_song_id.clone_from(&current.voice_song_id);
        for &(slot, _) in &current.lanes {
            if candidate.lanes.iter().any(|(i, _)| *i == slot) {
                candidate.gain[slot] = self.gain[slot] as f32 / 100.;
                candidate.muted[slot] = self.muted[slot];
                candidate.solo[slot] = self.solo[slot];
            }
        }
        self.cancel_lyrics_alignment(cx);
        if let Some(backend) = &self.backend {
            backend.cancel_beat_detection();
            backend.cancel_lyrics_search();
            let serial = self.tracks_flight.tracks_pending.begin(self.native_epoch, ());
            let request = if paths.is_empty() {
                backend.replace_lanes(self.native_epoch, serial, candidate)
            } else {
                backend.add_tracks(self.native_epoch, serial, candidate, paths)
            };
            if let Err(error) = request {
                self.tracks_flight.tracks_pending.cancel();
                self.fail_editor_track_exit(&error.to_string());
                self.notice = Some(Notice::error(error.to_string()));
            }
        }
        cx.notify();
    }
    pub(super) fn replaced_custom_lanes(
        &mut self,
        epoch: u64,
        serial: u64,
        result: Result<(integration::Project, integration::Status, Vec<Vec<f32>>), String>,
        cx: &mut Context<Self>,
    ) {
        if self.native_epoch != epoch || self.tracks_flight.tracks_pending.settle(epoch, serial).is_none() {
            return;
        }
        match result {
            Ok((mut project, status, peaks)) => {
                if self.track_rename.as_ref().is_some_and(|(_, id)| {
                    !project.lane_specs.iter().any(|lane| lane.id == *id)
                }) {
                    self.track_rename = None;
                    self.track_focus_after_name = true;
                }
                let previous = self.duration;
                self.lane_entered
                    .retain(|id, _| project.lane_specs.iter().any(|lane| &lane.id == id));
                for lane in &project.lane_specs {
                    self.lane_entered
                        .entry(lane.id.clone())
                        .or_insert_with(Instant::now);
                }
                self.track_focus_removed = self
                    .project
                    .as_ref()
                    .map(|old| {
                        old.lane_specs
                            .iter()
                            .filter(|lane| {
                                !project.lane_specs.iter().any(|next| next.id == lane.id)
                            })
                            .map(|lane| lane.slot)
                            .collect()
                    })
                    .unwrap_or_default();
                let added: Vec<_> = project
                    .lane_specs
                    .iter()
                    .filter(|l| {
                        l.custom
                            && !self
                                .project
                                .as_ref()
                                .is_some_and(|old| old.lane_specs.iter().any(|o| o.id == l.id))
                    })
                    .map(|l| l.label.clone())
                    .collect();
                let full = self.view_start == 0. && self.view_end == 1.;
                if !full && status.duration > 0. {
                    self.view_start =
                        (self.view_start * previous / status.duration).clamp(0., 0.999);
                    self.view_end = (self.view_end * previous / status.duration)
                        .clamp(self.view_start + 0.001, 1.);
                }

                self.settings.update(cx, |settings, cx| settings.set_playback_status(Some(&status), cx));
                self.native_graph = status.graph_generation;
                self.native_lane_revision = status.lane_revision;
                self.reset_voice_lane_for_song_graph();
                self.native_carry_revision=status.carry_revision;
                #[cfg(feature = "ui-tests")]
                {
                    self.last_playback_status = Some(status.clone());
                }

                self.duration = status.duration;
                self.playing = status.playing;
                self.playhead.reset(status.position);
                self.playhead.admit((&status).into(), Instant::now());
                self.native_rate = status.rate;

                self.looping = status.loop_range.is_some();
                project.looping = self.looping;
                project.selection = project.selection.and_then(|(start, end)| {
                    let end = end.min(status.duration);
                    (start < end).then_some((start, end))
                });

                self.muted = project.muted;
                self.solo = project.solo;
                self.gain = project.gain.map(|v| (v * 100.).round() as u8);
                waveform::set_song_peaks(&project, &status, peaks, epoch, cx);
                self.transport
                    .update(cx, |t, cx| t.set_duration(status.duration, cx));
                let added_message = (!added.is_empty()).then(|| {
                    let names = added.join(", ");
                    if status.duration > previous + 0.05 {
                        i18n::tv("app.tracks.addedExtends", &[
                            ("names", names),
                            ("end", format!("{}:{:02}", status.duration as u32 / 60, status.duration as u32 % 60)),
                        ])
                    } else {
                        i18n::tv("app.tracks.addedAligned", &[("names", names)])
                    }
                });
                self.pitch_strip.update(cx, |strip, cx| {
                    strip.update_native_timeline(project.pitch.clone(), cx)
                });
                if !project.track_warnings.is_empty() {
                    let warning = project.track_warnings.join("\n");
                    if let Some(notice) = &mut self.notice {
                        notice.append_line(&warning);
                    } else {
                        self.notice = Some(Notice::information(warning));
                    }
                }
                // The toast stays hidden behind a notice, so a batch that was
                // only partly added reports both parts in one place.
                if let Some(message) = added_message {
                    if let Some(notice) = &mut self.notice {
                        notice.append_line(&message);
                    } else {
                        self.success_toast.update(cx, |toast, cx| toast.show(message, cx));
                    }
                }
                let empty = project.empty_tracks;
                self.project = Some(project);
                if empty {
                    self.empty_timeline(cx);
                } else {
                    self.transport
                        .update(cx, |t, cx| t.set_audio_available(true, cx));
                }
                self.edit_seq += 1;
            }
            Err(error) => {
                self.fail_editor_track_exit(&error);
                self.notice = Some(Notice::error(format!("Could not change tracks: {error}")));
            }
        }
        cx.notify();
    }
}

#[derive(Default)]
pub(super) struct TracksFlight {
    pub(super) tracks_pending: inflight::Inflight<()>,
}
