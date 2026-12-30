//! Audio ownership can fail while the document and editor remain valid.
use super::*;
use playback_failure::Diagnostic;

pub(super) struct PendingRecovery {
    epoch: u64,
    serial: u64,
    notice: Option<Notice>,
    publication_playback: Option<PublicationPlayback>,
}
struct PublicationPlayback {
    play_serial: u64,
    was_playing: bool,
    requested: Option<bool>,
}
pub(super) struct PendingPublication {
    epoch: u64,
    serial: u64,
    publication: integration::Publication,
    saved_target: Option<source_jobs::Target>,
    save_seq: u64,
    recover: bool,
    route: Option<String>,
    reading: bool,
    completed: Option<Box<integration::Project>>,
    failure: Option<String>,
}

impl Player {
    pub(super) fn publication_play_intent(&self) -> Option<bool> {
        let playback = self.audio_recovery.as_ref()?.publication_playback.as_ref()?;
        Some(playback.requested.unwrap_or_else(|| playback.was_playing
            && playback.play_serial == self.transport_flight.native_play.serial()))
    }

    pub(super) fn defer_publication_play(&mut self, play: bool, cx: &mut Context<Self>) -> bool {
        let Some(playback) = self.audio_recovery.as_mut().and_then(|pending| pending.publication_playback.as_mut())
            else { return false; };
        playback.requested = Some(play);
        let serial = self.transport_flight.native_play.serial() + 1;
        self.transport_flight.native_play.retire_at(serial);
        cx.notify();
        true
    }

    pub(super) fn save_in_flight(&self) -> bool {
        self.saving || self.source_saving
            || self.source_publication.as_ref().is_some_and(|pending| pending.reading && pending.completed.is_none())
    }

    pub(super) fn source_publication_reading(&self) -> bool {
        // A successful read awaiting adoption still owns its pending receipt.
        self.source_publication.as_ref().is_some_and(|pending| pending.reading)
    }

    pub(super) fn source_publication_failure(&self) -> Option<&str> {
        self.source_publication.as_ref()?.failure.as_deref()
    }

    pub(super) fn source_publication_path(&self) -> Option<&std::path::Path> {
        Some(&self.source_publication.as_ref()?.publication.path)
    }

    pub(super) fn failed_publication_target(&self) -> Option<source_jobs::Target> {
        let pending = self.source_publication.as_ref()?;
        pending.failure.as_ref()?;
        pending.saved_target.clone()
    }

    pub(super) fn deferred_publication_save_seq(&self) -> Option<u64> {
        self.source_publication.as_ref().filter(|pending| pending.completed.is_some()).map(|pending| pending.save_seq)
    }

    fn publication_audio_pending(&self) -> bool {
        self.rate_busy() || self.region_busy() || self.metronome_flight.metronome.is_some()
            || self.carry_flight.carry.is_some() || self.tracks_flight.tracks_pending.is_some()
            || self.audio_recovery.is_some()
            || self.transport_flight.native_play.is_some() || self.transport_flight.counting_in
            || self.playhead.pending_seek().is_some() || self.voice_capture_in_progress()
            || self.training_owns_audio()
    }

    pub(super) fn finish_source_publication(&mut self, cx: &mut Context<Self>) {
        if self.source_job.is_some() || self.publication_audio_pending() { return; }
        if let Some(pending) = &mut self.source_publication {
            if let Some(project) = pending.completed.take() {
                let (epoch, serial) = (pending.epoch, pending.serial);
                self.source_publication_read(epoch, serial, Ok(*project), cx);
            }
        }
    }

    pub(super) fn playback_recovery_pending(&self) -> bool {
        self.audio_recovery.is_some()
            || self.source_publication.as_ref().is_some_and(|p| p.route.is_some() && p.reading)
    }

    pub(super) fn transport_failed(&mut self, epoch: u64, error: String, cx: &mut Context<Self>) {
        self.transport_failed_with_diagnostic(epoch, error, Diagnostic::Transport, cx);
    }

    pub(super) fn transport_failed_with_diagnostic(
        &mut self, epoch: u64, error: String, diagnostic: Diagnostic, cx: &mut Context<Self>,
    ) {
        if epoch != self.native_epoch || self.loading {
            return;
        }
        let user_initiated = self.screen == Screen::Player
            && self.active_layers(cx).is_empty()
            && self.transport_flight.play_started_by_user
            && self.transport_flight.native_play.payload() == Some(&true);
        // Retain the error before cue cancellation revokes its generation. The
        // worker sends TransportFailed before its generation-specific error.
        let exercise_failed = self.practice.as_ref().is_some_and(|run| run.phase != training_run::Phase::Summary)
            && (self.screen == Screen::Training
                || matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models)
                    && self.previous_screen == Screen::Training);
        let queued_save = self.transport_flight.native_rate_save_requested
            || self.metronome_flight.metronome_save_requested
            || self.carry_flight.carry_save_requested;
        let navigation = self.transport_flight.native_rate_navigation.take();
        let analysis = (self.analysis_job, self.analysis_progress);
        self.reset_transport_timing(cx);
        self.transport_flight.native_rate_navigation = navigation;
        self.analysis_job = analysis.0;
        self.analysis_progress = analysis.1;
        self.tracks_audio_failed = self.project.is_some();
        self.playing = false;
        self.playhead.stop_projection();

        self.transport_flight.counting_in = false;
        self.transport_flight.count_in_anchor = None;
        self.metronome_flight.metronome.cancel();
        self.metronome_flight.metronome_requested = None;
        self.metronome_flight.metronome_save_requested = false;
        self.metronome_ui.update(cx, |s, cx| {
            s.adopt(self.metronome.clone(), self.beats.clone(), cx)
        });
        self.carry_flight.carry.cancel();
        self.carry_flight.carry_save_requested = false;
        self.carry_flight.carry_plan = None;
        self.carry_flight.carry_stamp = None;
        self.carry_flight.carry_attempt_stamp = None;
        self.pause_practice(cx);
        self.transport.update(cx, |transport, cx| { transport.dismiss_popovers(cx); });
        if exercise_failed {
            if let Some(run) = &mut self.practice {
                run.fail(error.clone());
                self.training.update(cx, |screen, cx| screen.set_run(Some(run.snapshot()), cx));
            }
            self.practice_reached = None;
        }
        #[cfg(feature = "ui-tests")]
        {
            self.last_playback_status = None;
        }
        self.settings.update(cx, |settings, cx| settings.set_playback_status(None, cx));
        diagnostics::event("audio", error.clone(), diagnostics::Level::Error);
        let message = if exercise_failed {
            if self.project.is_some() {
                format!("Training audio failed: {error}. Your exercise and song edits are retained. Retry the song output in Settings, then choose Continue.")
            } else {
                format!("Training audio failed: {error}. Your exercise is retained and paused. Close this message and choose Continue to retry its current prompt.")
            }
        } else { format!(
            "{error}{} Your project and edits are retained. Retry the output route in Settings.",
            if queued_save {
                " The queued Save did not run because the pending audio change was not accepted."
            } else {
                ""
            }
        ) };
        // An older failure receipt must not unlock a newer recovery transaction.
        if self.audio_recovery.is_none()
            && !self
                .source_publication
                .as_ref()
                .is_some_and(|p| p.route.is_some())
        {
            self.settings
                .update(cx, |s, cx| s.route_failed(message.clone(), cx));
        }
        if self.project.is_some() && !exercise_failed && self.audio_recovery.is_none() {
            self.playback_failure.show(epoch, diagnostic, user_initiated);
        }
        if exercise_failed || self.project.is_none() || self.lyrics_editor_open
            || matches!(self.screen, Screen::Training | Screen::Library)
            || queued_save
        {
            self.notice = Some(Notice::error(message));
        }
        cx.notify();
    }

    pub(super) fn project_operation_blocks_recovery(&self) -> bool {
        self.saving
            || self.has_save_edits()
            || self.source_job.is_some()
            || self.tracks_flight.tracks_pending.is_some()
            || self.carry_flight.carry.is_some()
            || self.metronome_flight.metronome.is_some()
            || self.rate_busy()
            || self.loading
    }

    pub(super) fn begin_audio_recovery(&mut self, uid: String, restore_saved_output: bool, cx: &mut Context<Self>) {
        if self.audio_recovery.is_some() {
            return;
        }
        if self.project_operation_blocks_recovery() {
            self.settings.update(cx, |s, cx| {
                s.route_failed(
                    "Wait for the current project operation before retrying output.".into(),
                    cx,
                )
            });
            return;
        }
        self.submit_audio_recovery(uid, restore_saved_output, cx);
    }

    fn submit_audio_recovery(&mut self, uid: String, restore_saved_output: bool, cx: &mut Context<Self>) {
        if self.audio_recovery.is_some() {
            return;
        }
        let (Some(project), Some(backend)) = (&self.project, &self.backend) else {
            return;
        };
        self.audio_recovery_serial += 1;
        let serial = self.audio_recovery_serial;
        let request = integration::AudioRecovery {
            replace: self.tracks_audio_failed,
            restore_saved_output,
            project: project.clone(),
            mix: self.current_mix(project),
            position: self.playhead.position(),
        };
        match backend.recover_output(self.native_epoch, serial, request, uid) {
            Ok(()) => {
                self.audio_recovery = Some(PendingRecovery {
                    epoch: self.native_epoch,
                    serial,
                    notice: self.notice.clone(),
                    publication_playback: None,
                });
                self.settings.update(cx, |s, cx| s.route_applying(cx));
            }
            Err(error) => self
                .settings
                .update(cx, |s, cx| s.route_failed(error.to_string(), cx)),
        }
        cx.notify();
    }

    pub(super) fn output_recovered(
        &mut self,
        epoch: u64,
        serial: u64,
        uid: String,
        result: Result<integration::RecoveredAudio, String>,
        cx: &mut Context<Self>,
    ) {
        if !self
            .audio_recovery
            .as_ref()
            .is_some_and(|p| p.epoch == epoch && p.serial == serial)
        {
            return;
        }
        let pending = self.audio_recovery.take().unwrap();
        match result {
            Ok(recovered) => {
                let status = recovered.status;
                self.settings.update(cx, |s, cx| {
                    s.set_route(
                        uid,
                        Some(status.output_label.clone()),
                        recovered.preference_error.clone(),
                        cx,
                    )
                });
                // Preference receipts are global; document adoption is epoch-bound.
                if epoch != self.native_epoch || self.loading || self.project.is_none() {
                    return;
                }
                let project = self.project.as_ref().unwrap();
                let expected_lane_ids: Option<Vec<String>> = project.lanes.iter()
                    .map(|(slot, _)| project.lane_id(*slot).map(str::to_owned))
                    .collect();
                let expected_lane_ids = expected_lane_ids.map(|mut ids| {
                    if recovered.media.is_none() && self.has_native_take_lane() {
                        ids.push(crate::voice::TAKE_LANE.into());
                    }
                    ids
                });
                if !expected_lane_ids.as_deref().is_some_and(|ids| integration::lane_ids_match(ids, &status.lane_ids)) {
                    let error = format!("Recovered playback lane IDs did not match the loaded project (expected {}, received {})", expected_lane_ids.as_ref().map_or(0, Vec::len), status.lane_ids.len());
                    self.settings.update(cx, |s, cx| s.route_failed(error.clone(), cx));
                    self.transport_failed(epoch, error, cx);
                    return;
                }
                self.playhead.reset(status.position);
                if !self.playhead.admit((&status).into(), Instant::now()) { return; }
                self.tracks_audio_failed = false;
                self.playback_failure.clear();
                self.settings.update(cx, |settings, cx| settings.set_playback_status(Some(&status), cx));
                self.native_graph = status.graph_generation;
                self.native_lane_revision = status.lane_revision;
                if recovered.media.is_some() {
                    self.reset_voice_lane_for_song_graph();
                }
                self.native_carry_revision = status.carry_revision;
                self.transport_flight.native_rate_generation_floor = 0;
                self.native_rate = status.rate;

                self.transport_flight.native_play.cancel();

                self.duration = status.duration;
                self.playing = false;
                if let Some(media) = recovered.media {
                    let project = self.project.as_mut().unwrap();
                    project.vocal_duration = media.vocal_duration;
                    Arc::make_mut(&mut project.pitch)
                        .bind_duration_for_lane(status.duration, project.vocal_duration);
                    waveform::set_song_peaks(project, &status, media.peaks, self.native_epoch, cx);
                    self.pitch_strip
                        .update(cx, |p, cx| p.set_native(project.pitch.clone(), cx));
                }
                self.transport_flight.timing_status = Some(status.clone());
                self.transport_flight.counting_in = false;
                self.transport_flight.count_in_anchor = None;
                // An editor Save can finish while audio is preparing. Do not
                // stamp the captured native plan as using those newer words.
                // The existing receipt-gated Carry worker refreshes it next.
                self.carry_flight.carry_plan = None;
                self.carry_document = None;
                self.carry_flight.carry_stamp = None;
                self.carry_flight.carry_attempt_stamp = None;
                self.header.update(cx, |h, cx| {
                    h.set_output_label(status.output_label.clone(), cx)
                });
                self.transport.update(cx, |t, cx| {
                    t.set_audio_available(self.project.as_ref().unwrap().has_audio(), cx);
                    t.set_tempo(self.tempo, cx);
                });
                self.pitch_strip
                    .update(cx, |s, cx| s.set_effects(status.rate, status.transpose, cx));
                #[cfg(feature = "ui-tests")]
                {
                    self.last_playback_status = Some(status);
                }
                if self.notice == pending.notice {
                    self.notice = recovered.preference_error.map(Notice::error);
                }
                let player_open = self.screen == Screen::Player
                    || self.screen == Screen::Settings && self.previous_screen == Screen::Player;
                if player_open && let Some(playback) = pending.publication_playback {
                    match playback.requested {
                        Some(true) => self.native_transport(transport::TransportEvent::Play, cx),
                        None if playback.was_playing && playback.play_serial == self.transport_flight.native_play.serial() => {
                            self.native_command_with_origin("play-flat".into(), false, cx);
                        }
                        _ => {}
                    }
                }
            }
            Err(error) => {
                self.settings
                    .update(cx, |s, cx| s.set_route(uid, None, Some(error.clone()), cx));
                if epoch == self.native_epoch && !self.loading && self.tracks_audio_failed {
                    self.playback_failure.show(epoch, Diagnostic::recovery(&error), false);
                    if self.lyrics_editor_open || matches!(self.screen, Screen::Training | Screen::Library) {
                        self.notice = Some(Notice::error(format!(
                            "Output recovery failed: {error}. Your project and edits are retained."
                        )));
                    }
                }
            }
        }
        cx.notify();
    }

    pub(super) fn cancel_source_publication(&mut self, cx: &mut Context<Self>) {
        if self
            .source_publication
            .take()
            .is_some_and(|pending| pending.route.is_some())
            && self.audio_recovery.is_none()
        {
            self.settings.update(cx, |s, cx| {
                s.route_failed(
                    "Saved-project output retry was superseded by navigation.".into(),
                    cx,
                )
            });
        }
    }
    pub(super) fn adopt_source_publication(
        &mut self,
        output: &source_jobs::Output,
        recover: bool,
        cx: &mut Context<Self>,
    ) {
        let Some(hash) = output.publication_hash.clone() else {
            return;
        };
        self.source_publication = Some(PendingPublication {
            epoch: self.native_epoch,
            serial: 0,
            publication: integration::Publication {
                path: output.path.clone(),
                metadata_hash: hash,
            },
            saved_target: output.target.clone(),
            save_seq: self.source_save_seq,
            recover,
            route: None,
            reading: false,
            completed: None,
            failure: None,
        });
        #[cfg(feature = "ui-tests")]
        if let Some(receipt) = self.source_publication_fault.take() {
            ui_audio_recovery::quarantine_publication(output, &receipt)
                .expect("Isolated publication fault could not quarantine metadata");
        }
        self.read_source_publication(cx);
    }
    pub(super) fn retry_source_publication(&mut self, uid: String, cx: &mut Context<Self>) {
        let Some(pending) = &mut self.source_publication else { return; };
        pending.route = Some(uid);
        let needs_read = pending.completed.is_none();
        self.settings.update(cx, |settings, cx| settings.route_applying(cx));
        if needs_read {
            self.read_source_publication(cx);
        }
    }
    fn read_source_publication(&mut self, cx: &mut Context<Self>) {
        let Some(pending) = &mut self.source_publication else {
            return;
        };
        if pending.reading {
            return;
        }
        self.audio_recovery_serial += 1;
        pending.serial = self.audio_recovery_serial;
        let epoch = pending.epoch;
        let serial = pending.serial;
        let result = match &self.backend {
            Some(backend) => backend.read_publication(epoch, serial, pending.publication.clone())
                .map_err(|error| error.to_string()),
            None => Err(i18n::t("player.failure.providerFailure")),
        };
        match result {
            Ok(()) => {
                pending.reading = true;
                pending.failure = None;
            }
            Err(error) => self.source_publication_read(epoch, serial, Err(error), cx),
        }
    }
    pub(super) fn source_publication_read(
        &mut self,
        epoch: u64,
        serial: u64,
        result: Result<integration::Project, String>,
        cx: &mut Context<Self>,
    ) {
        if !self
            .source_publication
            .as_ref()
            .is_some_and(|p| p.epoch == epoch && p.serial == serial)
        {
            return;
        }
        let mut pending = self.source_publication.take().unwrap();
        if epoch != self.native_epoch || self.project.is_none() {
            if pending.route.is_some() && self.audio_recovery.is_none() {
                self.settings.update(cx, |s, cx| {
                    s.route_failed(
                        "Saved-project output retry was superseded by navigation.".into(),
                        cx,
                    )
                });
            }
            return;
        }
        // The writer is durable. Keep the current graph and take owner until
        // capture, training and native edits settle before binding the published media.
        if result.is_ok() && (self.source_job.is_some() || self.publication_audio_pending()) {
            pending.completed = result.ok().map(Box::new);
            self.source_publication = Some(pending);
            return;
        }
        match result {
            Ok(mut published) => {
                let previous = self.project.as_ref().unwrap();
                if self.source_target.is_some() || published.voice_song_id.is_none() {
                    published.voice_song_id.clone_from(&previous.voice_song_id);
                }
                let voice_owner_changed = published.voice_song_id != previous.voice_song_id;
                let saved_custom = published.raw["settings"]["custom"].as_array();
                let missing = previous.lane_specs.iter().filter(|lane| {
                    lane.custom && !saved_custom.is_some_and(|saved| {
                        saved.iter().any(|entry| entry["id"].as_str() == Some(lane.id.as_str()))
                    })
                }).map(|lane| lane.label.clone()).collect::<Vec<_>>();
                let saved_dir = published.dir.clone();
                let mut raw = previous.raw.clone();
                for key in ["name", "version", "songFile", "savedAt", "stemHashes"] {
                    raw[key] = published.raw[key].clone();
                }
                raw["settings"]["custom"] = published.raw["settings"]["custom"].clone();
                published.raw = raw;
                published.selection = previous.selection;
                published.pitch = previous.pitch.clone();
                published.vocal_duration = previous.vocal_duration;
                published.lyrics = previous.lyrics.clone();
                published.lyrics_raw = previous.lyrics_raw.clone();
                published.lyrics_fingerprint = previous.lyrics_fingerprint.clone();
                published.lyrics_error = previous.lyrics_error.clone();
                published.has_lyrics = previous.has_lyrics;
                let sidebar_retained = self.lyrics_sidebar.update(cx, |sidebar, cx| {
                    sidebar.relocate_owned(
                        &previous.dir.display().to_string(),
                        published.dir.display().to_string(),
                        published.name.clone(),
                        cx,
                    )
                });
                if self.source_working && self.has_queued_track_edits() {
                    self.save_edits.reanchor_track_adds(&previous.dir, &published.dir);
                }
                self.song_title = published.name.clone().into();
                self.project = Some(published);
                self.refresh_stem_export_lanes(cx);
                if voice_owner_changed {
                    self.refresh_voice_song_after_publication();
                }
                self.saved_seq = pending.save_seq;
                self.source_working = false;
                self.source_target = None;
                self.show_saved_project(&saved_dir, &missing, cx);
                self.library.update(cx, |l, cx| {
                    l.set_open_song(Some(self.song_title.clone()), cx)
                });
                if let Some(backend) = &self.backend {
                    backend.catalog();
                }
                self.sidebar_context(cx);
                if !sidebar_retained && !self.lyric_document.lines.is_empty() {
                    self.sidebar_ready(None, cx);
                }
                // Keep the live lanes editable through the metadata read.
                // Recovery now binds the newest mix to the published paths.
                let playback = PublicationPlayback {
                    play_serial: self.transport_flight.native_play.serial(),
                    was_playing: self.playing,
                    requested: None,
                };
                #[cfg(feature = "ui-tests")]
                { self.source_rebind_gap = playback.was_playing.then(|| (Instant::now(), None)); }
                self.playing = false;
                self.playhead.stop_projection();
                self.tracks_audio_failed = true;
                // This rebind owns the same epoch. Deferred Carry needs the
                // published lanes and must wait for this receipt.
                if let Some(uid) = pending.route {
                    self.submit_audio_recovery(uid, false, cx);
                } else if pending.recover {
                    let uid = self.settings.read(cx).output_uid();
                    self.submit_audio_recovery(uid, true, cx);
                }
                if let Some(recovery) = &mut self.audio_recovery {
                    recovery.publication_playback = Some(playback);
                }
            }
            Err(error) => {
                if self.playing { self.native_command_with_origin("pause".into(), false, cx); }
                self.tracks_audio_failed = true;
                self.playing = false;
                self.playhead.stop_projection();
                pending.reading = false;
                let message = format!(
                    "Project was saved to {}, but its publication could not be adopted: {error}. Retry the output route in Settings; the working document is retained.",
                    pending.publication.path.display()
                );
                self.settings
                    .update(cx, |s, cx| s.route_failed(message.clone(), cx));
                pending.route = None;
                pending.failure = Some(message.clone());
                self.source_publication = Some(pending);
                let mut notice = Notice::error(message);
                if let Some(refusal) = self.discard_queued_track_edits() {
                    notice.append_line(&refusal);
                }
                let queued_save = self.has_queued_project_save() || self.beat_auto_save;
                self.metronome_flight.metronome_save_requested = false;
                self.metronome_flight.metronome_save_waiting = false;
                self.transport_flight.native_rate_save_requested = false;
                self.carry_flight.carry_save_requested = false;
                self.region.save_requested = false;
                self.beat_auto_save = false;
                self.beat_auto_serials.clear();
                if queued_save {
                    if self.edit_seq == self.saved_seq {
                        self.edit_seq += 1;
                    }
                    notice.append_line(&i18n::t("carryLine.queuedSaveDidNotRun"));
                }
                if self.transport_flight.queued_loop.take().is_some() {
                    notice.append_line(&i18n::tv("app.native.loopNotApplied", &[("error", i18n::t("player.failure.prepare"))]));
                }
                if std::mem::take(&mut self.region.play_requested) {
                    notice.append_line(&i18n::t("player.failure.prepare"));
                }
                self.notice = Some(notice);
            }
        }
        cx.notify();
    }
}
