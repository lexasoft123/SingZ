#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
// Drop gate names at compile time from the distributable build.
macro_rules! gated_env {
    ($name:expr) => {{
        #[cfg(feature = "ui-tests")]
        { crate::gated_env::get($name) }
        #[cfg(not(feature = "ui-tests"))]
        { None::<std::ffi::OsString> }
    }};
}

// Voice attachment
mod voice;

// Audio playback and transport
#[path = "audio/playhead_overlay.rs"]
mod playhead_overlay;
#[path = "audio/restart_cycle.rs"]
mod restart_cycle;
#[path = "audio/audio_devices.rs"]
mod audio_devices;
#[path = "audio/audio_buffer.rs"]
mod audio_buffer;
#[path = "audio/audio_provider_host.rs"]
mod audio_provider_host;
#[path = "audio/native_graph.rs"]
mod native_graph;
#[path = "audio/playback_graph.rs"]
mod playback_graph;
#[path = "audio/integration.rs"]
mod integration;
#[path = "audio/audio_recovery_host.rs"]
mod audio_recovery_host;
#[path = "audio/playback_failure.rs"]
mod playback_failure;
#[path = "audio/carry_line.rs"]
mod carry_line;
#[path = "audio/carry_line_host.rs"]
mod carry_line_host;
#[path = "audio/carry_line_popover.rs"]
mod carry_line_popover;
#[path = "audio/metronome.rs"]
mod metronome;
#[path = "audio/metronome_store.rs"]
mod metronome_store;
#[path = "audio/transport.rs"]
mod transport;
#[path = "audio/transport_timing.rs"]
mod transport_timing;
#[path = "audio/transport_host.rs"]
mod transport_host;
#[path = "audio/metronome_host.rs"]
mod metronome_host;
#[path = "audio/save_edits_host.rs"]
mod save_edits_host;

// Microphone and recording
#[path = "recording/voice_takes_ui.rs"]
mod voice_takes_ui;
#[path = "recording/voice_monitor_ui.rs"]
mod voice_monitor_ui;
#[path = "recording/voice_strip_model.rs"]
mod voice_strip_model;
#[path = "recording/microphone.rs"]
mod microphone;
#[path = "recording/pitch_strip.rs"]
mod pitch_strip;
#[path = "recording/recording_recovery.rs"]
mod recording_recovery;

// Training
#[path = "training/training.rs"]
mod training;
#[path = "training/training_audio.rs"]
mod training_audio;
#[path = "training/training_capture.rs"]
mod training_capture;
#[path = "training/training_domain.rs"]
mod training_domain;
#[path = "training/training_lock.rs"]
mod training_lock;
#[path = "training/training_music.rs"]
mod training_music;
#[path = "training/training_preparation.rs"]
mod training_preparation;
#[path = "training/training_program.rs"]
mod training_program;
#[path = "training/training_progress.rs"]
mod training_progress;
#[path = "training/training_recording.rs"]
mod training_recording;
#[path = "training/training_recording_host.rs"]
mod training_recording_host;
#[path = "training/training_recording_store.rs"]
mod training_recording_store;
#[path = "training/training_run.rs"]
mod training_run;
#[path = "training/training_scoring.rs"]
mod training_scoring;
#[path = "training/training_session.rs"]
mod training_session;
#[path = "training/training_store.rs"]
mod training_store;

// Drive and synchronization
#[path = "drive/sync_dirty.rs"]
mod sync_dirty;
#[path = "drive/drive_auth.rs"]
mod drive_auth;
#[path = "drive/drive_http.rs"]
mod drive_http;
#[path = "drive/drive_plan.rs"]
mod drive_plan;
#[path = "drive/drive_remote.rs"]
mod drive_remote;
#[path = "drive/drive_hash_cache.rs"]
mod drive_hash_cache;
#[path = "drive/drive_snapshot.rs"]
mod drive_snapshot;
#[path = "drive/drive_empty.rs"]
mod drive_empty;
#[path = "drive/drive_local_ops.rs"]
mod drive_local_ops;
#[path = "drive/drive_retirement.rs"]
mod drive_retirement;
#[path = "drive/drive_retire_transaction.rs"]
mod drive_retire_transaction;
#[path = "drive/drive_publication.rs"]
mod drive_publication;
#[path = "drive/drive_graph.rs"]
mod drive_graph;
#[path = "drive/drive_state.rs"]
mod drive_state;
#[path = "drive/drive_sync.rs"]
mod drive_sync;
#[cfg(test)]
#[path = "drive/drive_sync_tests.rs"]
mod drive_sync_tests;
#[path = "drive/drive_adopt.rs"]
mod drive_adopt;
#[path = "drive/drive_service.rs"]
mod drive_service;
#[path = "drive/drive_host.rs"]
mod drive_host;
#[path = "drive/drive_restore.rs"]
mod drive_restore;
#[path = "drive/drive_restore_service.rs"]
mod drive_restore_service;
#[path = "drive/drive_restore_host.rs"]
mod drive_restore_host;
#[path = "drive/drive_projects.rs"]
mod drive_projects;
#[path = "drive/sync_scheduler.rs"]
mod sync_scheduler;
#[cfg(test)]
#[path = "drive/core_case_tables_tests.rs"]
mod core_case_tables_tests;

// Library and projects
#[path = "library/project_key.rs"]
mod project_key;
#[path = "library/audio_tags.rs"]
mod audio_tags;
#[path = "library/dates.rs"]
mod dates;
#[path = "library/directory_identity.rs"]
mod directory_identity;
#[path = "library/file_lease.rs"]
mod file_lease;
#[path = "library/tracks.rs"]
mod tracks;
#[path = "library/custom_tracks_host.rs"]
mod custom_tracks_host;
#[path = "library/empty_project_host.rs"]
mod empty_project_host;
#[path = "library/stem_export.rs"]
mod stem_export;
#[path = "library/stem_export_dialog.rs"]
mod stem_export_dialog;
#[path = "library/stem_export_host.rs"]
mod stem_export_host;
#[path = "library/library.rs"]
mod library;
#[path = "library/project_analysis.rs"]
mod project_analysis;
#[path = "library/project_lyrics.rs"]
mod project_lyrics;
#[path = "library/project_library.rs"]
mod project_library;
#[path = "library/project_import.rs"]
mod project_import;
#[path = "library/library_import.rs"]
mod library_import;
#[path = "library/project_picker.rs"]
mod project_picker;
#[path = "library/project_pitch.rs"]
mod project_pitch;
#[path = "library/project_publish.rs"]
mod project_publish;
#[path = "library/project_rename.rs"]
mod project_rename;
#[path = "library/project_delete.rs"]
mod project_delete;
#[path = "library/project_delete_dialog.rs"]
mod project_delete_dialog;
#[path = "library/project_delete_host.rs"]
mod project_delete_host;
#[path = "library/project_store.rs"]
mod project_store;
#[path = "library/migrate.rs"]
mod migrate;
#[path = "library/source_jobs.rs"]
mod source_jobs;

// Lyrics and karaoke
#[path = "lyrics/lyrics_countdown.rs"]
mod lyrics_countdown;
#[path = "lyrics/lyrics_view.rs"]
mod lyrics_view;
#[path = "lyrics/lyric_scroll_geometry.rs"]
mod lyric_scroll_geometry;
#[path = "lyrics/karaoke_host.rs"]
mod karaoke_host;
#[path = "lyrics/lrclib.rs"]
mod lrclib;
#[path = "lyrics/lyrics_resolution.rs"]
mod lyrics_resolution;
#[path = "lyrics/lyrics_sidebar.rs"]
mod lyrics_sidebar;
#[path = "lyrics/lyrics_sidebar_host.rs"]
mod lyrics_sidebar_host;
#[path = "lyrics/lyrics_edit.rs"]
mod lyrics_edit;
#[path = "lyrics/lyrics_editor.rs"]
mod lyrics_editor;
#[path = "lyrics/lyrics_store.rs"]
mod lyrics_store;
#[path = "lyrics/lyrics_envelope.rs"]
mod lyrics_envelope;
#[path = "lyrics/lyrics_align.rs"]
mod lyrics_align;
#[path = "lyrics/alignmentoutcome_domain.rs"]
mod alignmentoutcome_domain;
#[cfg(feature = "ui-tests")]
#[path = "lyrics/lyric_glow.rs"]
mod lyric_glow;

// Analysis and models
#[path = "analysis/analysis_host.rs"]
mod analysis_host;
#[path = "analysis/analyze_provenance.rs"]
mod analyze_provenance;
#[path = "analysis/engine_status.rs"]
mod engine_status;
#[path = "analysis/engine_setup.rs"]
mod engine_setup;
#[path = "analysis/engine_setup_host.rs"]
mod engine_setup_host;
#[path = "analysis/beat.rs"]
mod beat;
#[path = "analysis/beat_grid.rs"]
mod beat_grid;
#[path = "analysis/beat_analysis.rs"]
mod beat_analysis;
#[path = "analysis/model_catalog.rs"]
mod model_catalog;
#[path = "analysis/model_install.rs"]
mod model_install;
#[path = "analysis/model_service.rs"]
mod model_service;
#[path = "analysis/speech_model_offer.rs"]
mod speech_model_offer;
#[path = "analysis/models.rs"]
mod models;

// Downloads
#[path = "downloads/downloads_view.rs"]
mod downloads_view;

// Desktop shell and lifecycle
#[path = "desktop/desktop_drop.rs"]
mod desktop_drop;
#[cfg(any(test, target_os = "linux", target_os = "windows"))]
#[path = "desktop/system_motion.rs"]
mod system_motion;
#[path = "desktop/desktop_actions.rs"]
mod desktop_actions;
#[path = "desktop/desktop_keyboard.rs"]
mod desktop_keyboard;
#[path = "desktop/desktop_window_state.rs"]
mod desktop_window_state;
#[path = "desktop/desktop_lifecycle.rs"]
mod desktop_lifecycle;
#[path = "desktop/native_build_info.rs"]
mod native_build_info;
#[path = "desktop/diagnostics.rs"]
mod diagnostics;
#[path = "desktop/process_registry.rs"]
mod process_registry;
#[path = "desktop/diagnostics_host.rs"]
mod diagnostics_host;
#[path = "desktop/system_ui.rs"]
mod system_ui;
#[path = "desktop/log_panel.rs"]
mod log_panel;
#[path = "desktop/quick_start.rs"]
mod quick_start;
#[path = "desktop/quick_start_store.rs"]
mod quick_start_store;
#[path = "desktop/release_highlights.rs"]
mod release_highlights;
#[path = "desktop/whats_new.rs"]
mod whats_new;
#[path = "desktop/settings.rs"]
mod settings;
#[path = "desktop/updater_manifest.rs"]
mod updater_manifest;
#[path = "desktop/updater_apply.rs"]
mod updater_apply;
#[path = "desktop/updater_fetch.rs"]
mod updater_fetch;
#[path = "desktop/updater_host.rs"]
mod updater_host;
#[path = "desktop/updater_lock.rs"]
mod updater_lock;
#[path = "desktop/updater_stage.rs"]
mod updater_stage;
#[path = "desktop/updater_state.rs"]
mod updater_state;
#[path = "desktop/updater_swap.rs"]
mod updater_swap;
#[path = "desktop/updater_zip.rs"]
mod updater_zip;
#[path = "desktop/updater_uninstall.rs"]
mod updater_uninstall;
#[cfg(windows)]
#[path = "desktop/updater_winsec.rs"]
mod updater_winsec;
#[path = "desktop/window_chrome.rs"]
mod window_chrome;

// Shared interface
#[path = "ui/a11y.rs"]
mod a11y;
#[path = "ui/notice.rs"]
mod notice;
#[path = "ui/shell_motion.rs"]
mod shell_motion;
#[path = "ui/text_context_menu.rs"]
mod text_context_menu;
#[path = "ui/timeline_viewport.rs"]
mod timeline_viewport;
#[path = "ui/frame_demand.rs"]
mod frame_demand;
#[path = "ui/poll_cadence.rs"]
mod poll_cadence;
#[path = "ui/timeline_host.rs"]
mod timeline_host;
#[path = "ui/ruler_clearance.rs"]
mod ruler_clearance;
#[path = "ui/region_gesture.rs"]
mod region_gesture;
#[path = "ui/region_host.rs"]
mod region_host;
#[path = "ui/backdrop_clock.rs"]
mod backdrop_clock;
#[path = "ui/dialog_scrim.rs"]
mod dialog_scrim;
#[path = "ui/background.rs"]
mod background;
#[path = "ui/guide_layout.rs"]
mod guide_layout;
#[path = "ui/header.rs"]
mod header;
#[path = "ui/i18n.rs"]
mod i18n;
#[path = "ui/locale_service.rs"]
mod locale_service;
#[path = "ui/locale_host.rs"]
mod locale_host;
#[path = "ui/language_menu.rs"]
mod language_menu;
#[cfg(test)]
#[path = "ui/native_line_break_tests.rs"]
mod native_line_break_tests;
#[path = "ui/overlay_gate.rs"]
mod overlay_gate;
#[path = "ui/text_rendering.rs"]
mod text_rendering;
#[path = "ui/inflight.rs"]
mod inflight;
#[cfg(test)]
#[path = "ui/inflight_tests.rs"]
mod inflight_tests;
#[cfg(feature = "ui-tests")]
#[path = "ui/frame_log.rs"]
mod frame_log;
#[path = "ui/waveform.rs"]
mod waveform;

// UI test drivers and instrumentation
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_voice_takes.rs"]
mod ui_voice_takes;
#[path = "ui_tests/gated_env.rs"]
mod gated_env;
#[cfg(all(feature="ui-tests",target_os="macos"))]
#[path = "ui_tests/ui_desktop_lifecycle.rs"]
mod ui_desktop_lifecycle;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_project_key.rs"]
mod ui_project_key;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_region.rs"]
mod ui_region;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_catalog.rs"]
mod ui_catalog;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_song_output.rs"]
mod ui_song_output;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_timeline.rs"]
mod ui_timeline;
#[path = "ui_tests/alloc_probe.rs"]
mod alloc_probe;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_lyrics_countdown.rs"]
mod ui_lyrics_countdown;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_desktop_keyboard.rs"]
mod ui_desktop_keyboard;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_metronome_keyboard.rs"]
mod ui_metronome_keyboard;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_crash.rs"]
mod ui_crash;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_drive_restore.rs"]
mod ui_drive_restore;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_audio_provider.rs"]
mod ui_audio_provider;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_empty_drive.rs"]
mod ui_empty_drive;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_drive_retirement.rs"]
mod ui_drive_retirement;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_audio_settings.rs"]
mod ui_audio_settings;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_audio_recovery.rs"]
mod ui_audio_recovery;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_benchmark.rs"]
mod ui_benchmark;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_grain.rs"]
mod ui_grain;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_integration.rs"]
mod ui_integration;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_perf_scenario.rs"]
mod ui_perf_scenario;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_library_review.rs"]
mod ui_library_review;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_log_review.rs"]
mod ui_log_review;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_lyrics_review.rs"]
mod ui_lyrics_review;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_lyrics_scroll.rs"]
mod ui_lyrics_scroll;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_lyrics_editor.rs"]
mod ui_lyrics_editor;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_lyrics_align.rs"]
mod ui_lyrics_align;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_analysis_lyrics_races.rs"]
mod ui_analysis_lyrics_races;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_lyrics_sidebar.rs"]
mod ui_lyrics_sidebar;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_project_picker.rs"]
mod ui_project_picker;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_library_import.rs"]
mod ui_library_import;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_whats_new.rs"]
mod ui_whats_new;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_engine_setup.rs"]
mod ui_engine_setup;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_diagnostics.rs"]
mod ui_diagnostics;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_metronome.rs"]
mod ui_metronome;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_beat_detection.rs"]
mod ui_beat_detection;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_microphone.rs"]
mod ui_microphone;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_models.rs"]
mod ui_models;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_drive.rs"]
mod ui_drive;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_locale.rs"]
mod ui_locale;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_native_lyrics.rs"]
mod ui_native_lyrics;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_quick_start.rs"]
mod ui_quick_start;
#[cfg(all(feature = "ui-tests", target_os = "macos"))]
#[path = "ui_tests/ui_accessibility.rs"]
mod ui_accessibility;
#[cfg(all(feature = "ui-tests", any(target_os = "macos", target_os = "windows")))]
#[path = "ui_tests/ui_accessibility_routes.rs"]
mod ui_accessibility_routes;
#[cfg(all(feature = "ui-tests", target_os = "macos"))]
#[path = "ui_tests/ui_shell_parity.rs"]
mod ui_shell_parity;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_remote.rs"]
mod ui_remote;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_review.rs"]
mod ui_review;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_smoke.rs"]
mod ui_smoke;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_project_lifecycle.rs"]
mod ui_project_lifecycle;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_source.rs"]
mod ui_source;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_migration.rs"]
mod ui_migration;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_text_phase.rs"]
mod ui_text_phase;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_title.rs"]
mod ui_title;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training.rs"]
mod ui_training;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_audio.rs"]
mod ui_training_audio;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_capture.rs"]
mod ui_training_capture;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_history.rs"]
mod ui_training_history;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_preparation.rs"]
mod ui_training_preparation;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_run.rs"]
mod ui_training_run;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_keyboard.rs"]
mod ui_training_keyboard;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_running_keyboard.rs"]
mod ui_training_running_keyboard;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_song_keyboard.rs"]
mod ui_training_song_keyboard;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_feedback.rs"]
mod ui_training_feedback;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_playback_graph.rs"]
mod ui_playback_graph;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_recovery.rs"]
mod ui_training_recovery;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_input_recovery.rs"]
mod ui_training_input_recovery;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_recording.rs"]
mod ui_training_recording;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_training_recording_recovery.rs"]
mod ui_training_recording_recovery;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_recording_publication_recovery.rs"]
mod ui_recording_publication_recovery;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_project_delete.rs"]
mod ui_project_delete;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_custom_tracks.rs"]
mod ui_custom_tracks;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_during_save.rs"]
mod ui_during_save;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_empty_project.rs"]
mod ui_empty_project;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_carry_line.rs"]
mod ui_carry_line;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_transport_timing.rs"]
mod ui_transport_timing;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_transport_legs.rs"]
mod ui_transport_legs;
#[cfg(feature="ui-tests")]
#[path = "ui_tests/ui_stem_export.rs"]
mod ui_stem_export;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_open_steps.rs"]
mod ui_open_steps;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_long_library.rs"]
mod ui_long_library;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_bar_edit.rs"]
mod ui_bar_edit;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_first_run.rs"]
mod ui_first_run;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_space_focus.rs"]
mod ui_space_focus;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_played_edge.rs"]
mod ui_played_edge;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_settings_relaunch.rs"]
mod ui_settings_relaunch;
#[cfg(feature = "ui-tests")]
#[path = "ui_tests/ui_voice_monitor.rs"]
mod ui_voice_monitor;

// Build-time shared modules exercised by unit tests
#[cfg(test)]
#[path="../build_config.rs"]
mod build_config;
#[cfg(test)]
#[path="../build_graph.rs"]
mod build_graph;

use crate::a11y::DialogSurface as _;
use notice::Notice;
#[cfg(feature = "ui-tests")]
#[used]
static SINGZ_GPUI_UI_TESTS_BUILD_MARKER: &[u8] = b"SINGZ_GPUI_UI_TESTS_BUILD_MARKER";
#[cfg(feature = "ui-tests")]
static UI_FRAME_REQUESTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
#[cfg(feature = "ui-tests")]
static UI_FRAME_DEMAND_BITS: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;
use std::collections::HashMap;
use std::sync::Arc;
use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    rc::Rc,
    time::{Duration, Instant},
};

use singz_uikit::{
    glow, pill,
    tokens::{ACCENT, BG, DIM, FAINT, TEXT},
};
const COLORS: [u32; 7] = [
    0xff5c65, 0xffc53d, 0x527dff, 0xf98424, 0xda81da, 0x27e7bb, 0xc7e06a,
];
const LYRICS: [&str; 6] = [
    "Let the city fade away",
    "Find a little room to breathe",
    "Every note will light the way",
    "Sing the song you carry underneath",
    "Let the moment find its place",
    "And begin again with me",
];
const DURATION: f64 = 192.;
fn clock(s: f64) -> String {
    format!("{}:{:02}", s as u32 / 60, s as u32 % 60)
}
#[derive(Default)]
struct FrameStats {
    last: Option<Instant>,
    advancing_glow_draws: usize,
    intervals: Vec<f64>,
    paint: Vec<f64>,
}
struct PaintTimer {
    start: Instant,
    stats: Rc<RefCell<FrameStats>>,
}
impl Drop for PaintTimer {
    fn drop(&mut self) {
        let now = Instant::now();
        let mut s = self.stats.borrow_mut();
        if let Some(last) = s.last {
            s.intervals
                .push(self.start.duration_since(last).as_secs_f64() * 1000.);
        }
        s.last = Some(self.start);
        s.paint
            .push(now.duration_since(self.start).as_secs_f64() * 1000.);
        if s.paint.len() == 180 {
            let count = s.intervals.len();
            let avg = s.intervals.iter().sum::<f64>() / count as f64;
            s.intervals.sort_by(f64::total_cmp);
            s.paint.sort_by(f64::total_cmp);
            eprintln!(
                "PERF draw cadence {:.1} fps, interval p95 {:.2} ms, lyrics CPU p95 {:.2} ms",
                1000. / avg,
                s.intervals[count * 95 / 100],
                s.paint[171]
            );
            eprintln!(
                "PERF_JSON {{\"draw_fps\":{:.4},\"window_ms\":{:.4},\"frame_interval_p95_ms\":{:.4},\"frame_interval_p99_ms\":{:.4},\"lyrics_cpu_p95_ms\":{:.4},\"frames\":{}}}",
                1000. / avg,
                s.intervals.iter().sum::<f64>(),
                s.intervals[count * 95 / 100],
                s.intervals[count * 99 / 100],
                s.paint[171],
                count
            );
            eprintln!(
                "EFFECT_JSON {{\"advancing_glow_draws\":{}}}",
                s.advancing_glow_draws
            );
            s.advancing_glow_draws = 0;
            s.intervals.clear();
            s.paint.clear();
        }
    }
}
type LyricLayout = Vec<(f32, f32, Vec<(String, f32, f32, f32)>)>;
#[derive(Clone, Copy, PartialEq)]
enum Screen {
    Training,
    Player,
    Library,
    Settings,
    Log,
    Models,
}

#[derive(Clone)]
struct SourceResume {
    restart_cycle: restart_cycle::RestartCycle,
    play_serial: u64,
    position: f64,
    playing: bool,
    mode: Option<source_jobs::Mode>,
    title: Option<String>,
    dirty: bool,
    mix: project_store::Mix,
}
struct RenamePending {
    epoch: u64,
    resume: SourceResume,
    working: bool,
    active_dir: std::path::PathBuf,
    target: Option<source_jobs::Target>,
}
struct ImportPending {
    epoch:u64,
    resume:SourceResume,
    mode:project_import::Mode,
}
struct DeleteRestore {
    active_dir: std::path::PathBuf,
    working: bool,
    target: Option<source_jobs::Target>,
    resume: SourceResume,
}
struct DeletePending {
    loaded: bool,
    restore: Option<DeleteRestore>,
}
struct Player {
    /// A poll drained a non-telemetry event; keeps `poll_cadence` fast.
    poll_hot: bool,
    desktop_shutdown_done: bool,
    desktop_exit: Option<desktop_actions::DesktopExit>,
    exit_after_save: Option<desktop_actions::SaveExit>,
    desktop_window_state: Option<desktop_window_state::StateStore>,
    practice: Option<training_run::Run>,
    practice_reached: Option<(usize, usize)>,
    training_serial: u64,
    training_test: Option<u64>,
    training_last: Option<training_audio::Status>,
    training_stopped: u64,
    microphone: Option<microphone::Service>,
    mic_prefs: microphone::Prefs,
    mic_prefs_valid: bool,
    mic_pref_seq: u64,
    mic_pref_error: Option<String>,
    mic_view: microphone::View,
    mic_requested: bool,
    mic_permission_requested: bool,
    mic_serial: u64,
    mic_intent: Option<microphone::Intent>,

    native_graph: u64,
    native_lane_revision: u64,
    native_carry_revision: u64,
    carry: carry_line::Desired,
    carry_open: bool,

    carry_popover: Entity<carry_line_popover::Popover>,

    carry_document: Option<Arc<project_lyrics::Document>>,
    carry_mask: Option<Arc<Vec<bool>>>,

    #[cfg(feature="ui-tests")]
    last_playback_status: Option<integration::Status>,
    #[cfg(feature="ui-tests")]
    loading_play_refusals: u64,
    #[cfg(feature="ui-tests")]
    source_resume_probe: Option<ui_source::ResumeProbe>,
    #[cfg(feature="ui-tests")]
    source_rebind_gap: Option<(Instant, Option<Duration>)>,
    #[cfg(feature="ui-tests")]
    source_seek_receipt: Option<integration::Status>,
    #[cfg(feature="ui-tests")]
    source_publication_fault: Option<std::path::PathBuf>,
    #[cfg(feature="ui-tests")]
    notice_close_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    backend: Option<integration::Backend>,
    voice: voice::Attachment,
    voice_takes: voice_takes_ui::Takes,
    audio_provider: Option<integration::ProviderSnapshot>,

    native_epoch: u64,
    native_rate: f32,
    edit_seq: u64,
    saved_seq: u64,
    saving: bool,
    focus_player: bool,
    lyric_document: Arc<project_lyrics::Document>,
    success_toast: Entity<singz_uikit::Toast>,
    rename_error: Entity<notice::ErrorToast>,
    stem_export_dialog: Entity<stem_export_dialog::Dialog>,
    stem_export_service: Option<stem_export::Service>,
    stem_export_open: bool,
    stem_export_lanes: Vec<tracks::Lane>,
    stem_export_session: u64,
    stem_export_prompt: bool,
    stem_export_close_pending: bool,
    stem_export_job: Option<u64>,
    stem_export_inputs: Vec<std::path::PathBuf>,
    stem_export_working_root: Option<std::path::PathBuf>,
    #[cfg(feature="ui-tests")]
    stem_export_picker_paths: std::collections::VecDeque<Option<std::path::PathBuf>>,
    #[cfg(feature="ui-tests")]
    stem_export_finished_ids: Vec<u64>,
    library_import: Entity<library_import::ImportDialog>,
    library_import_open:bool,
    library_import_root:Option<std::path::PathBuf>,
    library_import_epoch:u64,
    import_pending:Option<ImportPending>,
    project_picker: Entity<project_picker::Picker>,
    project_picker_open: bool,
    project_picker_session: u64,
    project_picker_prompt_serial: u64,
    project_picker_prompt: Option<(u64,u64)>,
    project_library_service: Option<project_library::Service>,
    project_library_pending: Option<u64>,
    project_library_moving: bool,
    project_library_snapshot: Option<project_library::Snapshot>,
    catalog_root: std::path::PathBuf,
    locale_service: locale_service::Service,
    locale_revision: u64,
    language_state: Option<i18n::LocaleState>,
    language_menu: Entity<language_menu::LanguageMenu>,
    drive_service: Option<drive_service::Service>,
    drive_restore_service: Option<drive_restore_service::Service>,
    drive_restore_snapshot: drive_restore_service::Snapshot,
    drive_projects: Entity<drive_projects::Dialog>,
    drive_projects_open: bool,
    drive_snapshot: drive_state::Snapshot,
    drive_root_waiting: Option<Option<std::path::PathBuf>>,
    #[cfg(feature="ui-tests")]
    drive_test_urls: Vec<String>,
    project_delete: Entity<project_delete_dialog::DeleteDialog>,

    delete_target: Option<project_delete::Target>,

    lyrics_editor: Entity<lyrics_editor::Editor>,
    lyrics_sidebar:Entity<lyrics_sidebar::Sidebar>,

    lyrics_sidebar_intent:lyrics_resolution::Intent,
    lyrics_sidebar_job:lyrics_resolution::Intent,
    lyrics_sidebar_next:Option<lyrics_resolution::Intent>,
    lyrics_sidebar_editor_after:bool,
    lyrics_sidebar_import_after:Option<project_import::Mode>,
    lyrics_sidebar_rename_after:Option<String>,
    lyrics_sidebar_needs:Vec<lyrics_align::NeedModel>,
    lyrics_sidebar_download:Option<model_service::Service>,
    lyrics_sidebar_download_waiting:bool,
    lyrics_sidebar_download_started:bool,
    lyrics_sidebar_download_epoch:u64,
    #[cfg(feature="ui-tests")]
    lyrics_sidebar_settled:Vec<(u64,u64)>,
    lyrics_editor_open: bool,

    lyrics_editor_generation: u64,
    lyrics_editor_epoch: u64,

    lyrics_editor_save_revision: u64,
    lyrics_editor_credit:Option<String>,
    lyrics_edit_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    lyrics_precise_cap: bool,

    lyrics_needs: Vec<lyrics_align::NeedModel>,
    lyrics_download_service: Option<model_service::Service>,

    lyrics_download_started: bool,
    lyrics_envelope_cache: Option<Arc<lyrics_envelope::Envelopes>>,
    native_glows: Rc<RefCell<project_lyrics::GlowCache>>,
    project: Option<integration::Project>,
    loading: bool,
    open_stage: integration::OpenStage,
    open_title: SharedString,
    open_fraction: f32,
    opening_was_uncovered: bool,
    source_open_title: Option<SharedString>,
    duration: f64,
    screen: Screen,
    #[cfg(feature = "ui-tests")]
    text_phase_check: bool,
    loaded_song: bool,
    notice: Option<Notice>,
    previous_screen: Screen,
    songs_catalog: bool,
    header: Entity<header::Header>,
    downloads: Entity<downloads_view::DownloadsView>,
    downloads_handoff_epoch: Option<u64>,
    backdrop_clock: backdrop_clock::Clock,
    background: background::Background,
    transport: Entity<transport::Transport>,
    pitch_strip: Entity<pitch_strip::PitchStrip>,
    karaoke: bool,
    karaoke_preferred: bool,
    karaoke_pref_seq: u64,
    karaoke_pref_saved_seq: u64,
    tempo: f32,
    paint_beats: Option<Rc<beat::Beats>>,
    beat_cache: Rc<RefCell<beat_grid::Cache>>,
    beat_handles: Entity<beat_grid::Handles>,
    beat_job_serial: u64,
    beat_mutation: u64,
    beat_job: Option<(u64, u64, bool)>,
    beat_progress: f32,
    beat_result: Option<(beat_analysis::Output, bool)>,
    beat_auto_serials: std::collections::HashSet<u64>,
    beat_auto_save: bool,
    metronome_ui: Entity<metronome::MetPopover>,
    metronome_open: bool,
    metronome: beat::Metronome,
    beats: Option<beat::Beats>,

    met_prefs_ready: bool,

    analysis_progress: Option<f32>,
    analysis_job: Option<u64>,

    #[cfg(feature = "ui-tests")]
    timing_analysis_override: Option<(String,f32)>,
    master_volume: f32,
    library: Entity<library::LibraryScreen>,
    training: Entity<training::TrainingScreen>,
    training_store: Option<training_store::Service>,
    training_store_revision: u64,
    training_profile_sent: Option<(training_progress::Preferences, training_store::Controls)>,
    training_recorded: Option<String>,
    training_recorder: training_recording::Recorder,
    training_recording_store: Option<training_recording_store::Service>,
    training_recording_exports: HashMap<u64,(String,u64)>,
    #[cfg(feature="ui-tests")]
    training_recording_prompt_paths: std::collections::VecDeque<Option<std::path::PathBuf>>,
    settings: Entity<settings::SettingsScreen>,
    models: Entity<models::ModelsScreen>,
    model_service: Option<model_service::Service>,
    model_revision: u64,
    model_auto_checked: bool,
    source_service: Option<source_jobs::Service>,
    source_status: Arc<source_jobs::Snapshot>,
    engine_status:Option<engine_status::EngineStatus>,
    engine_status_started:Option<Instant>,
    source_engine_revision:u64,
    engine_setup:Entity<engine_setup::EngineSetup>,
    engine_setup_checker:Option<source_jobs::Service>,
    engine_setup_check:Option<(u64,u64)>,
    engine_setup_session:u64,
    #[cfg(feature="ui-tests")]
    engine_setup_external_urls:Vec<String>,
    source_job: Option<u64>,
    source_saving: bool,
    source_split: Option<source_jobs::Mode>,
    source_split_combined: bool,
    source_combined_next: Option<(u64, u64)>,
    source_cancelling: Option<u64>,
    source_split_handoff: Option<source_jobs::SplitHandoff<(source_jobs::Output, SourceResume)>>,
    source_lyrics_fingerprint: Option<Option<String>>,
    rename_pending: Option<RenamePending>,
    focus_after_title: bool,
    source_working: bool,
    source_target: Option<source_jobs::Target>,
    deferred_source_open: Option<(source_jobs::Output, Option<SourceResume>, u64)>,
    /// The file the running source job opens.
    source_open_input: Option<std::path::PathBuf>,
    /// The file behind the song of this epoch, for Retry when its audio cannot start.
    source_open_retry: Option<(u64, std::path::PathBuf)>,
    source_pending: Option<(u64, bool, Option<source_jobs::Target>, Option<SourceResume>, std::path::PathBuf)>,
    startup_reopen_path: Option<std::path::PathBuf>,
    log_panel: Entity<log_panel::LogPanel>,
    diagnostics:Option<diagnostics::Service>,
    diagnostics_revision:u64,
    diagnostics_open_started:Option<(u64,Instant)>,
    diagnostics_session:u64,

    #[cfg(feature="ui-tests")]
    diagnostics_prompt_paths:std::collections::VecDeque<Option<std::path::PathBuf>>,
    #[cfg(feature="ui-tests")]
    diagnostics_prompt_requests:Vec<Option<String>>,
    _subscriptions: Vec<Subscription>,
    song_title: SharedString,
    song_artist: SharedString,
    glow_textures: Rc<HashMap<&'static str, Arc<RenderImage>>>,
    glow_bands: Rc<HashMap<&'static str, Vec<Arc<RenderImage>>>>,
    frame_stats: Rc<RefCell<FrameStats>>,
    shape_cache: Rc<RefCell<lyrics_view::ShapeCache>>,
    layout_cache: Rc<RefCell<Option<(i32, LyricLayout)>>>,
    lyric_scroll: Rc<Cell<f32>>,
    lyric_scroll_target: Rc<Cell<f32>>,
    lyric_centering: Rc<Cell<Option<lyrics_view::Centering>>>,
    lyric_active: Rc<Cell<usize>>,
    lyric_countdown_clock: Rc<RefCell<lyrics_countdown::PulseClock>>,
    lyric_extent: Rc<Cell<f32>>,
    lyric_ai_note_top:Rc<Cell<f32>>,
    lyric_ai_note_height: Rc<Cell<f32>>,
    lyric_pressed: Option<(usize, Point<Pixels>)>,
    lyric_hovered: Option<usize>,
    lyric_hover_motion: Rc<Cell<lyrics_view::RowTransition>>,
    lyric_active_motion: Rc<Cell<lyrics_view::RowTransition>>,
    lyric_view_height: Rc<Cell<f32>>,
    lyric_horizontal: Rc<Cell<bool>>,
    lyric_scroll_geometry: Rc<Cell<lyric_scroll_geometry::Geometry>>,
    lyric_scroll_handle: ScrollHandle,
    stem_scroll_handle: ScrollHandle,
    lyric_scroll_active: Rc<Cell<bool>>,
    lyric_hits: Rc<RefCell<Vec<(usize, Bounds<Pixels>)>>>,
    playing: bool,
    playhead: transport_timing::Playhead,
    track_name_input: Entity<gpui_kit::component::input::InputState>,
    track_rename: Option<(u64,String)>,

    tracks_audio_failed: bool,
    audio_recovery: Option<audio_recovery_host::PendingRecovery>,
    playback_failure: playback_failure::Panel,
    audio_recovery_serial: u64,
    helper_recovery: Option<u64>,
    helper_recovery_budget: integration::AutomaticRecoveryBudget,
    source_publication: Option<audio_recovery_host::PendingPublication>,
    source_save_seq: u64,
    lane_entered: HashMap<String,Instant>,
    track_focus_removed: Vec<usize>,
    track_focus_after_name: bool,
    track_action_focus: [[FocusHandle;2];tracks::LANE_SLOTS],
    track_mix_focus: [[FocusHandle;2];tracks::LANE_SLOTS],
    track_reset_focus: [FocusHandle;2],
    track_header_focus: [FocusHandle;2],
    track_gain_focus: [FocusHandle;tracks::LANE_SLOTS],
    #[cfg(feature="ui-tests")]
    track_bounds: Rc<RefCell<HashMap<String,Bounds<Pixels>>>>,
    #[cfg(feature="ui-tests")]
    ruler_frame: Rc<ruler_clearance::Frame>,
    #[cfg(feature="ui-tests")]
    empty_picker_paths: std::collections::VecDeque<Vec<std::path::PathBuf>>,
    muted: [bool; tracks::LANE_SLOTS],
    solo: [bool; tracks::LANE_SLOTS],
    gain: [u8; tracks::LANE_SLOTS],
    fade: [f32; tracks::LANE_SLOTS],
    looping: bool,
    region: region_host::State,
    restart_cycle: restart_cycle::RestartCycle,
    view_start: f64,
    view_end: f64,
    timeline: timeline_viewport::Navigation,
    transpose: i32,
    header_drag: Rc<Cell<bool>>,
    focus_handle: FocusHandle,
    export_zoom_scope: FocusHandle,
    zoom_focus: [FocusHandle; 3],
    /// The notice's Close button: a notice is a modal alert, so focus lives in it.
    notice_focus: FocusHandle,
    previous_focus: Option<FocusHandle>,
    modal_was_open: bool,
    notice_was_open: bool,
    /// The control that held focus when a notice or scrim took it, restored once nothing owns input again.
    overlay_restore: Option<(u64,FocusHandle)>,
    quick_start: Entity<quick_start::QuickStart>,
    whats_new: Entity<whats_new::WhatsNew>,
    release_service: Option<release_highlights::Service>,
    release_startup_ready: bool,
    release_pending: Option<release_highlights::ReleaseNotes>,
    update_snapshot: Option<updater_host::Snapshot>,
    #[cfg(feature = "ui-tests")]
    release_external_urls: Vec<String>,
    #[cfg(feature = "ui-tests")]
    release_unexpected_browse: usize,
    capture_file: Option<std::path::PathBuf>,
    started: Instant,
    last: Instant,
    transport_flight: transport_host::TransportFlight,
    metronome_flight: metronome_host::MetronomeFlight,
    save_edits: save_edits_host::SaveEdits,
    carry_flight: carry_line_host::CarryFlight,
    lyrics_flight: lyrics_sidebar_host::LyricsFlight,
    tracks_flight: custom_tracks_host::TracksFlight,
    delete_flight: project_delete_host::DeleteFlight,
    diagnostics_flight: diagnostics_host::DiagnosticsFlight,
    provider_flight: audio_provider_host::ProviderFlight,
}
impl Player {
    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let diagnostics=(!integration::fixture_mode()).then(||{
            let user_data = audio_devices::directory();
            let config = diagnostics::Config::native(user_data.join("logs"), release_highlights::CURRENT_VERSION);
            let service=diagnostics::Service::new(config.clone());
            let displays = cx.displays().into_iter().map(|display| {
                let dimensions = display.bounds().size;
                let scale = window.display(cx).filter(|active| active.id() == display.id())
                    .map(|_| format!(" @{}x", window.scale_factor())).unwrap_or_default();
                format!("{}x{}{scale}", f32::from(dimensions.width), f32::from(dimensions.height))
            }).collect::<Vec<_>>().join(" · ");
            diagnostics::startup(service.sink(), &config, &user_data, &displays);
            diagnostics::install_global_sink(&service.sink());
            #[cfg(target_os = "windows")]
            dialog_scrim::log_windows_glass(window, service.sink());
            service
        });
        let track_name_input=cx.new(|cx|gpui_kit::component::input::InputState::new(window,cx));
        let track_name_subscription = cx.subscribe_in(&track_name_input, window, |this, input, event, window, cx| {
            use gpui_kit::component::input::InputEvent;
            match event {
                InputEvent::PressEnter { .. } => this.commit_track_name(cx),
                InputEvent::Blur if !text_context_menu::owns_edit_focus(input.read(cx), window, cx) => {
                    this.commit_track_name(cx);
                }
                _ => {}
            }
        });
        let language_menu=cx.new(|cx|language_menu::LanguageMenu::new(window,cx));
        let language_subscription=cx.subscribe_in(&language_menu,window,|this,_,event,_,cx|{
            if let language_menu::Event::Pick(language)=event {if let Err(error)=this.locale_service.pick(*language){this.notice=Some(Notice::error(error.to_string()));}}
            cx.notify();
        });
        let quick_start = cx.new(|cx| quick_start::QuickStart::new(window, cx));
        let guide_anchors = quick_start.read(cx).anchors.clone();
        let quick_subscription = cx.subscribe(&quick_start, |this, _, event, cx| {
            match event {
                quick_start::Event::Target(id) => {
                    if let Some(bounds) = this.quick_start.read(cx).anchors.get(id) {
                        if matches!(*id, "browse" | "saved" | "sync") {
                            this.library.read(cx).reveal_guide(bounds);
                        } else if *id == "stems" {
                            this.stem_scroll_handle.set_offset(point(px(0.), px(0.)));
                        } else if *id == "record" {
                            if let Some(project) = &this.project {
                                this.stem_scroll_handle.scroll_to_top_of_item(project.lanes.len());
                            }
                        }
                    }
                }
                quick_start::Event::Closed => {}
            }
            cx.notify();
        });
        let whats_new=cx.new(|cx|whats_new::WhatsNew::new(window,cx));
        let release_service=(!integration::fixture_mode()).then(||release_highlights::Service::new(audio_devices::directory()));
        let release_startup_ready=release_service.is_none();
        let release_subscription=cx.subscribe(&whats_new,|this,_,event,cx|{
            match event {
                whats_new::Event::Closed=>{
                    if let Some(service)=&this.release_service {let _=service.acknowledge();}
                    this.whats_new.update(cx,|s,cx|s.close(cx));
                },
                whats_new::Event::External(url)=>{
                    #[cfg(feature="ui-tests")]
                    if std::env::var_os("SINGZ_GPUI_WHATS_NEW_TEST").is_some()
            || std::env::var_os("SINGZ_GPUI_SETTINGS_KEYBOARD_TEST").is_some(){
                        this.release_external_urls.push(url.clone());cx.notify();return;
                    }
                    system_ui::open_url(cx, url);
                },
            }
            cx.notify();
        });
        a11y::bind_keys(cx);
        cx.bind_keys([
            KeyBinding::new("tab", HoldTab, Some("SingZTabHeld")),
            KeyBinding::new("shift-tab", HoldTab, Some("SingZTabHeld")),
        ]);
        let success_toast=cx.new(singz_uikit::Toast::new);
        let engine_setup=cx.new(|cx|engine_setup::EngineSetup::new(window,cx));
        let engine_setup_subscription=cx.subscribe(&engine_setup,|this,_,event,cx|{
            match event {
                engine_setup::Event::Close=>this.close_engine_setup(cx),
                engine_setup::Event::Recheck=>this.recheck_engine_setup(cx),
                engine_setup::Event::GitHub=>{
                    const URL:&str="https://github.com/adefossez/demucs";
                    #[cfg(feature="ui-tests")]
                    if std::env::var_os("SINGZ_GPUI_ENGINE_SETUP_TEST").is_some(){
                        this.engine_setup_external_urls.push(URL.into());cx.notify();return;
                    }
                    system_ui::open_url(cx, URL);
                },
            }
        });
        let stem_export_dialog=cx.new(|cx|stem_export_dialog::Dialog::new(window,cx));
        let stem_export_subscription=cx.subscribe(&stem_export_dialog,|this,_,event,cx|{
            match event {
                stem_export_dialog::Event::Close=>this.close_stem_export(cx),
                stem_export_dialog::Event::Run{mode,format,selected}=>this.start_stem_export(*mode,*format,selected.clone(),cx),
            }
        });
        let carry_popover=cx.new(|cx|carry_line_popover::Popover::new(window,cx));
        let carry_subscription=cx.subscribe(&carry_popover,|this,_,event,cx|{
            match event {
                carry_line_popover::Event::Change(desired)=>this.change_carry(desired.clone(),cx),
                carry_line_popover::Event::Save=>this.save_project(cx),
                carry_line_popover::Event::Close=>{this.carry_open=false;cx.notify();},
                carry_line_popover::Event::CloseKeyboard=>{this.carry_open=false;this.focus_player=true;cx.notify();},
            }
        });
        let library_import=cx.new(|cx|library_import::ImportDialog::new(window,cx));
        let library_import_subscription=cx.subscribe(&library_import,|this,_,event,cx|{
            match event {
                library_import::Event::Copy=>this.start_library_import(project_import::Mode::Copy,cx),
                library_import::Event::Move=>this.start_library_import(project_import::Mode::Move,cx),
                library_import::Event::Close=>{if this.import_pending.is_none(){this.library_import_open=false;cx.notify();}},
            }
        });
        let project_picker = cx.new(|cx|project_picker::Picker::new(window,cx));
        let project_picker_subscription=cx.subscribe_in(&project_picker,window,|this,_,event,w,cx|{
            match event {
                project_picker::Event::Open(path)=>{this.close_project_picker(cx);this.open_project(path.clone(),cx);},
                project_picker::Event::Browse=>{this.close_project_picker(cx);this.browse(cx);},
                project_picker::Event::Close=>this.close_project_picker(cx),
                project_picker::Event::ChooseRoot=>this.prompt_project_root(cx),
                project_picker::Event::SetRoot(path)=>this.choose_project_root(path.clone(),cx),
                project_picker::Event::Drive(action)=>this.drive_action(*action,cx),
                project_picker::Event::DriveBrowse=>this.open_drive_projects(w,cx),
            }
            cx.notify();
        });
        let drive_projects=cx.new(|cx|drive_projects::Dialog::new(window,cx));
        let drive_projects_subscription=cx.subscribe_in(&drive_projects,window,|this,_,event,w,cx|this.drive_projects_event(event,w,cx));
        let lyrics_sidebar=cx.new(|cx|lyrics_sidebar::Sidebar::new(window,cx));
        let sidebar_subscription=cx.subscribe_in(&lyrics_sidebar,window,|this,_,event,w,cx|{
            use lyrics_sidebar::Event::*;
            match event{
                Search(query)=>this.open_sidebar_search(query.clone(),cx),
                Apply(id)=>this.start_sidebar_lyrics(lyrics_resolution::Intent::Candidate(*id),cx),
                Transcribe=>this.start_sidebar_lyrics(lyrics_resolution::Intent::Transcribe,cx),
                Align=>this.start_sidebar_lyrics(lyrics_resolution::Intent::Align,cx),
                Precise=>this.start_sidebar_lyrics(lyrics_resolution::Intent::Precise,cx),
                Edit=>this.open_lyrics_editor(w,cx),
                Download=>this.download_sidebar_lyrics(cx),
                Retry=>{if let Some(backend)=&this.backend{if let Err(e)=backend.retry_lrclib(){eprintln!("LRCLIB retry: {e}");}}this.start_sidebar_lyrics(this.lyrics_sidebar_intent,cx)},
                Cancel=>this.cancel_sidebar_lyrics(cx),
                Changed=>{},
            }cx.notify();
        });
        let lyrics_editor = cx.new(|cx|lyrics_editor::Editor::new(window,cx));
        let lyrics_editor_subscription = cx.subscribe(&lyrics_editor, |this,_,event,cx|{
            match event {
                lyrics_editor::Event::Save(lines,revision)=>{
                    if !this.lyrics_editor_open||this.loading||this.lyrics_editor_epoch!=this.native_epoch{
                        this.lyrics_editor.update(cx,|s,cx|s.saved(Some("The song changed. Reopen the editor before saving.".into()),cx));return;
                    }
                    if let (Some(backend),Some(project))=(&this.backend,&this.project) {
                        let serial=this.lyrics_flight.lyrics_editor_pending.reserve();
                        let result=serde_json::to_value(lines).map_err(|e|e.to_string()).and_then(|lines|backend.save_lyrics(this.native_epoch,serial,project,lines,this.lyrics_editor_credit.clone()).map_err(|e|e.to_string()));
                        match result {Ok(())=>{this.lyrics_flight.lyrics_editor_pending.activate(this.native_epoch,serial,());this.lyrics_editor_save_revision=*revision;},Err(e)=>this.lyrics_editor.update(cx,|s,cx|s.saved(Some(e),cx))}
                    } else {this.lyrics_editor.update(cx,|s,cx|s.saved(Some("Open a project before saving lyrics.".into()),cx));}
                }
                lyrics_editor::Event::Close=>this.close_lyrics_editor(cx),
                lyrics_editor::Event::Play=>{if !this.loading&&this.lyrics_editor_epoch==this.native_epoch{this.native_command(if this.playing{"pause"}else{"play-flat"}.into(),cx);}},
                lyrics_editor::Event::Seek{position,play}=>{
                    if this.loading||this.lyrics_editor_epoch!=this.native_epoch{return;}
                    this.playhead.seek(*position);this.seek_native(cx);if *play&&!this.playing{this.native_command("play-flat".into(),cx);}
                }
                lyrics_editor::Event::Align(precise,download)=>this.start_lyrics_alignment(*precise,*download,cx),
                lyrics_editor::Event::CancelAlign=>this.cancel_lyrics_alignment(cx),
            }
            cx.notify();
        });
        let metronome_ui = cx.new(|cx| metronome::MetPopover::new(window, cx));
        let beat_cache = Rc::new(RefCell::new(beat_grid::Cache::default()));
        let beat_handles = cx.new(|_| beat_grid::Handles::new(beat_cache.clone()));
        let beat_handle_subscription = cx.subscribe(&beat_handles, |this, _, event, cx| {
            let grid = match event {
                beat_grid::Event::Move { from, to } => this.beats.as_ref().map(|g| g.set_user_bar(*to, Some(*from))),
                beat_grid::Event::Clear { time } => this.beats.as_ref().map(|g| g.clear_user_bar(*time)),
                beat_grid::Event::Preview => {cx.notify();return;}
            };
            if let Some(grid) = grid {this.apply_beat_grid(grid, true, cx);}
        });
        let metronome_subscription = cx.subscribe(&metronome_ui, |this, _, event, cx| {
            match event {
                metronome::Event::Change(met, grid) => {
                    if grid != &this.beats && grid.as_ref().is_some_and(|g|g.source != "auto") {
                        this.beat_mutation += 1;
                        this.beat_job = None;
                        this.beat_result = None;
                        if let Some(backend) = &this.backend {backend.cancel_beat_detection();}
                    }
                    this.apply_metronome(met.clone(), grid.clone(), cx)
                }
                metronome::Event::Redetect => this.start_beat_detection(true, cx),
                metronome::Event::Preview(accent) => {
                    if this.backend.is_some() && this.project.is_some() {
                        this.native_command(format!("met-preview {}", u8::from(*accent)), cx);
                    }
                }
                metronome::Event::FocusPlayer => this.focus_player = true,
                metronome::Event::Close => {
                    this.metronome_open = false;
                    this.focus_player = true;
                }
            }
            cx.notify();
        });
        let pitch_strip = cx.new(|cx| pitch_strip::PitchStrip::new(64., cx));
        let transport = cx.new(|cx| transport::Transport::new(window, cx));
        let pitch_subscription =
            cx.subscribe(&pitch_strip, |this, _, event: &pitch_strip::PitchEvent, cx| {
                match event {
                    pitch_strip::PitchEvent::Viewport(input) => this.timeline_input(*input,cx),
                    pitch_strip::PitchEvent::ToggleMic if this.microphone.is_some() => {
                        this.mic_requested = !(this.mic_requested && this.mic_view.phase == microphone::Phase::Live);
                        this.mic_serial += 1;cx.notify();
                    }
                    _ => {},
                }
            });
        let header = cx.new(|cx| header::Header::new(window, cx));
        let downloads = cx.new(|cx| downloads_view::DownloadsView::new(audio_devices::directory(), window, cx));
        if downloads_view::available() {
            let downloads_after_frame = downloads.downgrade();
            window.on_next_frame(move |_, cx| {
                let _ = downloads_after_frame.update(cx, |downloads, cx| downloads.schedule_probe(cx));
            });
        }
        let library = cx.new(|cx| library::LibraryScreen::new(window, cx));
        let project_delete = cx.new(|cx| project_delete_dialog::DeleteDialog::new(window,cx));
        let delete_subscription = cx.subscribe(&project_delete,|this,_,event,cx|match event {
            project_delete_dialog::Event::Keep => this.close_project_delete(cx),
            project_delete_dialog::Event::Confirm => this.confirm_project_delete(cx),
        });
        header.update(cx, |h, _| h.guides = guide_anchors.clone());
        transport.update(cx, |t, _| t.guides = guide_anchors.clone());
        library.update(cx, |l, _| l.guides = guide_anchors.clone());
        let training = cx.new(|cx| training::TrainingScreen::new(window, cx));
        let training_subscription = cx.subscribe(&training, |this, _, event, cx| match event {
            training::TrainingEvent::BackToSong => {
                let valid = this
                    .training
                    .read(cx)
                    .preparation_matches(this.project.as_ref().map(|_| this.native_epoch));
                this.stop_training(cx);
                this.training.update(cx, |s, cx| s.end_run(cx));
                if valid && this.project.is_some() {
                    this.screen = Screen::Player;
                    this.playing = false;
                    this.focus_player = true;
                }
            }
            training::TrainingEvent::RetrySave => {
                if let Some(store) = &this.training_store {
                    store.retry();
                }
            }
            training::TrainingEvent::Start => this.start_practice(None, cx),
            training::TrainingEvent::RecordSample => this.start_training_recording(cx),
            training::TrainingEvent::FinishRecording => this.finish_training_recording(cx),
            training::TrainingEvent::SaveRecording => this.save_training_recording(cx),
            training::TrainingEvent::Restart => {
                let config = this.practice.as_ref().map(|r| r.session.config().clone());
                this.start_practice(config, cx);
            }
            training::TrainingEvent::Continue => {
                this.continue_practice(cx);
            }
            training::TrainingEvent::Replay => {
                this.cancel_training_cue(cx);
                if let Some(run) = &mut this.practice {
                    run.replay();
                }
                this.practice_reached = None;
            }
            training::TrainingEvent::Skip => {
                this.cancel_training_cue(cx);
                if let Some(run) = &mut this.practice {
                    if let Err(e) = run.skip() {
                        run.fail(e.to_string());
                    }
                }
            }
            training::TrainingEvent::Answer(answer) => {
                if let Some(run) = &mut this.practice {
                    if let Err(e) = run.answer(answer.clone()) {
                        run.fail(e.to_string());
                    }
                }
            }
            training::TrainingEvent::End => {
                this.stop_training(cx);
                this.training.update(cx, |s, cx| s.end_run(cx));
            }
            training::TrainingEvent::Test { sound, volume } => {
                this.test_training(*sound, *volume, cx)
            }
            training::TrainingEvent::Stop => this.stop_training(cx),
            training::TrainingEvent::Volume(gain) => {
                if let (Some(backend), Some(generation)) = (&this.backend, this.training_test) {
                    if let Err(error) =
                        backend.control(this.native_epoch, format!("cue-gain {generation} {gain}"))
                    {
                        this.notice = Some(Notice::error(error.to_string()));
                    }
                }
            }
        });
        let settings = cx.new(|cx| settings::SettingsScreen::new(window, cx));
        let models = cx.new(|cx| models::ModelsScreen::new(cx));
        let models_subscription = cx.subscribe(&models, |this, _, event, cx| {
            match event {
                models::Event::Close => this.close_models(cx),
                models::Event::Download(ids) => {
                    this.models.update(cx, |m, _| m.requested(ids.clone()));
                    let result = this
                        .model_service
                        .as_ref()
                        .ok_or_else(|| {
                            anyhow::anyhow!("Model downloads are unavailable in the review fixture")
                        })
                        .and_then(|s| s.download(ids.clone()));
                    if let Err(error) = result {
                        this.models
                            .update(cx, |m, cx| m.failure(i18n::error_copy(&error, "models")
                                .unwrap_or_else(|| error.to_string()), cx));
                    }
                }
                models::Event::Mode(cpu) => {
                    if let Some(service) = &this.model_service {
                        if let Err(error) = service.mode(*cpu) {
                            this.models
                                .update(cx, |m, cx| m.failure(error.to_string(), cx));
                        }
                    }
                }
            }
            cx.notify();
        });
        let log_panel = cx.new(|_| log_panel::LogPanel::new());
        let log_subscription = cx.subscribe(&log_panel, |this, _, event, cx| {
            match event {
                log_panel::LogEvent::Close => this.close_diagnostics(cx),
                log_panel::LogEvent::Save(selected) => this.save_diagnostics(selected.clone(),cx),
                log_panel::LogEvent::Select(selected)=>this.select_diagnostics(selected.clone(),cx),
            }
            cx.notify();
        });
        let library_subscription = cx.subscribe_in(&library,window, |this, _, event, w, cx| match event {
            library::LibraryEvent::Downloads => this.open_downloads(false, w, cx),
            library::LibraryEvent::Drive(action)=>this.drive_action(*action,cx),
            library::LibraryEvent::DriveBrowse=>this.open_drive_projects(w,cx),
            library::LibraryEvent::OpenProject(path) => this.open_project(path.clone(), cx),
            library::LibraryEvent::OpenSong { title, artist } => {
                this.loaded_song = true;
                this.library.update(cx, |library,cx| library.set_open_song(Some(title.clone()),cx));
                this.song_title = title.clone();
                this.song_artist = artist.clone();
                this.playhead.seek(0.);
                this.view_start=0.;this.view_end=1.;this.timeline.reset();
                this.started = Instant::now();
                this.playing = false;
                this.screen = Screen::Player;
                this.last = Instant::now();
                cx.notify();
            }
            library::LibraryEvent::Browse if this.backend.is_some() => this.browse(cx),
            library::LibraryEvent::Browse => { this.notice = Some(Notice::information("Choose a catalog card to preview the player. File loading is not connected in this prototype.")); cx.notify(); }
            library::LibraryEvent::ManageStorage if this.backend.is_some() => this.open_project_picker(cx),
            library::LibraryEvent::ManageStorage => { this.notice = Some(Notice::information("Projects are shown from the review fixture. Storage changes are not connected in this prototype.")); cx.notify(); }
            library::LibraryEvent::DeleteProject(dir) => this.begin_project_delete(dir.clone(),cx),
            library::LibraryEvent::DeleteSong { title } => { this.notice = Some(Notice::information(format!("{title} is a review fixture. No project has been deleted."))); cx.notify(); }
        });
        let downloads_subscription = cx.subscribe_in(&downloads, window, |this, _, event, window, cx| {
            match event {
                downloads_view::Event::Close => {
                    this.downloads.update(cx, |downloads, cx| downloads.dismiss(window, cx));
                    cx.notify();
                }
                downloads_view::Event::BadgeChanged(badge) => this.header.update(cx, |header, cx| header.set_downloads(badge.clone(), cx)),
                downloads_view::Event::Finished(name) => {
                    let text = i18n::tv("app.titlebar.downloadFinished", &[("name", name.clone())]);
                    a11y::announce(text.clone());
                    this.success_toast.update(cx, |toast, cx| toast.show(text, cx));
                    cx.notify();
                }
                downloads_view::Event::PreparingOpen => this.downloads_handoff_epoch = Some(this.native_epoch),
                downloads_view::Event::Open(file) => {
                    this.downloads.update(cx, |downloads, cx| downloads.dismiss(window, cx));
                    let epoch = this.downloads_handoff_epoch.take();
                    if this.backend.is_none() {
                        this.notice = Some(Notice::error(i18n::t("downloads.error.engineMissing")));
                    } else if epoch == Some(this.native_epoch) {
                        this.open_source(file.path.clone(), cx);
                    } else {
                        this.notice = Some(Notice::error(i18n::t("downloads.error.openSuperseded")));
                    }
                    cx.notify();
                }
            }
        });
        let settings_subscription = cx.subscribe(&settings, |this, _, event, cx| {
            match event {
                settings::SettingsEvent::InputPrefs(prefs) => {
                    let prefs = prefs.clone();
                    this.mic_pref_seq += 1;
                    this.mic_prefs = prefs.clone();
                    this.mic_prefs_valid = true;
                    this.mic_pref_error = None;
                    this.voice_inputs_changed();
                    this.settings.update(cx, |settings, cx| {
                        settings.set_input_prefs(prefs.clone(), cx)
                    });
                    if let Some(backend) = &this.backend {
                        if let Err(error) = backend.input_prefs(this.mic_pref_seq, prefs) {
                            this.notice = Some(Notice::error(error.to_string()));
                        }
                    }
                }
                settings::SettingsEvent::EnableMicrophone => {
                    this.mic_permission_requested = true;
                    this.mic_serial += 1;
                }
                settings::SettingsEvent::Voice(tag, command) => {
                    let tag = *tag;
                    let result = match &this.backend {
                        Some(backend) => backend.voice(voice::Request::Native(command.clone())).map_err(|e| e.to_string()),
                        None => Err("Audio is not running".to_owned()),
                    };
                    this.settings.update(cx, |s, cx| s.voice_sent(tag, result, cx));
                }
                settings::SettingsEvent::VoiceChanged => cx.notify(),
                settings::SettingsEvent::Output(uid) => this.select_output(uid.clone(), cx),
                settings::SettingsEvent::RetryOutput => this.retry_output(cx),
                settings::SettingsEvent::Provider(provider) => this.select_audio_provider(*provider, cx),
                settings::SettingsEvent::Close => this.screen = this.previous_screen,
                settings::SettingsEvent::CheckUpdates => updater_host::check_now(),
                settings::SettingsEvent::UpdateBeta(beta) => updater_host::set_beta(*beta),
                settings::SettingsEvent::InstallUpdate => this.activate_update(cx),
                settings::SettingsEvent::QuickStart => {
                    this.screen = this.previous_screen;
                    this.open_quick_start(false, cx);
                }
            }
            this.sync_audio_provider(cx);
            this.last = Instant::now();
            cx.notify();
        });
        let header_subscription = cx.subscribe_in(&header, window, |this,_,event,window,cx| {
            if this.project_delete.read(cx).is_open() { return; }
            this.cancel_delete_inspection();
            if !matches!(event,header::HeaderEvent::Language){this.language_menu.update(cx,|s,cx|s.close(window,cx));}
            match event {
                header::HeaderEvent::StopVoiceMonitor=>this.settings.update(cx,|s,cx|s.voice_stop(cx)),
                header::HeaderEvent::TitleClosed => this.focus_after_title=true,
                header::HeaderEvent::Rename(name) => this.rename_title(name.clone(), cx),
                header::HeaderEvent::Songs => {
                    if this.screen==Screen::Training && (this.songs_catalog||!this.loaded_song) {
                        this.enter_desktop_catalog(cx);
                    } else {
                        if this.project.is_some() {this.native_command("pause".into(),cx);}
                        if this.backend.is_none() {this.playing=false;}
                        if this.screen==Screen::Training {this.screen=Screen::Player;}
                    }
                }
                header::HeaderEvent::Catalog => {
                    if this.loaded_song {
                        let opening=this.screen!=Screen::Library;
                        if opening {
                            this.enter_desktop_catalog(cx);
                        } else {
                            this.songs_catalog=false;
                            this.screen=Screen::Player;
                        }
                    }
                }
                header::HeaderEvent::Settings => this.toggle_desktop_settings(window,cx),
                header::HeaderEvent::Training => {
                    this.cancel_pending_voice_capture();
                    if this.screen != Screen::Training { this.songs_catalog = this.screen == Screen::Library; }
                    this.restart_cycle.observe_component(false);
                    this.transport.update(cx, |transport, cx| transport.set_output_mounted(false, this.master_volume, cx));
                    this.training.update(cx, |training, cx| training.on_open(cx));
                    if let Some(backend) = &this.backend { backend.inventory(); }
                    this.screen = Screen::Training;
                    if this.project.is_some() || this.playing { this.native_command("pause".into(), cx); }
                },
                header::HeaderEvent::Log => this.open_diagnostics(cx),
                header::HeaderEvent::Engine => {
                    if this.engine_status.as_ref().is_some_and(|s|!s.ok&&!s.needs_models){this.open_engine_setup(cx);}
                    else{this.open_models(models::Origin::Manual,cx);}
                },
                header::HeaderEvent::Language => this.open_language_menu(window,cx),
                header::HeaderEvent::Downloads => {
                    if !this.active_layers(cx).without(overlay_gate::Layer::Page).is_empty() { return; }
                    match this.screen {
                        Screen::Settings => this.toggle_desktop_settings(window, cx),
                        Screen::Log => this.close_diagnostics(cx),
                        // Opening Downloads leaves an in-progress install running,
                        // just as switching to Songs or Training does.
                        Screen::Models => this.screen = this.previous_screen,
                        _ => {}
                    }
                    let queue = this.downloads.read(cx).badge() != &downloads_view::Badge::Idle;
                    this.open_downloads(queue, window, cx);
                }
                header::HeaderEvent::Help => this.open_quick_start(false,cx),
                header::HeaderEvent::WhatsNew=>this.open_release_highlights(cx),
                header::HeaderEvent::Update=>this.activate_update(cx),
                header::HeaderEvent::Save if this.backend.is_some() => this.save_project(cx),
                header::HeaderEvent::Save => this.notice=Some(Notice::information("Mix changes remain local to this prototype.")),
                header::HeaderEvent::AddToLibrary if this.backend.is_some()=>this.open_library_import(cx),
                header::HeaderEvent::AddToLibrary => this.notice=Some(Notice::information("The review fixture stays in place. Library import is not connected in this prototype.")),
                header::HeaderEvent::Projects if this.backend.is_some() => this.open_project_picker(cx),
                header::HeaderEvent::Projects => this.notice=Some(Notice::information("Open a song from the catalog to preview it.")),
            }
            if this.screen!=Screen::Training{this.pause_practice(cx);}
            this.last=Instant::now(); cx.notify();
        });
        let transport_subscription = cx.subscribe_in(&transport, window, |this, _, event, window, cx| {
            use transport::TransportEvent::*;
            if matches!(*event, BpmClosed) {
                if this.export_controls_exposed(cx) {
                    this.transport.read(cx).footer_focus("transport-output").focus(window, cx);
                } else if overlay_gate::may_focus_player() {
                    this.focus_handle.focus(window, cx);
                    this.focus_player = false;
                } else {
                    this.focus_player = true;
                }
                cx.notify();
                return;
            }
            if matches!(*event,CarryLine){this.toggle_carry_popover(cx);return;}
            if matches!(*event, Metronome) {
                if this.loaded_song && this.audio_available()
                    && this.screen == Screen::Player
                    && !this.loading
                    && !this.rate_busy() && !this.live_song_blocked()
                {
                    this.carry_open=false;
                    this.metronome_open = !this.metronome_open;
                if this.metronome_open {
                        this.metronome_ui.update(cx, |s, cx| s.reset_taps(cx));
                        this.transport.update(cx, |t, cx| {
                            t.dismiss_popovers(cx);
                        });
                        this.restore_metronome_widget(cx);
                    }
                    cx.notify();
                }
                return;
            }

            if this.backend.is_some() {
                this.native_transport(*event, cx);
                return;
            }
            match *event {
                Play => this.toggle(cx),
                Restart => this.playhead.seek(0.),
                Loop => this.looping = !this.looping,
                Transpose(value) => this.transpose = value,
                Karaoke => {
                    this.karaoke = !this.karaoke;
                    this.muted[0] = this.karaoke;
                    this.lyric_horizontal.set(false);
                    this.lyric_scroll_geometry.set(Default::default());
                    this.lyric_active.set(usize::MAX);
                    this.lyric_scroll.set(0.);
                    this.lyric_scroll_target.set(0.);
                    this.lyric_centering.set(None);
                    this.lyric_hovered = None;
                    this.lyric_hover_motion.set(Default::default());
                    this.lyric_active_motion.set(Default::default());
                    this.lyric_pressed = None;
                    this.lyric_scroll_handle.set_offset(point(px(0.), px(0.)));
                }
                Tempo(value) => this.tempo = value,
                Volume(value) => {
                    this.master_volume = value;
                    this.transport.update(cx, |transport, cx| transport.set_native_mix(value, cx));
                }
                Metronome | BpmClosed | Record => unreachable!(),
                CarryLine => {
                    this.notice =
                        Some(Notice::information("Line continuation is not connected in this prototype."))
                }
                StemFiles => {
                    this.notice = Some(Notice::information("Stem files are supplied by the review fixture."))
                }
                CancelSplit => {}
                Split(_) => {
                    this.notice = Some(Notice::information(
                        "Model inference is available in the native app, outside demo mode."
                    ))
                }
            }
            cx.notify();
        });
        let focus_handle = cx.focus_handle();
        focus_handle.focus(window, cx);
        let quit_subscription = cx.on_app_quit(|this, cx| {
            this.retain_source_edits();
            this.shutdown_desktop(cx);
            if let Some((_, _, _, _, path)) = this.source_pending.take() { source_jobs::discard_working_copy(&path); }
            if this.source_working { if let Some(project) = &this.project { source_jobs::discard_working_copy(&project.dir); } }
            if let Some(output) = this.source_status.result.as_ref().filter(|output| output.working) { source_jobs::discard_working_copy(&output.path); }
            std::future::ready(())
        });
        let desktop_release_subscription = cx.on_release(|this, cx| {
            this.retain_source_edits();
            this.shutdown_desktop(cx);
            if let Some((_, _, _, _, path)) = this.source_pending.take() { source_jobs::discard_working_copy(&path); }
            if this.source_working { if let Some(project) = &this.project { source_jobs::discard_working_copy(&project.dir); } }
            if let Some(output) = this.source_status.result.as_ref().filter(|output| output.working) { source_jobs::discard_working_copy(&output.path); }
        });
        let wake_player=cx.weak_entity();
        let system_wake_subscription=cx.on_system_wake(move |cx| {
            let _=wake_player.update(cx, |player,cx| player.desktop_woke(cx));
        });
        let bounds_subscription = cx.observe_window_bounds(window, |this, window, cx| {
            if let Some(store) = &mut this.desktop_window_state {
                desktop_lifecycle::observe(store, window, cx);
            }
        });
        let visibility_subscription = cx.observe_window_visibility(window, |this, visibility, _, cx| {
            if !visibility.is_visible() {
                this.library.update(cx, |library, cx| library.pause_bar_clock(cx));
            }
            cx.notify();
        });
        let backend = (!integration::fixture_mode())
            .then(|| integration::Backend::new(cx.text_system().clone()));
        let stem_export_service=backend.as_ref().map(|_|stem_export::Service::new(
            gated_env!("SINGZ_GPUI_AUDIO_HELPER").map(std::path::PathBuf::from)
                .unwrap_or_else(||std::env::current_exe().unwrap_or_default().with_file_name(if cfg!(windows){"singz-gpui-audio.exe"}else{"singz-gpui-audio"}))));
        let microphone = backend.as_ref().map(|backend| {
            microphone::Service::new(backend.microphone_transport())
        });
        let training_store = backend.as_ref().map(|_| training_store::Service::new());
        if training_store.is_none() {
            training.update(cx, |screen, cx| screen.set_history(Arc::new(training_store::Snapshot {
                loaded: true,
                ..Default::default()
            }), cx));
        }
        let training_recording_store = backend.as_ref().map(|_| training_recording_store::Service::new(audio_devices::directory().join("training-recordings")));
        let model_service = backend.as_ref().map(|_| model_service::Service::new());
        let source_service = backend.as_ref().map(|_| source_jobs::Service::new());
        let project_library_service=backend.as_ref().map(|_|project_library::Service::new(project_library::Config::default()));
        let drive_service=backend.as_ref().map(|_|drive_service::Service::new(audio_devices::directory(),integration::library_root()));
        let drive_restore_service=backend.as_ref().map(|_|drive_restore_service::Service::new(audio_devices::directory()));
        if let Some(backend) = &backend {
            backend.catalog();
            backend.inventory();
        }
        if backend.is_some() {
            let kicks = poll_cadence::channel();
            cx.spawn(async move |this, cx| {
                let mut cadence = poll_cadence::Cadence::new(Instant::now());
                loop {
                    let sleep = cx.background_executor().timer(cadence.wait(Instant::now()));
                    // A render (any input that changed the screen) kicks the
                    // loop awake instead of waiting out the idle sleep.
                    let kicked = futures_lite::future::or(
                        async { sleep.await; false },
                        async { kicks.recv().await.is_ok() },
                    ).await;
                    if kicked { cadence.activity(Instant::now()); }
                    match this.update(cx, |this, cx| { this.poll_backend(cx); std::mem::take(&mut this.poll_hot) || this.playing || this.loading }) {
                        Ok(true) => cadence.activity(Instant::now()),
                        Ok(false) => {}
                        Err(_) => break,
                    }
                }
            })
            .detach();
            let mut args = desktop_lifecycle::startup_args();
            if let Some(path) = args.find(|arg| arg == "--project").and_then(|_| args.next()) {
                cx.spawn(async move |this, cx| {
                    let _ = this.update(cx, |this, cx| this.open_source(path.into(), cx));
                }).detach();
            } else {
                let interrupted = cx.background_spawn(async { source_jobs::interrupted_save() });
                cx.spawn(async move |this, cx| {
                    match interrupted.await {
                        Ok(source_jobs::InterruptedSave::Reopen(output)) => {
                            let path = output.path.clone();
                            if !this.update(cx, |this, cx| {
                                if this.native_epoch != 0 || this.source_writer_busy() || this.desktop_shutdown_done {
                                    return false;
                                }
                                this.startup_reopen_path = Some(path.clone());
                                this.open_source_output(output, None, cx);
                                diagnostics::info("projects", "Reopening the working copy from an interrupted Save");
                                true
                            }).unwrap_or(false) {
                                source_jobs::discard_working_copy(&path);
                            }
                        }
                        Ok(source_jobs::InterruptedSave::Exhausted(path)) => {
                            let _ = this.update(cx, |this, cx| {
                                this.show_interrupted_save_exhausted(&path, cx);
                            });
                        }
                        Ok(source_jobs::InterruptedSave::None) => {}
                        Err(error) => diagnostics::failure("projects", diagnostics::Level::Warn,
                            "Could not reopen the working copy from an interrupted Save", &error),
                    }
                }).detach();
            }
        }
        // Prepared glow for the words of the silent sample song. Only test builds can
        // show that song; real songs bake their own glow.
        #[cfg(feature = "ui-tests")]
        let (glow_textures, glow_bands) = if integration::fixture_mode() {
            (lyric_glow::load(), lyric_glow::load_bands())
        } else {
            Default::default()
        };
        #[cfg(not(feature = "ui-tests"))]
        let (glow_textures, glow_bands) = Default::default();
        Self {
            transport_flight: Default::default(),
            metronome_flight: Default::default(),
            save_edits: Default::default(),
            carry_flight: Default::default(),
            lyrics_flight: Default::default(),
            tracks_flight: Default::default(),
            delete_flight: Default::default(),
            diagnostics_flight: Default::default(),
            provider_flight: Default::default(),
            desktop_shutdown_done:false,desktop_exit:None,exit_after_save:None,desktop_window_state:None,
            locale_service:locale_service::Service::new(audio_devices::directory()),locale_revision:0,language_state:None,language_menu,
            drive_service,drive_snapshot:Default::default(),drive_root_waiting:None,
            drive_restore_service,drive_restore_snapshot:Default::default(),drive_projects,drive_projects_open:false,
            #[cfg(feature="ui-tests")]
            drive_test_urls:vec![],
            #[cfg(feature="ui-tests")]
            stem_export_picker_paths:Default::default(),
            #[cfg(feature="ui-tests")]
            stem_export_finished_ids:vec![],
            stem_export_dialog,stem_export_service,stem_export_open:false,stem_export_lanes:vec![],stem_export_session:0,stem_export_prompt:false,stem_export_close_pending:false,stem_export_job:None,stem_export_inputs:vec![],stem_export_working_root:None,
            native_carry_revision:0,carry:Default::default(),carry_open:false,carry_popover,carry_document:None,carry_mask:None,
            success_toast,rename_error:cx.new(|_| notice::ErrorToast::default()),library_import,library_import_open:false,library_import_root:None,library_import_epoch:0,import_pending:None,
            project_picker,project_picker_open:false,project_picker_session:0,project_picker_prompt_serial:0,project_picker_prompt:None,project_library_service,project_library_pending:None,project_library_moving:false,project_library_snapshot:None,catalog_root:integration::library_root(),
            project_delete,delete_target:None,
            microphone,
            mic_prefs: Default::default(),
            mic_prefs_valid: false,
            mic_pref_seq: 0,
            mic_pref_error: None,
            mic_view: Default::default(),
            mic_requested: false,
            mic_permission_requested: false,
            mic_serial: 0,
            mic_intent: None,






            native_graph: 0,
            native_lane_revision: 0,
            #[cfg(feature="ui-tests")]
            last_playback_status: None,
            #[cfg(feature="ui-tests")]
            loading_play_refusals: 0,
            #[cfg(feature="ui-tests")]
            source_resume_probe: None,
            #[cfg(feature="ui-tests")]
            source_rebind_gap: None,
            #[cfg(feature="ui-tests")]
            source_seek_receipt: None,
            #[cfg(feature="ui-tests")]
            source_publication_fault: None,
            #[cfg(feature="ui-tests")]
            notice_close_bounds: Default::default(),
            poll_hot: false,
            lyric_document: Arc::new(project_lyrics::fixture()),
            lyrics_sidebar,
            lyrics_sidebar_intent:lyrics_resolution::Intent::Auto,lyrics_sidebar_job:lyrics_resolution::Intent::Auto,lyrics_sidebar_next:None,lyrics_sidebar_editor_after:false,lyrics_sidebar_import_after:None,lyrics_sidebar_rename_after:None,lyrics_sidebar_needs:vec![],lyrics_sidebar_download:None,
            lyrics_sidebar_download_waiting:false,lyrics_sidebar_download_started:false,lyrics_sidebar_download_epoch:0,
            #[cfg(feature="ui-tests")]
            lyrics_sidebar_settled:vec![],
            lyrics_editor,
            lyrics_editor_open:false,

            lyrics_editor_generation:0,
            lyrics_editor_epoch:0,

            lyrics_editor_save_revision:0,
            lyrics_editor_credit:None,
            lyrics_edit_bounds:Default::default(),
            lyrics_precise_cap:false,


            lyrics_needs:vec![],
            lyrics_download_service:None,

            lyrics_download_started:false,
            lyrics_envelope_cache:None,
            native_glows: Rc::new(RefCell::new(project_lyrics::GlowCache::default())),
            edit_seq: 0,
            saved_seq: 0,
            saving: false,
            focus_player: false,
            native_rate: 1.,
            backend,
            voice: voice::Attachment::default(),
            voice_takes: voice_takes_ui::Takes::new(cx),
            audio_provider: None,


            native_epoch: 0,
            practice: None,
            practice_reached: None,
            training_serial: 0,
            training_test: None,
            training_last: None,
            training_stopped: 0,
            project: None,
            loading: false,
            open_stage: Default::default(),
            open_title: "".into(),
            open_fraction: 0.,
            opening_was_uncovered: false,
            source_open_title: None,
            duration: DURATION,
            screen: if gated_env!("SINGZ_GPUI_PROFILE").is_some() {
                Screen::Player
            } else {
                Screen::Library
            },
            #[cfg(feature = "ui-tests")]
            text_phase_check: false,
            loaded_song: gated_env!("SINGZ_GPUI_PROFILE").is_some(),
            notice: None,
            previous_screen: Screen::Library,
            songs_catalog: true,
            header,
            downloads,
            downloads_handoff_epoch: None,
            backdrop_clock: Default::default(),
            background: background::Background::new(),
            transport,
            pitch_strip,
            karaoke: integration::fixture_mode(),
            karaoke_preferred: false,
            karaoke_pref_seq: 0,
            karaoke_pref_saved_seq: 0,
            tempo: 1.,
            paint_beats: None,
            beat_cache,
            beat_handles,
            beat_job_serial: 0,
            beat_mutation: 0,
            beat_job: None,
            beat_progress: 0.02,
            beat_result: None,
            beat_auto_serials: Default::default(),
            beat_auto_save: false,
            metronome_ui,
            metronome_open: false,
            metronome: Default::default(),
            beats: None,





            met_prefs_ready: false,






            analysis_progress: None,
            analysis_job: None,









            #[cfg(feature = "ui-tests")]
            timing_analysis_override: None,
            master_volume: 1.,
            library,
            training,
            training_store,
            training_store_revision: 0,
            training_profile_sent: None,
            training_recorded: None,
            training_recorder: Default::default(),
            training_recording_store,
            training_recording_exports: HashMap::new(),
            #[cfg(feature="ui-tests")]
            training_recording_prompt_paths: Default::default(),
            settings,
            models,
            model_service,
            model_revision: 0,
            model_auto_checked: false,
            source_service,
            engine_status:None,engine_status_started:None,source_engine_revision:0,engine_setup,engine_setup_checker:None,engine_setup_check:None,engine_setup_session:0,
            #[cfg(feature="ui-tests")]
            engine_setup_external_urls:vec![],
            source_status: Default::default(),
            source_job: None,
            source_saving: false,
            source_split: None,
            source_split_combined: false,
            source_combined_next: None,
            source_cancelling: None,
            source_split_handoff: None,
            source_lyrics_fingerprint: None,
            rename_pending: None,
            focus_after_title: false,
            source_working: false,
            source_target: None,
            deferred_source_open: None,
            source_open_input: None,
            source_open_retry: None,
            source_pending: None,
            startup_reopen_path: None,
            log_panel,
            diagnostics,diagnostics_revision:0,diagnostics_open_started:None,diagnostics_session:0,
            #[cfg(feature="ui-tests")]
            diagnostics_prompt_paths:Default::default(),
            #[cfg(feature="ui-tests")]
            diagnostics_prompt_requests:vec![],
            _subscriptions: vec![
                language_subscription,
                engine_setup_subscription,
                track_name_subscription,
                quick_subscription,
                release_subscription,
                metronome_subscription,
                lyrics_editor_subscription,
                sidebar_subscription,
                project_picker_subscription,
                drive_projects_subscription,
                stem_export_subscription,
                carry_subscription,
                library_import_subscription,
                beat_handle_subscription,
                training_subscription,
                quit_subscription,
                desktop_release_subscription,
                system_wake_subscription,
                bounds_subscription,
                visibility_subscription,
                pitch_subscription,
                library_subscription,
                settings_subscription,
                log_subscription,
                models_subscription,
                header_subscription,
                downloads_subscription,
                delete_subscription,
                transport_subscription,
            ],
            song_title: "Room to breathe".into(),
            song_artist: "Demo session".into(),
            glow_textures: Rc::new(glow_textures),
            glow_bands: Rc::new(glow_bands),
            frame_stats: Rc::new(RefCell::new(FrameStats::default())),
            shape_cache: Rc::new(RefCell::new(lyrics_view::ShapeCache::default())),
            layout_cache: Rc::new(RefCell::new(None)),
            lyric_scroll: Rc::new(Cell::new(0.)),
            lyric_scroll_target: Rc::new(Cell::new(0.)),
            lyric_centering: Rc::new(Cell::new(None)),
            lyric_active: Rc::new(Cell::new(usize::MAX)),
            lyric_countdown_clock: Rc::new(RefCell::new(lyrics_countdown::PulseClock::default())),
            lyric_extent: Rc::new(Cell::new(1280.)),
            lyric_ai_note_top:Rc::new(Cell::new(-1.)),
            lyric_ai_note_height: Rc::new(Cell::new(0.)),
            lyric_pressed: None,
            lyric_hovered: None,
            lyric_hover_motion: Default::default(),
            lyric_active_motion: Default::default(),
            lyric_view_height: Rc::new(Cell::new(0.)),
            lyric_horizontal: Rc::new(Cell::new(false)),
            lyric_scroll_geometry: Rc::new(Cell::new(Default::default())),
            lyric_scroll_handle: ScrollHandle::new(),
            stem_scroll_handle: ScrollHandle::new(),
            lyric_scroll_active: Rc::new(Cell::new(false)),
            lyric_hits: Rc::new(RefCell::new(vec![])),
            playing: gated_env!("SINGZ_GPUI_PROFILE").is_some(),
            playhead: transport_timing::Playhead::new(64.),
            track_name_input,
            track_rename: None,


            tracks_audio_failed: false,
            audio_recovery: None,
            playback_failure: playback_failure::Panel::new(cx),
            audio_recovery_serial: 0,
            helper_recovery: None,
            helper_recovery_budget: Default::default(),
            source_publication: None,
            source_save_seq: 0,
            lane_entered: HashMap::new(),
            track_focus_removed: vec![],
            track_focus_after_name: false,
            track_action_focus: std::array::from_fn(|_|std::array::from_fn(|_|cx.focus_handle())),
            track_mix_focus: std::array::from_fn(|_|std::array::from_fn(|_|cx.focus_handle().tab_stop(true))),
            track_reset_focus: std::array::from_fn(|_|cx.focus_handle().tab_stop(true)),
            track_header_focus: std::array::from_fn(|_|cx.focus_handle().tab_stop(true)),
            track_gain_focus: std::array::from_fn(|_|cx.focus_handle().tab_stop(true)),
            #[cfg(feature="ui-tests")]
            track_bounds: Default::default(),
            #[cfg(feature="ui-tests")]
            ruler_frame: Default::default(),
            #[cfg(feature="ui-tests")]
            empty_picker_paths: Default::default(),
            muted: [false; tracks::LANE_SLOTS],
            solo: [false; tracks::LANE_SLOTS],
            gain: [80; tracks::LANE_SLOTS],
            fade: [1.; tracks::LANE_SLOTS],
            looping: false,
            region: region_host::State::default(),
            restart_cycle: restart_cycle::RestartCycle::default(),
            view_start: 0.,
            view_end: 1.,
            timeline: timeline_viewport::Navigation::default(),
            transpose: 0,
            header_drag: Rc::new(Cell::new(false)),
            focus_handle,
            export_zoom_scope: cx.focus_handle(),
            zoom_focus: std::array::from_fn(|_| cx.focus_handle().tab_stop(true)),
            notice_focus: cx.focus_handle(),
            previous_focus: None,
            modal_was_open: false,
            notice_was_open: false,
            overlay_restore: None,
            quick_start,
            whats_new,release_service,release_startup_ready,release_pending:None,update_snapshot:None,
            #[cfg(feature="ui-tests")]
            release_external_urls:vec![],
            #[cfg(feature="ui-tests")]
            release_unexpected_browse:0,
            capture_file: gated_env!("SINGZ_GPUI_CAPTURE_FILE").map(Into::into),
            started: Instant::now(),
            last: Instant::now(),
        }
    }
    fn release_surface_available(&self,cx:&App)->bool {
        if self.project_delete.read(cx).is_open() || self.delete_flight.delete_inspect.is_some() { return false; }
        !self.engine_setup.read(cx).is_open() && !matches!(self.screen,Screen::Settings|Screen::Log|Screen::Models)
            && self.notice.is_none() && !self.lyrics_editor_open && !self.project_picker_open && !self.drive_projects_open
            && !self.library_import_open && !self.stem_export_open && !self.loading
            && !(self.source_job.is_some() && self.source_split.is_none())
            && !self.quick_start.read(cx).is_open()
    }
    fn open_release_highlights(&mut self,cx:&mut Context<Self>){
        if !self.release_surface_available(cx){return;}
        if let Some(notes)=release_highlights::notes(release_highlights::announced_version(),None,i18n::current().as_str()) {
            self.release_startup_ready=true;self.release_pending=None;
            self.metronome_open=false;
            self.header.update(cx,|h,cx|h.cancel_title(cx));
            self.transport.update(cx,|t,cx|t.dismiss_popovers(cx));
            self.whats_new.update(cx,|s,cx|s.open(notes,cx));
        }
        cx.notify();
    }
    /// Mirror the updater service into the header chip and the Settings rows.
    fn poll_updater(&mut self,cx:&mut Context<Self>){
        updater_host::set_busy(self.playing);
        let Some(snapshot)=updater_host::snapshot() else {return;};
        if self.update_snapshot.as_ref()==Some(&snapshot){return;}
        let chip=match &snapshot.view {
            updater_host::View::Ready{..}=>Some(header::UpdateChip::Ready),
            updater_host::View::Available{version,..}=>Some(header::UpdateChip::Available(version.clone())),
            updater_host::View::Downloading{percent,..}=>Some(header::UpdateChip::Downloading(*percent)),
            _=>None,
        };
        self.header.update(cx,|header,cx|header.set_update(chip,cx));
        self.settings.update(cx,|settings,cx|settings.set_update(Some(snapshot.clone()),cx));
        self.update_snapshot=Some(snapshot);
        cx.notify();
    }
    /// Header chip or Settings button: install a staged update, or open the
    /// download page when this install cannot replace itself.
    fn activate_update(&mut self,cx:&mut Context<Self>){
        match self.update_snapshot.as_ref().map(|s|s.view.clone()) {
            Some(updater_host::View::Ready{..}) if self.save_in_flight() => {
                self.notice = Some(Notice::information(i18n::t("app.save.saving")));
                cx.notify();
            }
            Some(updater_host::View::Ready{..})=>match updater_host::begin_install() {
                Ok(())=>self.request_desktop_exit(desktop_actions::DesktopExit::Quit,cx),
                Err(_)=>{},
            },
            Some(updater_host::View::Available{url,..})=>system_ui::open_url(cx,&url),
            _=>{}
        }
    }
    fn poll_release_highlights(&mut self,cx:&mut Context<Self>){
        if !self.release_startup_ready {
            if let Some(service)=&self.release_service {
                let snapshot=service.snapshot();
                if snapshot.loaded {
                    self.release_startup_ready=true;
                    let mut automatic=!cfg!(debug_assertions);
                    #[cfg(feature="ui-tests")]
                    {automatic|=std::env::var_os("SINGZ_GPUI_RELEASE_AUTOMATIC").is_some();}
                    if automatic && snapshot.error.is_none(){
                        self.release_pending=release_highlights::notes(release_highlights::announced_version(),snapshot.state.seen.as_deref(),i18n::current().as_str());
                    }
                }
            }
        }
        if self.model_auto_checked && self.release_surface_available(cx) && !self.whats_new.read(cx).is_open() {
            if let Some(notes)=self.release_pending.take(){
                self.metronome_open=false;
                self.header.update(cx,|h,cx|h.cancel_title(cx));
                self.transport.update(cx,|t,cx|t.dismiss_popovers(cx));
                self.whats_new.update(cx,|s,cx|s.open(notes,cx));cx.notify();
            }
        }
    }
    fn open_quick_start(&mut self, welcome: bool, cx: &mut Context<Self>) {
        if self.whats_new.read(cx).is_open()||self.engine_setup.read(cx).is_open(){return;}
        self.metronome_open = false;
        self.header.update(cx, |h, cx| h.cancel_title(cx));
        self.transport.update(cx, |t, cx| {
            t.dismiss_popovers(cx);
        });
        let targets = match self.screen {
            Screen::Library => {
                let mut ids = vec!["browse", "saved", "training"];
                if self.library.read(cx).sync_guide_available() {
                    ids.push("sync");
                }
                ids.push("settings");
                ids
            }
            Screen::Player => {
                let mut ids = vec![];
                if self.transport.read(cx).primary_split_visible() {
                    ids.push("split");
                }
                ids.push("stems");
                if self.karaoke {
                    ids.push("lyrics");
                }
                if self.transport.read(cx).karaoke_control_visible() {
                    ids.push("karaoke");
                }
                ids.extend(["loop", "tempo"]);
                if self.can_guide_voice_record(cx) {
                    ids.push("record");
                }
                ids.extend(["training", "settings"]);
                ids
            }
            _ => vec!["training", "settings"],
        };
        self.quick_start
            .update(cx, |g, cx| g.open(welcome, &targets, cx));
        cx.notify();
    }
    fn start_source(&mut self, job: source_jobs::Job, cx: &mut Context<Self>) {
        // A newer Open supersedes a pending split load immediately. Restoring
        // its original epoch first prevents the old load from being adopted
        // while the new source's private decode is still running.
        if matches!(&job, source_jobs::Job::Open(_)) && self.source_split_loading() {
            self.cancel_source(cx);
        }
        let opening = match &job {
            source_jobs::Job::Open(path) => Some(self.opening_title(path, cx)),
            _ => None,
        };
        let combined = matches!(&job, source_jobs::Job::RefreshLyrics { .. }) && self.source_split_combined;
        let saving=matches!(&job,source_jobs::Job::Save{..});
        self.pause_practice(cx);
        let split = match &job {
            source_jobs::Job::Split { mode, .. } => Some(*mode),
            source_jobs::Job::RefreshLyrics { .. } => self.source_split,
            _ => None,
        };
        if !saving && split.is_none() && self.project.is_some() {
            self.native_command("pause".into(), cx);
        }
        if let Some(service) = &self.source_service {
            let input = match &job {
                source_jobs::Job::Open(path) => Some(path.clone()),
                _ => None,
            };
            match service.start(job) {
                Ok(id) => {
                    if input.as_ref().is_some_and(|path| source_jobs::opens_song(path)) {
                        self.leave_training_for_song();
                    }
                    self.source_open_input = input;
                    self.playback_failure.clear_failed_open();
                    self.source_lyrics_fingerprint = self.project.as_ref().map(|p|p.lyrics_fingerprint.clone());
                    self.source_job = Some(id);
                    self.source_open_title = opening;
                    self.source_saving=saving;
                    if saving {
                        self.source_save_seq = self.edit_seq;
                        self.beat_auto_save = false;
                    }
                    self.source_split = split;
                    self.source_split_combined = combined;
                    self.source_combined_next = None;
                    self.source_cancelling = None;
                    self.source_split_handoff = None;
                    self.notice = None;
                    self.source_status = Arc::new(source_jobs::Snapshot {
                        generation: id,
                        // The split footer translates this label itself.
                        label: if split.is_some() {
                            "Preparing…".into()
                        } else {
                            i18n::t(if saving { "app.save.saving" } else { "app.load.opening" })
                        },
                        busy: true,
                        ready: self.source_status.ready,
                        ..Default::default()
                    });
                }
                Err(error) => {
                    let error = error.to_string();
                    if saving {
                        self.fail_leaving_save(&error);
                        self.notice = Some(Notice::error(i18n::tv("app.project.saveFailed", &[("error", error)])));
                    } else {
                        self.notice = Some(Notice::error(error));
                    }
                }
            }
        }
        cx.notify();
    }
    fn open_source(&mut self, path: std::path::PathBuf, cx: &mut Context<Self>) {
        if self.defer_rate_navigation(path.clone(),true,cx){return;}
        if self.defer_carry_navigation(path.clone(),true,cx){return;}
        if self.project_delete.read(cx).is_open() || self.delete_flight.delete.is_some() { return; }
        if self.defer_metronome_navigation(path.clone(), true, cx) {
            return;
        }
        self.cancel_delete_inspection();
        self.reset_carry(cx);
        self.detach_stem_export(cx);
        self.library_import_open=false;self.import_pending=None;
        self.cancel_sidebar_lyrics(cx);self.lyrics_sidebar_editor_after=false;self.lyrics_sidebar_import_after=None;self.lyrics_sidebar_rename_after=None;
        self.lyrics_flight.lyrics_search_pending.cancel();if let Some(backend)=&self.backend{backend.cancel_lyrics_search();}
        self.cancel_lyrics_alignment(cx);self.lyrics_editor_open=false;
        self.reset_transport_timing(cx);
        self.start_source(source_jobs::Job::Open(path), cx);
    }

    fn open_downloads(&mut self, queue: bool, window: &Window, cx: &mut Context<Self>) {
        if !self.active_layers(cx).is_empty() { return; }
        self.downloads.update(cx, |downloads, cx| downloads.open(queue, window, cx));
        cx.notify();
    }
    fn source_split_loading(&self) -> bool {
        self.source_split_handoff.as_ref().is_some_and(|handoff| handoff.epoch == self.native_epoch)
    }
    fn cancel_source(&mut self, cx: &mut Context<Self>) {
        if self.source_combined_next.is_some_and(|(epoch, _)| epoch == self.native_epoch) {
            self.source_combined_next = None;
            self.source_job = None;
            self.source_split = None;
            self.source_split_combined = false;
            self.transport.update(cx, |t, cx| t.set_progress(None, cx));
            self.start_beat_detection(false, cx);
            cx.notify();
            return;
        }
        if self.source_split_loading() {
            let mut handoff = self.source_split_handoff.take().unwrap();
            let Some((output, resume)) = handoff.cancel(self.native_epoch) else {
                self.source_split_handoff = Some(handoff);
                return;
            };
            self.discard_deferred_source_open();
            // Reopening the retained original revokes the pending candidate's
            // native epoch. Its late Opened/Error cannot replace this rollback.
            self.source_split_handoff = Some(handoff);
            self.open_source_output(output, Some(resume), cx);
            cx.notify();
            return;
        }
        if let (Some(id), Some(_)) = (self.source_job, self.source_split) {
            if self.source_cancelling == Some(id) { return; }
            diagnostics::event("projects", "Project operation cancellation requested.", diagnostics::Level::Warn);
            if let Some(service) = &self.source_service { service.cancel(); }
            self.source_cancelling = Some(id);
            // Keep the pill and owner until the worker has actually retired
            // its child tree. The result remains disowned even if it won a race.
            cx.notify();
            return;
        }
        self.disown_source(cx);
    }
    fn disown_source(&mut self, cx: &mut Context<Self>) {
        if self.source_job.is_some(){diagnostics::event("projects","Project operation cancelled.",diagnostics::Level::Warn);}
        if self.metronome_flight.metronome_save_waiting && self.source_job.is_some() {
            self.metronome_flight.metronome_save_waiting = false;
            self.notice = Some(Notice::information("Queued Save was cancelled before it completed."));
        }
        if let Some(service) = &self.source_service {
            service.cancel();
        }
        self.source_job = None;
        self.source_open_title = None;
        self.cancel_source_publication(cx);
        self.source_saving=false;
        self.source_split = None;
        self.source_split_combined = false;
        self.source_combined_next = None;
        self.source_cancelling = None;
        self.source_split_handoff = None;
        self.transport.update(cx, |t, cx| t.set_progress(None, cx));
        self.discard_deferred_source_open();
        cx.notify();
    }
    fn source_blocks_player(&self) -> bool { self.rate_busy() || self.source_blocks_except_rate() }
    fn source_blocks_except_rate(&self) -> bool {
        self.live_song_blocked() || self.source_saving || self.source_publication.is_some()
    }
    fn live_song_blocked(&self) -> bool {
        self.tracks_flight.tracks_pending.is_some() || self.carry_flight.carry.is_some()
            || self.audio_recovery.is_some() || self.tracks_audio_failed
            || self.import_pending.is_some() || self.rename_pending.is_some()
            || (self.source_job.is_some() && self.source_split.is_none() && !self.source_saving)
    }
    fn current_mix(&self, project: &integration::Project) -> project_store::Mix {
        project_store::Mix {
            carry: self.carry.clone(),
            metronome: self.metronome.clone(),
            beat: self.beats.clone(),
            original: project.original,
            lanes: project.lanes.iter().map(|(i, _)| *i).collect(),
            custom: project.lane_specs.iter().filter(|lane|lane.custom).cloned().collect(),
            gain: self.gain.map(|v| v as f32 / 100.),
            muted: self.muted,
            solo: self.solo,
            master: self.master_volume,
            transpose: self.transpose,
            tempo: self.tempo,
            looping: self.looping,
            selection: project.selection,
            view: (
                self.view_start * self.duration,
                self.view_end * self.duration,
            ),
        }
    }
    fn split_source(&mut self, mode: source_jobs::Mode, cx: &mut Context<Self>) {
        self.start_split_stage(mode, false, cx);
    }
    fn start_split_stage(&mut self, mode: source_jobs::Mode, continuation: bool, cx: &mut Context<Self>) {
        if self.stem_export_inputs_busy() { return; }
        if self.has_save_edits() {
            self.notice = Some(Notice::information(i18n::t("app.tracks.pending")));
            cx.notify();
            return;
        }
        if (self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy())||!self.audio_available(){return;}
        if self.lyrics_sidebar_editor_after||self.lyrics_sidebar_rename_after.is_some()||self.lyrics_sidebar_import_after.is_some(){return;}
        if self.metronome_flight.metronome.is_some()
            || (!continuation && (self.metronome_flight.metronome_save_requested || self.metronome_flight.metronome_save_waiting))
            || self.transport_flight.counting_in
        {
            if continuation { return; }
            self.notice = Some(Notice::information(
                "Wait for count-in and the pending metronome changes or Save to finish."
            ));
            cx.notify();
            return;
        }

        if self.loading || self.source_job.is_some() || self.saving || self.source_publication.is_some() {
            return;
        }
        let Some(project) = &self.project else {
            return;
        };
        let raw = match project_store::update_mix(project.raw.clone(), &self.current_mix(project)) {
            Ok(raw) => raw,
            Err(e) => {
                self.notice = Some(Notice::error(e.to_string()));
                return;
            }
        };
        let target = if self.source_working {
            self.source_target.clone()
        } else {
            Some(source_jobs::Target {
                dir: project.dir.clone(),
                fingerprint: project.metadata_hash.clone(),
                lyrics_fingerprint: project.lyrics_fingerprint.clone(),
            })
        };
        let combined = mode == source_jobs::Mode::Combined || continuation;
        let execution_mode = if mode == source_jobs::Mode::Combined { source_jobs::Mode::Stems } else { mode };
        self.start_source(
            source_jobs::Job::Split {
                dir: project.dir.clone(),
                custom: project.lane_specs.iter().filter(|lane|lane.custom).cloned().collect(),
                raw,
                mode: execution_mode,
                require_vocals: mode != source_jobs::Mode::Stems,
                target,
            },
            cx,
        );
        if self.source_job.is_some() && self.source_split == Some(execution_mode) {
            self.source_split_combined = combined;
        }
    }
    fn source_writer_busy(&self) -> bool {
        self.source_job.is_some() || self.source_service.as_ref().is_some_and(|service| service.snapshot().busy)
    }
    fn retain_source_edits(&self) {
        // A new loose-song working copy starts at edit_seq 1; that initial
        // dirty dot alone does not make a disposable audio copy valuable.
        if self.source_working && self.edit_seq > 1 {
            if let Some(project) = &self.project { source_jobs::retain_edited_working_copy(&project.dir); }
        }
    }
    fn discard_deferred_source_open(&mut self) {
        if let Some((output, _, _)) = self.deferred_source_open.take() {
            if self.startup_reopen_path.as_ref() == Some(&output.path) {
                self.startup_reopen_path = None;
            }
            if output.working && self.project.as_ref().is_none_or(|project| project.dir != output.path) {
                source_jobs::discard_working_copy(&output.path);
            }
        }
    }
    fn poll_sources(&mut self, cx: &mut Context<Self>) {
        self.finish_source_publication(cx);
        if self.deferred_source_open.as_ref().is_some_and(|(_, _, epoch)| *epoch != self.native_epoch) {
            self.discard_deferred_source_open();
        }
        if !self.project_delete.read(cx).is_open() && self.delete_flight.delete.is_none()
            && !self.loading && self.audio_recovery.is_none() && !self.rate_busy() && self.notice.is_none()
        {
            if let Some((output, mut resume, _)) = self.deferred_source_open.take() {
                if let (Some(resume), Some(project)) = (&mut resume, &self.project) {
                    resume.mix = self.current_mix(project);
                    resume.position = self.playhead.position();
                    resume.dirty |= self.edit_seq != self.saved_seq;
                }
                self.open_source_output(output, resume, cx);
            }
        }
        self.retain_source_edits();
        if !self.source_writer_busy() {
            let mut keep = Vec::new();
            if let Some(project) = &self.project { keep.push(project.dir.clone()); }
            if let Some((_, _, _, _, path)) = &self.source_pending { keep.push(path.clone()); }
            if let Some(handoff) = &self.source_split_handoff { keep.push(handoff.rollback.0.path.clone()); }
            if let Some((output, _, _)) = &self.deferred_source_open { keep.push(output.path.clone()); }
            if let Some(path) = &self.stem_export_working_root { keep.push(path.clone()); }
            source_jobs::release_unowned_working_copies(&keep);
        }
        if !self.source_writer_busy() && !self.loading && self.project.is_none() {
            if let Some((_, _, _, _, path)) = self.source_pending.take() { source_jobs::discard_working_copy(&path); }
        }
        if let Some((epoch, retired_job)) = self.source_combined_next {
            if epoch != self.native_epoch {
                self.source_combined_next = None;
                if self.source_job == Some(retired_job) {
                    self.source_job = None;
                    self.source_split = None;
                    self.source_split_combined = false;
                }
            } else if self.source_job == Some(retired_job) {
                // The first stage is accepted. Keep its composite request while
                // native restore/control acknowledgements temporarily defer UVR.
                self.source_job = None;
                self.start_split_stage(source_jobs::Mode::Vocals, true, cx);
                if self.source_job.is_some() {
                    self.source_split_combined = true;
                    self.source_combined_next = None;
                } else if self.notice.is_some() {
                    self.source_combined_next = None;
                    self.source_split = None;
                    self.source_split_combined = false;
                } else {
                    self.source_job = Some(retired_job);
                }
            }
        }
        if self.source_job.is_some_and(|id| self.source_cancelling == Some(id)
            && self.source_service.as_ref().is_some_and(|service| service.retired(id)))
        {
            if let Some(output) = self.source_service.as_ref().and_then(|service| service.snapshot().result.clone()).filter(|output| output.working && self.project.as_ref().is_none_or(|project| project.dir != output.path)) { source_jobs::discard_working_copy(&output.path); }
            let accepted_stems = self.source_split_combined && self.source_split == Some(source_jobs::Mode::Vocals);
            self.source_job = None;
            self.source_split = None;
            self.source_split_combined = false;
            self.source_cancelling = None;
            self.source_saving = false;
            self.transport.update(cx, |t, cx| t.set_progress(None, cx));
            if accepted_stems { self.start_beat_detection(false, cx); }
            cx.notify();
            return;
        }
        let Some(service) = &self.source_service else {
            return;
        };
        let snapshot = service.snapshot();
        if self.source_job.is_none() && self.source_pending.is_none() {
            if let Some(output) = snapshot.result.as_ref().filter(|output| output.working
                && self.project.as_ref().is_none_or(|project| project.dir != output.path)
                && self.deferred_source_open.as_ref().is_none_or(|(candidate, _, _)| candidate.path != output.path))
            { source_jobs::discard_working_copy(&output.path); }
        }
        if self.source_job.is_some_and(|id| id != snapshot.generation) {
            return;
        }
        // Completion must not consume its revision until the current accepted
        // metronome state and active audible pre-roll are ready for handoff.
        if self.source_job.is_some()
            && !snapshot.busy
            && (self.rate_busy() || self.metronome_flight.metronome.is_some()
                || self.project_delete.read(cx).is_open() || self.delete_flight.delete.is_some()
                || self.library_import_open
                || self.import_pending.is_some()
                || self.lyrics_editor_open
                || self.lyrics_flight.lyrics_editor_pending.is_some()
                || self.lyrics_sidebar_editor_after
                || self.lyrics_flight.lyrics_sidebar.is_some()
                || self.lyrics_sidebar_download_waiting
                || self.transport_flight.counting_in
                || (self.metronome_flight.metronome_navigation.is_some() && self.notice.is_some()))
        {
            return;
        }
        if snapshot.revision == self.source_status.revision {
            return;
        }
        self.source_status = snapshot.clone();
        if snapshot.engine_revision!=self.source_engine_revision {
            self.source_engine_revision=snapshot.engine_revision;
            if snapshot.engine_probe_started.is_some_and(|started|self.engine_status_started.is_none_or(|floor|started>=floor)){
                self.engine_status_started=snapshot.engine_probe_started;
                self.engine_status=Some(snapshot.engine_status.clone());
                let status = &snapshot.engine_status;
                let description = status.command.clone().map(|command| (command, status.description_key));
                self.header.update(cx, |h, cx| h.set_engine_status(status.ok, description, cx));
            }
        }
        if self.source_job == Some(snapshot.generation) && !snapshot.busy {
            if self.source_cancelling == Some(snapshot.generation) {
                if let Some(output) = snapshot.result.as_ref().filter(|output| output.working && self.project.as_ref().is_none_or(|project| project.dir != output.path)) { source_jobs::discard_working_copy(&output.path); }
                let accepted_stems = self.source_split_combined && self.source_split == Some(source_jobs::Mode::Vocals);
                self.source_job = None;
                self.source_split = None;
                self.source_split_combined = false;
                self.source_cancelling = None;
                self.source_saving = false;
                self.transport.update(cx, |t, cx| t.set_progress(None, cx));
                if accepted_stems { self.start_beat_detection(false, cx); }
                cx.notify();
                return;
            }
            if let (Some(output),Some(project))=(&snapshot.result,&self.project) {
                if output.working && self.source_split.is_some() && Some(project.lyrics_fingerprint.clone())!=self.source_lyrics_fingerprint {
                    let job=source_jobs::Job::RefreshLyrics {source_dir:project.dir.clone(),expected:project.lyrics_fingerprint.clone(),output:output.clone()};
                    self.source_job=None;
                    self.start_source(job,cx);
                    return;
                }
            }
            let was_splitting=self.source_split.is_some();
            let was_saving = self.source_saving;
            let accepted_stems = self.source_split_combined && self.source_split == Some(source_jobs::Mode::Vocals);
            let resume = self.source_split.and_then(|mode| {
                self.project.as_ref().map(|project| SourceResume {
                    restart_cycle:self.restart_cycle.snapshot(self.region_target().selection,self.playing),
                    play_serial:self.transport_flight.native_play.serial(),
                    position: self.playhead.position(),
                    playing: self.playing,
                    mode: Some(mode),
                    title: None,
                    dirty: true,
                    mix: self.current_mix(project),
                })
            });
            self.source_job = None;
        self.source_saving=false;
            self.source_split = None;
            self.source_cancelling = None;
            if snapshot.result.is_none() {
                self.source_split_combined = false;
                self.source_open_title = None;
            }
            if let Some(output) = &snapshot.result {
                if was_splitting { a11y::announce(i18n::t("a11y.announce.splitDone")); }
                if output.publication_hash.is_some() {
                    if was_saving && self.source_working && let Some(project) = &self.project {
                        source_jobs::clear_interrupted_save(&project.dir);
                    }
                    self.adopt_source_publication(output, !self.tracks_audio_failed, cx);
                } else {
                    self.open_source_output(output.clone(), resume, cx);
                }
                if let Some(backend) = &self.backend {
                    backend.catalog();
                }
            } else if let Some(error) = &snapshot.error {
                if was_saving {
                    self.fail_leaving_save(error);
                }
                if self.metronome_flight.metronome_save_waiting {
                    self.metronome_flight.metronome_save_waiting = false;
                    self.notice = Some(Notice::error(format!("Queued Save failed: {error}")));
                } else if was_saving {
                    self.notice = Some(Notice::error(i18n::tv("app.project.saveFailed", &[("error", error.clone())])));
                } else if snapshot.needs_models_error || (was_splitting&&!snapshot.engine_status.ok&&snapshot.engine_status.needs_models) {
                    self.open_models(models::Origin::Manual, cx);
                    self.models.update(cx, |m, cx| m.failure(error.clone(), cx));
                } else if was_splitting&&!snapshot.engine_status.ok&&!snapshot.engine_status.needs_models {
                    self.open_engine_setup(cx);
                } else {
                    self.notice = Some(Notice::error(error.clone()));
                }
                if accepted_stems {
                    let notice = self.notice.clone();
                    self.start_beat_detection(false, cx);
                    if notice.is_some() { self.notice = notice; }
                }
            }
            if snapshot.engine_revision==0&&self.source_job.is_none(){
                // Both successful and failed Open can supersede the startup
                // probe. Resume discovery only once its source worker is idle.
                if let Some(service)=&self.source_service{let _=service.check();}
            }
        }
        cx.notify();
    }
    fn open_source_output(
        &mut self,
        output: source_jobs::Output,
        resume: Option<SourceResume>,
        cx: &mut Context<Self>,
    ) {
        let handoff = if let Some(mode) = resume.as_ref().and_then(|resume| resume.mode) {
            self.project.as_ref().map(|project| {
                let rollback = source_jobs::Output {
                    publication_hash: None,
                    path: project.dir.clone(),
                    working: self.source_working,
                    target: self.source_target.clone(),
                };
                let rollback_resume = SourceResume {
                    restart_cycle: self.restart_cycle.snapshot(self.region_target().selection, self.playing),
                    play_serial: self.transport_flight.native_play.serial(),
                    position: self.playhead.position(),
                    playing: self.playing,
                    mode: None,
                    title: None,
                    dirty: self.edit_seq > self.saved_seq,
                    mix: self.current_mix(project),
                };
                source_jobs::SplitHandoff::new(self.native_epoch, self.source_status.generation,
                    mode, self.source_split_combined, (rollback, rollback_resume))
            })
        } else {
            // A deferred rollback retains its cancellation owner.
            self.source_split_handoff.clone().filter(|handoff| handoff.cancelling && handoff.epoch == self.native_epoch)
        };
        if let Some(handoff) = handoff.clone() { self.source_split_handoff = Some(handoff); }
        let epoch = self.native_epoch;
        // This is the completion of an owned Save/split/rename, not a new
        // user navigation. Preserve any destination waiting behind that Save.
        let overlay=resume.as_ref().and_then(|resume|self.project.as_ref().map(|project|integration::OpenCustomOverlay{source_dir:project.dir.clone(),mix:resume.mix.clone(),preserve_generated:resume.mode.is_some()}));
        let rate_navigation=self.transport_flight.native_rate_navigation.take();
        let rate_save=std::mem::take(&mut self.transport_flight.native_rate_save_requested);
        let pending_path = output.path.clone();
        // A loose file opens from a private folder whose name means nothing to the singer.
        let title = self.source_open_title.take();
        let voice_target = output.target.as_ref().map(|target| integration::OpenVoice::Folder(target.dir.clone()));
        let keep_export = handoff.is_some() && self.stem_export_open;
        let attempt = self.open_project_request(output.path.clone(),None,overlay,voice_target,keep_export,cx);
        self.transport_flight.native_rate_navigation=rate_navigation;
        self.transport_flight.native_rate_save_requested=rate_save;
        if self.native_epoch != epoch {
            if let Some(title) = title { self.open_title = title; }
            self.source_open_retry = self.source_open_input.take().map(|input| (self.native_epoch, input));
            self.source_pending = Some((self.native_epoch, output.working, output.target, resume, pending_path));
            if let Some(mut handoff) = handoff {
                handoff.epoch = self.native_epoch;
                self.source_split_handoff = Some(handoff);
            }
        } else if attempt == source_jobs::OpenAttempt::Deferred {
            // No backend request was issued. Keep the output for a later poll.
            self.source_open_title = title;
            self.deferred_source_open = Some((output, resume, self.native_epoch));
        } else {
            if self.startup_reopen_path.as_ref() == Some(&pending_path) {
                self.startup_reopen_path = None;
            }
            source_jobs::discard_failed_source_open(&pending_path, attempt, self.source_pending.as_ref().map(|(_, _, _, _, path)| path.as_path()), self.project.as_ref().map(|project| project.dir.as_path()));
        }
    }
    fn show_interrupted_save_exhausted(&mut self, path: &std::path::Path, cx: &mut Context<Self>) {
        let short = diagnostics::short_path(path);
        let folder = if path.file_name().is_some_and(|name| name == short.as_str()) {
            i18n::shown_path(path)
        } else {
            short
        };
        let message = i18n::tv("app.save.recoveryExhausted", &[("folder", folder)]);
        if let Some(notice) = &mut self.notice {
            notice.append_line(&message);
        } else {
            self.notice = Some(Notice::error(message));
        }
        cx.notify();
    }

    fn resume_project_audio(&mut self, resume: SourceResume, cx: &mut Context<Self>) {
        self.playhead.seek(resume.position.clamp(0., self.duration));
        #[cfg(feature="ui-tests")]
        { self.source_seek_receipt=None; self.source_resume_probe=Some(ui_source::ResumeProbe {
            epoch:self.native_epoch, position:self.playhead.position(), at:Instant::now(),
            initial_loop_count:self.playhead.loop_count(), expected_seek_count:self.playhead.seek_count()+1,
        }); }
        self.master_volume = resume.mix.master;
        self.transpose = resume.mix.transpose;
        self.tempo = resume.mix.tempo;
        self.looping = resume.mix.looping;
        if self.duration>0.{self.view_start=(resume.mix.view.0/self.duration).clamp(0.,0.999);self.view_end=(resume.mix.view.1/self.duration).clamp(self.view_start+0.001,1.);}else{self.empty_timeline(cx);}
        if let Some(project) = &mut self.project {
            project.selection=project.has_audio().then_some(resume.mix.selection).flatten();
        }
        // Backing-only keeps all existing lanes; a stem re-split creates fresh
        // standard lanes and retains every user-added lane by stable ID.
        let lanes: Vec<_> = self
            .project
            .as_ref()
            .unwrap()
            .lanes
            .iter()
            .map(|(i, _)| *i)
            .collect();
        for i in lanes {
            let custom=self.project.as_ref().and_then(|p|p.lane_specs.iter().find(|lane|lane.slot==i&&lane.custom)).and_then(|lane|resume.mix.custom.iter().find(|old|old.id==lane.id));
            if let Some(lane)=custom{
                self.gain[i]=(resume.mix.gain[lane.slot]*100.).round() as u8;
                self.muted[i]=resume.mix.muted[lane.slot];self.solo[i]=resume.mix.solo[lane.slot];
            }else if resume.mix.lanes.contains(&i)
                && (resume.mode.is_none()||(!resume.mix.original&&resume.mode==Some(source_jobs::Mode::Vocals))) {
                self.gain[i]=(resume.mix.gain[i]*100.).round() as u8;
                self.muted[i]=resume.mix.muted[i];self.solo[i]=resume.mix.solo[i];
            }else{
                self.gain[i]=100;self.muted[i]=false;self.solo[i]=false;
            }
            self.sync_lane(i, cx);
        }
        if self.metronome != resume.mix.metronome || self.beats != resume.mix.beat {
            self.apply_metronome(resume.mix.metronome.clone(), resume.mix.beat.clone(), cx);
        }
        self.native_command(format!("master {}", self.master_volume), cx);
        self.native_command(format!("rate {} {}", self.tempo, self.transpose), cx);
        // Restore the non-looping stop boundary as well as repeating regions,
        // before the final seek is fenced ahead of Play.
        self.native_command(self.region_target().command(self.duration),cx);
        let mut seek_queued=false;
        if self.audio_available() {
            if let Some(backend)=&self.backend {
                match backend.restore_seek(self.native_epoch,self.playhead.position()) {
                    Ok(())=>{seek_queued=true;self.playhead.seek_queued(Instant::now());},
                    Err(error)=>self.notice=Some(Notice::error(error.to_string())),
                }
            }
        }
        if !seek_queued { self.playhead.seek_refused(); }
        // A newer explicit Pause (for example opening Catalog during Rename)
        // supersedes the playing intent captured before this native handoff.
        if resume.playing && seek_queued && resume.play_serial==self.transport_flight.native_play.serial() {
            self.native_command_with_origin("play-flat".into(), false, cx);
        }
        if resume.mode.is_none() {
            // Internal rename/import recovery pauses/reopens the native graph,
            // while React keeps the same engine, selection and playing state.
            self.restart_cycle.restore_same_song(resume.restart_cycle,self.region_target().selection,self.playing);
        } else {
            self.restart_cycle.reset();
        }
        self.transport.update(cx, |t, cx| {
            t.set_native_mix(self.master_volume, cx);
            t.set_tempo(self.tempo, cx);
        });
        if let Some(name) = resume.title {
            self.song_title = name.clone().into();
            if let Some(project) = &mut self.project {
                project.name = name.clone();
                project.raw["name"] = serde_json::json!(name);
            }
            self.library.update(cx, |l, cx| {
                l.set_open_song(Some(self.song_title.clone()), cx)
            });
        }
        if resume.mode.is_none() {
            self.saved_seq = 0;
            self.edit_seq = u64::from(resume.dirty);
        }
    }
    fn show_rename_error(&self, message: String, cx: &mut Context<Self>) {
        let parent = cx.weak_entity();
        self.rename_error.update(cx, |toast, cx| toast.show(message, parent, cx));
        cx.notify();
    }
    fn rename_title(&mut self, name: String, cx: &mut Context<Self>) {
        if self.has_save_edits() {
            self.show_rename_error(i18n::t("app.tracks.pending"), cx);
            return;
        }
        // Validate the name the user means, as Electron does (`raw.trim()` before `safeName`): a
        // typed title keeps its surrounding spaces until here, and a trailing one is not part of it.
        let name = match source_jobs::typed_title(&name) {
            Ok(trimmed) => trimmed,
            Err(error) => {
                self.show_rename_error(error.to_string(), cx);
                return;
            }
        };
        if name.is_empty()
            || name == self.song_title.as_str()
            || (self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy())
            || self.tracks_audio_failed
            || self.loading
            || self.saving
            || self.source_job.is_some()
            || self.source_publication.is_some()
            || self.rename_pending.is_some()
            || self.metronome_flight.metronome.is_some()
            || self.metronome_flight.metronome_save_requested
            || self.metronome_flight.metronome_save_waiting
            || self.transport_flight.counting_in
        {
            return;
        }
        if self.lyrics_flight.lyrics_sidebar.is_some(){self.cancel_sidebar_lyrics(cx);self.lyrics_sidebar_rename_after=Some(name);cx.notify();return;}
        self.cancel_sidebar_lyrics(cx);self.lyrics_flight.lyrics_search_pending.cancel();
        if let Some(backend)=&self.backend{backend.cancel_lyrics_search();}
        let Some(project) = &mut self.project else {
            self.song_title = name.into();
            cx.notify();
            return;
        };
        if self.source_working && self.source_target.is_none() {
            project.name = name.clone();
            project.raw["name"] = serde_json::json!(name);
            self.song_title = name.into();
            self.sidebar_context(cx);
            self.edit_seq += 1;
            cx.notify();
            return;
        }
        let project = self.project.as_ref().unwrap();
        let Some(backend) = &self.backend else {
            return;
        };
        let target = self.source_target.clone();
        let (dir, expected) = target
            .as_ref()
            .map(|t| (t.dir.clone(), t.fingerprint.clone()))
            .unwrap_or((project.dir.clone(), project.metadata_hash.clone()));
        let active_dir = project.dir.clone();
        let resume = SourceResume {
            restart_cycle:self.restart_cycle.snapshot(self.region_target().selection,self.playing),
            play_serial:self.transport_flight.native_play.serial(),
            position: self.playhead.position(),
            playing: self.playing,
            mode: None,
            title: None,
            dirty: self.edit_seq != self.saved_seq,
            mix: self.current_mix(project),
        };
        match backend.rename(dir, expected, name, project.voice_song_id.clone()) {
            Ok(epoch) => {
                self.native_epoch = epoch;
                self.rename_pending = Some(RenamePending {
                    epoch,
                    resume,
                    working: self.source_working,
                    active_dir,
                    target,
                })
            }
            Err(error) => self.show_rename_error(error.to_string(), cx),
        }
        cx.notify();
    }
    fn open_library_import(&mut self,cx:&mut Context<Self>){
        if (self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy())||self.tracks_audio_failed{return;}
        if self.backend.is_none()||self.project_picker_open||self.lyrics_editor_open||self.library_import_open||self.stem_export_open
            ||self.notice.is_some()||self.source_working||self.loading||self.import_pending.is_some()||self.source_publication.is_some()
            ||self.project_library_pending.is_some()||matches!(self.screen,Screen::Settings|Screen::Log|Screen::Models|Screen::Training)
            ||self.quick_start.read(cx).is_open()||self.whats_new.read(cx).is_open(){return;}
        let Some(project)=&self.project else{return;};
        if project.dir.starts_with(&self.catalog_root){return;}
        self.library_import_epoch=self.native_epoch;
        self.library_import_root=Some(self.catalog_root.clone());
        self.library_import.update(cx,|s,cx|s.open(project.dir.clone(),self.catalog_root.clone(),cx));
        self.library_import_open=true;self.metronome_open=false;
        self.transport.update(cx,|s,cx|s.dismiss_popovers(cx));cx.notify();
    }
    fn start_library_import(&mut self,mode:project_import::Mode,cx:&mut Context<Self>){
        if !self.has_save_edits() && ((self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy())||self.tracks_audio_failed){return;}
        if !self.library_import_open||self.import_pending.is_some(){return;}
        let error=if self.native_epoch!=self.library_import_epoch||self.loading||self.source_working {
            Some("The project changed. Reopen Add to library before continuing.")
        }else if self.has_save_edits()||self.saving||self.source_job.is_some()||self.source_publication.is_some()||self.rename_pending.is_some()
            ||self.metronome_flight.metronome.is_some()||self.metronome_flight.metronome_save_requested||self.metronome_flight.metronome_save_waiting
            ||self.transport_flight.counting_in||self.project_library_pending.is_some(){
            Some("Wait for the current project operation to finish before adding it to your library.")
        }else{None};
        if let Some(error)=error {self.library_import_open=false;self.library_import.update(cx,|s,cx|s.set_busy(false,cx));self.notice=Some(Notice::error(error));cx.notify();return;}
        if self.lyrics_flight.lyrics_sidebar.is_some(){self.cancel_sidebar_lyrics(cx);self.lyrics_sidebar_import_after=Some(mode);self.library_import.update(cx,|s,cx|s.set_busy(true,cx));cx.notify();return;}
        self.cancel_sidebar_lyrics(cx);self.lyrics_flight.lyrics_search_pending.cancel();
        if let Some(backend)=&self.backend{backend.cancel_lyrics_search();}
        let (Some(backend),Some(project),Some(root))=(&self.backend,&self.project,self.library_import_root.clone())else{return;};
        let resume=SourceResume{restart_cycle:self.restart_cycle.snapshot(self.region_target().selection,self.playing),play_serial:self.transport_flight.native_play.serial(),position:self.playhead.position(),playing:self.playing,mode:None,title:None,dirty:self.edit_seq!=self.saved_seq,mix:self.current_mix(project)};
        match backend.import_library(project,root,mode){
            Ok(epoch)=>{
                if mode == project_import::Mode::Copy { self.relabel_voice_for_import_copy(epoch); }
                self.native_epoch=epoch;self.import_pending=Some(ImportPending{epoch,resume,mode});
                self.beat_job=None;self.beat_result=None;
                self.library_import.update(cx,|s,cx|s.set_busy(true,cx));
                if mode==project_import::Mode::Move{self.playing=false;self.playhead.stop_projection();}
            },
            Err(error)=>{self.library_import_open=false;self.library_import.update(cx,|s,cx|s.set_busy(false,cx));self.notice=Some(Notice::error(error.to_string()));},
        }
        cx.notify();
    }
    fn open_project_picker(&mut self,cx:&mut Context<Self>) {
        if self.backend.is_none()||self.lyrics_editor_open||self.library_import_open||self.stem_export_open||self.import_pending.is_some()||self.notice.is_some()||self.project_delete.read(cx).is_open()
            ||matches!(self.screen,Screen::Settings|Screen::Log|Screen::Models)
            ||self.quick_start.read(cx).is_open()||self.whats_new.read(cx).is_open(){return;}
        self.cancel_delete_inspection();
        self.project_picker_session+=1;
        self.project_picker_prompt=None;
        self.project_picker_open=true;
        self.metronome_open=false;
        self.transport.update(cx,|s,cx|s.dismiss_popovers(cx));
        if self.project_library_pending.is_some() {
            self.project_picker.update(cx,|s,cx|{s.open(self.project_library_snapshot.clone(),cx);s.set_moving(self.project_library_moving,cx);});
        }else{
            self.project_picker.update(cx,|s,cx|s.open(None,cx));
            if let Some(service)=&self.project_library_service {
                match service.refresh(){
                    Ok(generation)=>self.project_library_pending=Some(generation),
                    Err(error)=>self.project_picker.update(cx,|s,cx|s.failure(error.to_string(),cx)),
                }
            }
        }
        cx.notify();
    }
    fn close_project_picker(&mut self,cx:&mut Context<Self>){
        self.project_picker_open=false;
        self.project_picker_session+=1;self.project_picker_prompt=None;
        // A chosen folder keeps copying after dismissal, just like the source.
        // Files stay in the original library until the complete copy is accepted.
        cx.notify();
    }
    fn prompt_project_root(&mut self,cx:&mut Context<Self>){
        if self.project_library_moving||self.project_picker_prompt.is_some(){return;}
        #[cfg(feature="ui-tests")]
        if let Some(path)=std::env::var_os("SINGZ_GPUI_PICKER_CHOOSE_ROOT"){
            self.choose_project_root(Some(path.into()),cx);return;
        }
        self.project_picker_prompt_serial+=1;
        let token=(self.project_picker_session,self.project_picker_prompt_serial);
        self.project_picker_prompt=Some(token);
        self.project_picker.update(cx,|p,cx|p.set_moving(true,cx));
        let prompt=system_ui::prompt_for_paths(cx,PathPromptOptions{files:false,directories:true,multiple:false,prompt:Some(i18n::t("main.dialog.chooseProjectsRoot").into())});
        cx.spawn(async move|this,cx|{
            let result=prompt.await;
            let _=this.update(cx,|s,cx|{
                if !s.project_picker_open||s.project_picker_session!=token.0||s.project_picker_prompt!=Some(token){return;}
                s.project_picker_prompt=None;
                s.project_picker.update(cx,|p,cx|p.set_moving(false,cx));
                match result {
                    Ok(Ok(Some(paths)))=>if let Some(path)=paths.into_iter().next(){s.choose_project_root(Some(path),cx);},
                    Ok(Err(error))=>s.project_picker.update(cx,|p,cx|p.failure(error.to_string(),cx)),
                    _=>{}
                }
            });
        }).detach();
    }
    fn choose_project_root(&mut self,path:Option<std::path::PathBuf>,cx:&mut Context<Self>){
        if !self.project_picker_open||self.drive_projects_open||self.project_library_moving||self.project_picker_prompt.is_some(){return;}
        if self.has_save_edits()||self.saving||self.loading||self.source_job.is_some()||self.rename_pending.is_some()
            ||self.metronome_flight.metronome.is_some()||self.metronome_flight.metronome_save_requested||self.metronome_flight.metronome_save_waiting{
            self.project_picker.update(cx,|s,cx|s.failure("Wait for the current project operation to finish before changing the library folder.".into(),cx));return;
        }
        if let Some(service)=&self.drive_service {
            match service.suspend() {
                Ok(())=>{self.drive_root_waiting=Some(path);self.project_library_moving=true;self.project_picker.update(cx,|s,cx|s.set_moving(true,cx));},
                Err(error)=>self.project_picker.update(cx,|s,cx|s.failure(error.to_string(),cx)),
            }
            cx.notify();return;
        }
        if let Some(service)=&self.project_library_service{
            match service.set_root(path){
                Ok(generation)=>{self.project_library_pending=Some(generation);self.project_library_moving=true;self.project_picker.update(cx,|s,cx|s.set_moving(true,cx));},
                Err(error)=>self.project_picker.update(cx,|s,cx|s.failure(error.to_string(),cx)),
            }
        }
        cx.notify();
    }
    fn poll_project_library(&mut self,cx:&mut Context<Self>){
        let events=self.project_library_service.as_ref().map(|s|s.drain()).unwrap_or_default();
        for event in events {
            if self.project_library_pending!=Some(event.generation){continue;}
            self.project_library_pending=None;
            let moved=self.project_library_moving;
            self.project_library_moving=false;
            match event.result {
                Ok(change)=>{
                    let root_changed=self.catalog_root!=change.snapshot.root;
                    self.catalog_root=change.snapshot.root.clone();
                    // A picker refresh only updates rows. Restarting Drive for
                    // that same root invalidates account actions and creates a
                    // sync -> refresh -> sync loop. Resume its storage fence
                    // only after an actual move, or adopt a genuinely new root.
                    if moved||root_changed {if let Some(service)=&self.drive_service {if let Err(error)=service.set_root(self.catalog_root.clone()){self.notice=Some(Notice::error(error.to_string()));}}}
                    self.project_library_snapshot=Some(change.snapshot.clone());
                    self.project_picker.update(cx,|s,cx|{s.update(change.snapshot,cx);s.set_moving(false,cx);if moved{s.storage_result(change.copied,None,cx);}if self.project_picker_prompt.is_some(){s.set_moving(true,cx);}});
                    if let Some(backend)=&self.backend{backend.catalog();}
                }
                Err(error)=>{if moved {if let Some(service)=&self.drive_service{let _=service.set_root(self.catalog_root.clone());}}self.project_picker.update(cx,|s,cx|{s.set_moving(false,cx);s.failure(error,cx);});},
            }
            cx.notify();
        }
    }
    fn browse(&mut self, cx: &mut Context<Self>) {
        if self.project_delete.read(cx).is_open() || self.delete_flight.delete.is_some() { return; }
        self.cancel_delete_inspection();
        #[cfg(feature="ui-tests")]
        if std::env::var_os("SINGZ_GPUI_WHATS_NEW_TEST").is_some(){
            // Detect leaked shortcuts without presenting a system chooser.
            self.release_unexpected_browse+=1;cx.notify();return;
        }
        let prompt = system_ui::prompt_for_paths(cx, PathPromptOptions {
            files: true,
            directories: true,
            multiple: false,
            prompt: Some("Open audio, a SingZ project folder or project.json".into()),
        });
        cx.spawn(async move |this, cx| match prompt.await {
            Ok(Ok(Some(paths))) => {
                if let Some(path) = paths.into_iter().next() {
                    let _ = this.update(cx, |this, cx| this.open_source(path, cx));
                }
            }
            Ok(Err(error)) => {
                let _ = this.update(cx, |this, cx| {
                    this.notice = Some(Notice::error(error.to_string()));
                    cx.notify();
                });
            }
            _ => {}
        })
        .detach();
    }
    fn select_output(&mut self, uid: String, cx: &mut Context<Self>) {
        self.pause_practice(cx);
        if self.source_publication.is_some() {
            self.retry_source_publication(uid, cx);
            return;
        }
        if self.project.is_some() {
            self.begin_audio_recovery(uid, false, cx);
            return;
        }
        if let Some(backend) = &self.backend {
            if let Err(error) = backend.output(uid) {
                self.settings
                    .update(cx, |s, cx| s.route_failed(error.to_string(), cx));
            }
        }
    }
    /// Retry restores the saved choice rather than picking a device: once the
    /// helper is gone, a missing device falls back to the default, as it does
    /// when a project opens.
    fn retry_output(&mut self, cx: &mut Context<Self>) {
        let uid = self.settings.read(cx).output_uid();
        if self.tracks_audio_failed && self.project.is_some() && self.source_publication.is_none() {
            self.pause_practice(cx);
            self.begin_audio_recovery(uid, true, cx);
        } else {
            self.select_output(uid, cx);
        }
    }
    fn defer_metronome_navigation(
        &mut self,
        path: std::path::PathBuf,
        source: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.finishing_editor_tracks_on_exit() { return true; }
        if self.lyrics_editor_open && self.has_queued_track_edits() {
            let message = i18n::t("app.tracks.closeLyricsToOpen");
            if let Some(notice) = &mut self.notice {
                if !notice.contains(&message) {
                    notice.append_line(&message);
                }
            } else {
                self.notice = Some(Notice::information(message));
            }
        }
        if self.saving||self.source_saving {self.metronome_flight.metronome_save_waiting=true;}
        if self.metronome_flight.metronome.is_some()
            || self.metronome_flight.metronome_save_requested
            || self.metronome_flight.metronome_save_waiting
            || self.has_save_edits()
            || self.tracks_flight.tracks_pending.is_some()
            || (self.metronome_flight.metronome_navigation.is_some() && self.notice.is_some())
        {
            self.metronome_flight.metronome_navigation = Some((path, source));
            cx.notify();
            return true;
        }
        false
    }
    fn open_project(&mut self, path: std::path::PathBuf, cx: &mut Context<Self>) {
        if self.defer_rate_navigation(path.clone(),false,cx){return;}
        if self.defer_carry_navigation(path.clone(),false,cx){return;}
        if self.defer_metronome_navigation(path.clone(), false, cx) {
            return;
        }
        let previous_epoch=self.native_epoch;
        self.open_project_now(path, cx);
        if self.native_epoch!=previous_epoch {
            self.leave_training_for_song();
            self.transport.update(cx,|transport,cx|transport.reset_song_output(cx));
        }
    }
    fn open_project_now(&mut self, path: std::path::PathBuf, cx: &mut Context<Self>) {
        self.open_project_verified(path,None,cx);
    }
    fn open_project_verified(&mut self, path: std::path::PathBuf, confirmed:Option<project_delete::Target>,cx:&mut Context<Self>) {
        self.source_open_input = None;
        self.open_project_with_overlay(path,confirmed,None,None,cx);
    }
    /// Opening a song from the training pages shows the song, as in Electron.
    /// Going back to them while it loads keeps them on screen, and so does a
    /// Save, split or rename that reloads the open song by itself.
    fn leave_training_for_song(&mut self) {
        let songs = if self.loaded_song { Screen::Player } else { Screen::Library };
        match self.screen {
            Screen::Training => self.screen = songs,
            Screen::Settings | Screen::Log | Screen::Models if self.previous_screen == Screen::Training => {
                self.previous_screen = songs
            }
            _ => return,
        }
        self.songs_catalog = false;
    }
    fn opening_title(&self, path: &std::path::Path, cx: &App) -> SharedString {
        self.library.read(cx).project_name(path).unwrap_or_else(|| {
            let name = if path.file_name().is_some_and(|name| name == "project.json") {
                path.parent().and_then(std::path::Path::file_name)
            } else {
                path.file_stem()
            };
            name.map(|name| name.to_string_lossy().into_owned()).unwrap_or_default().into()
        })
    }

    fn opening_content(&self) -> Option<(&str, &'static str, f32)> {
        if self.source_job.is_some() && !self.source_saving {
            if let Some(title) = &self.source_open_title {
                return Some((title, "app.load.opening", 0.));
            }
        }
        (self.loading && self.audio_recovery.is_none() && !self.source_split_loading())
            .then(|| (self.open_title.as_ref(), self.open_stage.label(), self.open_fraction))
    }

    fn mark_open_stage(&mut self, stage: integration::OpenStage, cx: &mut Context<Self>) {
        self.open_stage = stage;
        self.open_fraction = stage.fraction(Duration::ZERO);
        if stage == integration::OpenStage::ReadingStems {
            let epoch = self.native_epoch;
            let started = Instant::now();
            cx.spawn(async move |player, cx| loop {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                let keep = player.update(cx, |player, cx| {
                    if player.native_epoch != epoch || !player.loading || player.open_stage != stage {
                        return false;
                    }
                    let fraction = stage.fraction(started.elapsed());
                    if (player.open_fraction * 100.).round() != (fraction * 100.).round() {
                        player.open_fraction = fraction;
                        cx.notify();
                    }
                    true
                }).unwrap_or(false);
                if !keep { break; }
            }).detach();
        }
        cx.notify();
    }

    fn open_project_with_overlay(&mut self,path:std::path::PathBuf,confirmed:Option<project_delete::Target>,overlay:Option<integration::OpenCustomOverlay>,voice_target:Option<integration::OpenVoice>,cx:&mut Context<Self>) -> source_jobs::OpenAttempt {
        self.open_project_request(path, confirmed, overlay, voice_target, false, cx)
    }

    fn open_project_request(&mut self,path:std::path::PathBuf,confirmed:Option<project_delete::Target>,overlay:Option<integration::OpenCustomOverlay>,voice_target:Option<integration::OpenVoice>,keep_export:bool,cx:&mut Context<Self>) -> source_jobs::OpenAttempt {
        if self.project_delete.read(cx).is_open() || self.delete_flight.delete.is_some() { return source_jobs::OpenAttempt::Deferred; }
        self.retain_source_edits();
        self.cancel_delete_inspection();
        let open_started = Instant::now();
        diagnostics::info("app", format!("opening saved project {}", diagnostics::short_path(&path)));
        self.reset_transport_timing(cx);
        self.reset_carry(cx);
        if !keep_export { self.detach_stem_export(cx); }
        self.library_import_open=false;self.import_pending=None;
        self.cancel_sidebar_lyrics(cx);self.lyrics_flight.lyrics_sidebar.cancel();self.lyrics_sidebar_next=None;self.lyrics_sidebar_editor_after=false;self.lyrics_sidebar_import_after=None;self.lyrics_sidebar_rename_after=None;self.lyrics_flight.lyrics_search_pending.cancel();self.lyrics_sidebar_intent=lyrics_resolution::Intent::Auto;
        if let Some(backend)=&self.backend{backend.cancel_lyrics_search();}
        self.cancel_lyrics_alignment(cx);
        self.header.update(cx, |h, cx| h.cancel_title(cx));
        self.disown_source(cx);
        self.rename_pending = None;
        // The exercise belongs to the old song; its already scheduled cue is
        // an independent service client and may finish across this Open.
        let continuing_cue=self.training_test.take();
        self.stop_training(cx);
        self.training_test=continuing_cue;
        self.training.update(cx, |s, cx| s.clear_song(cx));
        if let Some(backend) = &self.backend {
            let fallback=self.met_prefs_ready.then(|| self.metronome.clone());
            let request=backend.open_with_overlay(path.clone(),fallback,confirmed,overlay,voice_target);
            let attempt = match request {
                Ok(epoch) => {
                    if let Some((_, _, _, _, pending_path)) = self.source_pending.take() {
                        source_jobs::discard_pending_working_copy(&pending_path, Some(&path), self.project.as_ref().map(|project| project.dir.as_path()));
                    }
                    self.native_epoch = epoch;
                    if self.startup_reopen_path.as_ref() != Some(&path) {
                        self.startup_reopen_path = None;
                    }
                    self.diagnostics_open_started = Some((epoch, open_started));
                    diagnostics::open_step(epoch, "request queued", open_started);
                    self.playback_failure.clear_failed_open();
                    self.karaoke=false;
                    self.transport.update(cx,|transport,cx|transport.set_karaoke(false,cx));
                    self.settings.update(cx, |settings, cx| settings.set_playback_status(None, cx));
                    self.loading = true;
                    self.open_title = self.opening_title(&path, cx);
                    self.mark_open_stage(integration::OpenStage::Opening, cx);
                    self.playing = false;
                    self.playhead.stop_projection();
                    self.notice = None;
                    source_jobs::OpenAttempt::Issued
                }
                Err(error) => {
                    self.notice = Some(Notice::error(error.to_string()));
                    source_jobs::OpenAttempt::Failed
                }
            };
            cx.notify();
            attempt
        } else { source_jobs::OpenAttempt::Failed }
    }
    /// A modal or full-screen overlay covers the player; the output meter freezes.
    /// The quick start is on screen: open, and not hidden behind a page, a notice or a load.
    fn quick_start_mounted(&self, cx: &App) -> bool {
        self.quick_start.read(cx).is_open()
            && !matches!(self.screen, Screen::Settings | Screen::Models | Screen::Log)
            && self.notice.is_none()
            && !self.loading
    }
    /// Remember the control a notice or scrim is taking focus from (once: a second overlay keeps the first's).
    fn save_overlay_restore(&mut self, window: &Window, cx: &App) {
        if self.overlay_restore.is_none() {
            if let Some(held) = window.focused(cx) {
                if held != self.focus_handle && held != self.notice_focus {
                    self.overlay_restore = Some((self.native_epoch, held));
                }
            }
        }
    }
    /// Every layer `render` paints right now, with the same predicates the render uses (see `overlay_gate`).
    fn active_layers(&self, cx: &App) -> overlay_gate::Active {
        use overlay_gate::{Active, Layer};
        Active::default()
            .with(Layer::WhatsNew, self.whats_new.read(cx).is_open() && self.release_surface_available(cx))
            .with(Layer::EngineSetup, self.engine_setup.read(cx).is_open())
            .with(Layer::StemExport, self.stem_export_open)
            .with(Layer::LibraryImport, self.library_import_open)
            .with(Layer::ProjectPicker, self.project_picker_open)
            .with(Layer::DriveProjects, self.drive_projects_open)
            .with(Layer::ProjectDelete, self.project_delete.read(cx).is_open())
            .with(Layer::LyricsEditor, self.lyrics_editor_open)
            .with(Layer::Downloads, self.downloads.read(cx).is_open())
            .with(Layer::VoiceSettings, self.voice_settings_open())
            .with(Layer::Page, matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models))
            .with(Layer::QuickStart, self.quick_start_mounted(cx))
            .with(Layer::LanguageMenu, self.language_menu.read(cx).is_open())
            .with(Layer::Notice, self.notice.is_some())
    }
    /// Focus is mounted inside the topmost owner's own focus scope (the root for no owner, or a scrim): not unset, not
    /// the notice's handle, and not a live control of something behind the owner.
    fn focus_is_live(&self, topmost: Option<overlay_gate::Layer>, window: &Window, cx: &App) -> bool {
        use overlay_gate::{DefaultFocus, Layer};
        let Some(held) = window.focused(cx) else { return false; };
        if held == self.notice_focus { return false; }
        match topmost {
            None => self.focus_handle.contains(&held, window),
            Some(Layer::WhatsNew) => self.whats_new.read(cx).focus_inside(window, cx),
            Some(Layer::EngineSetup) => self.engine_setup.read(cx).focus_inside(window, cx),
            Some(Layer::StemExport) => self.stem_export_dialog.read(cx).focus_inside(window, cx)
                || self.export_zoom_scope.contains_focused(window, cx)
                || self.transport.read(cx).contains_keyboard_focus(window, cx),
            Some(Layer::LibraryImport) => self.library_import.read(cx).focus_inside(window, cx),
            Some(Layer::ProjectPicker) => self.project_picker.read(cx).focus_inside(window, cx),
            Some(Layer::DriveProjects) => self.drive_projects.read(cx).focus_inside(window, cx),
            Some(Layer::ProjectDelete) => self.project_delete.read(cx).focus_inside(window, cx),
            Some(Layer::LyricsEditor) => self.lyrics_editor.read(cx).focus_inside(window, cx),
            Some(Layer::Downloads) => self.downloads.read(cx).focus_inside(window, cx),
            Some(Layer::VoiceSettings) => self.voice_settings_focus_inside(window, cx),
            Some(Layer::QuickStart) => self.quick_start.read(cx).focus_inside(window, cx),
            Some(Layer::Page) => match self.screen {
                Screen::Settings => self.settings.read(cx).focus_inside(window, cx),
                Screen::Models => self.models.read(cx).focus_inside(window, cx),
                Screen::Log => self.log_panel.read(cx).focus_inside(window, cx),
                _ => self.focus_handle.contains(&held, window),
            },
            Some(Layer::LanguageMenu) => self.language_menu.read(cx).focus_scope_inside(window, cx),
            Some(Layer::Notice) => false,
        }
    }
    /// Ask the topmost owner, a layer that manages its own focus, to focus its default control (see
    /// `overlay_gate::DefaultFocus`). False when the layer has none (a page, a menu, a scrim, a notice).
    fn request_layer_default_focus(&mut self, layer: overlay_gate::Layer, cx: &mut Context<Self>) -> bool {
        use overlay_gate::{DefaultFocus, Layer};
        if overlay_gate::default_focus_disabled(layer) { return false; }
        match layer {
            Layer::WhatsNew => self.whats_new.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::EngineSetup => self.engine_setup.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::StemExport => self.stem_export_dialog.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::LibraryImport => self.library_import.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::ProjectPicker => self.project_picker.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::DriveProjects => self.drive_projects.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::ProjectDelete => self.project_delete.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::LyricsEditor => self.lyrics_editor.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::Downloads => self.downloads.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::QuickStart => self.quick_start.update(cx, |d, cx| d.request_default_focus(cx)),
            Layer::Page => match self.screen {
                Screen::Settings => self.settings.update(cx, |d, cx| d.request_default_focus(cx)),
                Screen::Models => self.models.update(cx, |d, cx| d.request_default_focus(cx)),
                Screen::Log => self.log_panel.update(cx, |d, cx| d.request_default_focus(cx)),
                _ => return false,
            },
            Layer::VoiceSettings => self.request_voice_settings_focus(cx),
            Layer::LanguageMenu | Layer::Notice => return false,
        }
        true
    }
    fn overlay_owns_input_without_menu(&self, cx: &App) -> bool {
        overlay_gate::topmost_of(self.active_layers(cx).without(overlay_gate::Layer::LanguageMenu)).is_some_and(|layer| layer > overlay_gate::Layer::Page)
    }
    fn output_covered(&self, cx: &App) -> bool {
        !self.active_layers(cx).without(overlay_gate::Layer::LanguageMenu).is_empty() || self.quick_start.read(cx).is_open()
    }
    fn export_controls_exposed(&self, cx: &App) -> bool {
        overlay_gate::exposes_transport(overlay_gate::topmost_of(self.active_layers(cx)))
    }
    fn tab_export_controls(&mut self, backward: bool, window: &mut Window, cx: &mut Context<Self>) {
        let dialog = self.stem_export_dialog.clone();
        let mut stops = dialog.read(cx).focus_controls();
        let export_count = stops.len();
        stops.extend(window.tab_stops_in(&self.export_zoom_scope));
        stops.extend(self.transport.read(cx).footer_tab_stops(window));
        let current = stops.iter().position(|stop| stop.is_focused(window));
        let index = overlay_gate::next_export_stop(current, stops.len(), backward);
        if index < export_count {
            dialog.update(cx, |dialog, cx| dialog.focus_at(index, window, cx));
        } else if let Some(stop) = stops.get(index) {
            stop.focus(window, cx);
        }
        window.prevent_default();
        cx.stop_propagation();
    }
    /// Output meter telemetry runs off the poll loop, not root render, so a
    /// paused player still lets the held level decay and clip counts land. It
    /// only notifies while the held level or clip flag actually changes, which
    /// ends once the level snaps to rest.
    fn pump_output_meter(&mut self, cx: &mut Context<Self>) {
        let covered = self.output_covered(cx);
        let (peak, clips) = self.transport_flight.timing_status.as_ref().map(|status|
            (if self.playing && status.playing { status.output_peak } else { 0. }, status.output_clipped_blocks)).unwrap_or((0., 0));
        self.transport.update(cx, |transport, cx| transport.set_native_peak(peak, clips, covered, cx));
    }
    /// Root-visible transport state a status event can change.
    fn telemetry_signature(&self, cx: &App) -> (bool, bool, bool, bool, u64, u32, u64, u64, bool, bool) {
        (
            self.playing,
            self.loading,
            self.loaded_song,
            self.transport_flight.counting_in,
            self.duration.to_bits(),
            self.native_rate.to_bits(),
            self.native_graph as u64,
            if self.stem_export_open { 0 } else { self.playhead.position().to_bits() },
            !self.stem_export_open && self.playhead.pending_seek().is_some(),
            self.settings.read(cx).output_uses_default_for_missing_device(),
        )
    }
    fn poll_backend(&mut self, cx: &mut Context<Self>) {
        self.sync_audio_provider(cx);
        if let Some(store)=&mut self.desktop_window_state{store.save_if_due(Instant::now());}
        let events = self.backend.as_ref().map(|b| b.drain()).unwrap_or_default();
        // Only an event that is not routine telemetry keeps the loop fast: a
        // paused helper still reports status, which must not defeat backing off.
        self.poll_hot |= events.iter().any(|event| !matches!(event, integration::Event::Status(..)));
        for event in events {
            // Telemetry arrives ~25 Hz even while paused; it only repaints the
            // root when something the root shows actually changed.
            let telemetry_before = matches!(event, integration::Event::Status(..) | integration::Event::Playback(..))
                .then(|| self.telemetry_signature(cx));
            match event {
                integration::Event::Voice(event) => self.voice.adopt(event),
                integration::Event::VoiceLane(epoch, status) => self.adopt_voice_lane(epoch, status, cx),
                integration::Event::Provider(snapshot)=>self.adopt_audio_provider(snapshot,cx),
                integration::Event::Training(epoch, generation, result)
                    if epoch == self.native_epoch =>
                {
                    if matches!(&result, Ok(None))
                        || matches!(&result,Ok(Some(s)) if s.cue.generation==generation && !s.cue.active && s.cue.start_host_ns==0)
                    {
                        self.training_stopped = self.training_stopped.max(generation);
                    }
                    if self.training_test != Some(generation) {
                        continue;
                    }
                    match result {
                        Ok(Some(status)) => {
                            self.settings.update(cx, |settings, cx| settings.set_effective_output(Some(&status.output_uid), cx));
                            self.header.update(cx, |h, cx| {
                                h.set_output_label(status.output_label.clone(), cx)
                            });
                            self.training_status(&status.cue, cx);
                        }
                        Ok(None) => {
                            self.training_test = None;
                            self.training
                                .update(cx, |s, cx| s.test_state(false, None, cx));
                        }
                        Err(error) => {
                            self.training_test = None;
                            let error = training_run::start_error(&error);
                            if let Some(run) = &mut self.practice {
                                run.fail(error.clone());
                            }
                            self.playing = false;
                            self.playhead.stop_projection();
                            self.training
                                .update(cx, |s, cx| s.test_state(false, Some(error), cx));
                        }
                    }
                }
                integration::Event::InputPrefsSaved(sequence, error) => {
                    if sequence == self.mic_pref_seq {
                        self.settings.update(cx, |settings, cx| {
                            if let Some(error) = error {
                                settings.input_pref_error(error, cx)
                            } else {
                                settings.clear_input_pref_error(cx)
                            }
                        });
                    }
                }
                integration::Event::InputPrefs(result) if self.mic_pref_seq == 0 => match result {
                    Ok(prefs) => {
                        self.mic_prefs = prefs.clone();
                        self.mic_prefs_valid = true;
                        self.mic_pref_error = None;
                        self.voice_inputs_changed();
                        self.settings
                            .update(cx, |settings, cx| settings.set_input_prefs(prefs, cx));
                    }
                    Err(error) => {
                        self.mic_prefs_valid = false;
                        self.mic_pref_error = Some(error.clone());
                        self.settings.update(cx, |settings, cx| {
                            settings.input_pref_error(error, cx)
                        });
                    }
                },
                integration::Event::Inventory(result) => {
                    // The helper answered its device query: one input to the
                    // updater's first-launch health gate.
                    if result.is_ok() { updater_host::audio_ready(); }
                    self.voice_inputs_changed();
                    self.settings.update(cx, |settings, cx| settings.set_inventory(result, cx))
                }
                integration::Event::KaraokePref(enabled) => {
                    if self.karaoke_pref_seq==0 {self.karaoke_preferred=enabled;}
                }
                integration::Event::KaraokePrefSaved(sequence,error) => {
                    if let Some(error)=error {
                        if sequence==self.karaoke_pref_seq {self.notice=Some(Notice::error(error));}
                    } else {self.karaoke_pref_saved_seq=self.karaoke_pref_saved_seq.max(sequence);}
                }
                integration::Event::AudioPrefs(uid, error) => self
                    .settings
                    .update(cx, |settings, cx| settings.set_route(uid, None, error, cx)),
                #[cfg(feature="ui-tests")]
                integration::Event::SourceSeekRestored(epoch,status) if epoch==self.native_epoch => { self.source_seek_receipt=Some(status); },
                integration::Event::Region(epoch,serial,result) => self.region_applied(epoch,serial,result,cx),
                integration::Event::TransportFailed(epoch,error) => self.transport_failed(epoch,error,cx),
                integration::Event::NativeTransportFailed(epoch,error,kind) => {
                    self.transport_failed_with_diagnostic(epoch,error,playback_failure::Diagnostic::Native(kind),cx);
                },
                integration::Event::HelperExited(epoch,error,position,os_error) if epoch==self.native_epoch => {
                    self.transport_failed_with_diagnostic(epoch,error,playback_failure::Diagnostic::HelperExit(os_error),cx);
                    if self.mic_intent.as_ref().is_some_and(|intent| {
                        intent.owner != training_capture::TRAINING_OWNER
                    }) {
                        // Replay a requested preview only after the replacement
                        // has restored playback. A failed exercise still pauses.
                        self.mic_intent = None;
                    }
                    // A dead process cannot advance the projected wall clock.
                    // Restore its last acknowledged native position exactly.
                    if let Some(position)=position {self.playhead.reset(position);}
                    if self.project.is_some() {self.helper_recovery=Some(epoch);}
                },
                integration::Event::OutputRecovered(epoch,serial,uid,result) => {
                    let pending=self.audio_recovery.is_some();let success=result.is_ok();
                    self.output_recovered(epoch,serial,uid,result,cx);
                    if pending && self.audio_recovery.is_none() && epoch==self.native_epoch {
                        self.helper_recovery_budget.finished(epoch,serial,success && !self.tracks_audio_failed);
                    }
                },
                integration::Event::PublicationRead(epoch,serial,result) => self.source_publication_read(epoch,serial,result,cx),
                integration::Event::OutputChanged(epoch, uid, status, error) => {
                    if error.is_none() {
                        self.training
                            .update(cx, |s, cx| s.test_state(false, None, cx));
                    }
                    let label = status.as_ref().map(|s| s.output_label.clone());
                    self.settings
                        .update(cx, |settings, cx| settings.set_route(uid, label, error, cx));
                    if epoch == self.native_epoch {
                        if let Some(status) = status {
                            self.settings.update(cx, |settings, cx| settings.set_effective_output(Some(&status.output_uid), cx));
                            self.playing = status.playing;

                            self.playhead.reset(status.position);
                            self.playhead.admit((&status).into(), Instant::now());
                            self.header.update(cx, |header, cx| {
                                header.set_output_label(status.output_label, cx)
                            });
                        }
                    }
                }
                integration::Event::MetronomePrefs(result) => {
                    self.met_prefs_ready = true;
                    match result {
                        Ok(met) => {
                            if self.project.is_none() {
                                self.metronome = met;
                                self.metronome_ui.update(cx, |s, cx| {
                                    s.adopt(self.metronome.clone(), self.beats.clone(), cx)
                                });
                            }
                        }
                        Err(e) => self.notice = Some(Notice::error(e)),
                    }
                }
                integration::Event::MetronomePrefsSaved(epoch, serial, error)
                    if epoch == self.native_epoch
                        && (serial == 0 || serial == self.metronome_flight.metronome_accepted) =>
                {
                    if let Some(e) = error {
                        self.notice = Some(Notice::error(e));
                    }
                }
                integration::Event::DeleteInspected(serial,result) => self.inspected_project_delete(serial,result,cx),
                integration::Event::Deleted(serial,epoch,loaded,result) => self.deleted_project(serial,epoch,loaded,result,cx),
                integration::Event::Catalog(serial,root,projects) if root==self.catalog_root&&self.backend.as_ref().is_some_and(|b|b.catalog_current(serial)) => self
                    .library
                    .update(cx, |library, cx| {library.set_root(i18n::shown_path(&root),cx);library.set_projects(projects,cx);}),
                integration::Event::LanesTransportFailed(epoch,serial,error)=>self.disconnected_custom_lanes(epoch,serial,error,cx),
                integration::Event::LanesCommittedFailed(epoch,serial,project,error)=>self.failed_custom_lanes(epoch,serial,project,error,cx),
                integration::Event::Carry(epoch,serial,result)=>self.carried(epoch,serial,result,cx),
                integration::Event::CarryCommittedFailed(epoch,serial,desired,error)=>self.failed_carry(epoch,serial,Some(desired),error,cx),
                integration::Event::CarryTransportFailed(epoch,serial,error)=>self.failed_carry(epoch,serial,None,error,cx),
                integration::Event::CarryPrefs(result)=>match result{
                    Ok(config)=>if self.project.is_none(){self.carry.config=config;},
                    Err(error)=>diagnostics::event("carry",error,diagnostics::Level::Warn),
                },
                integration::Event::CarryPrefsSaved(epoch,_,error)=>if epoch==self.native_epoch{if let Some(error)=error{self.notice=Some(Notice::error(error));cx.notify();}},
                integration::Event::LanesReplaced(epoch,serial,result)=>self.replaced_custom_lanes(epoch,serial,result,cx),
                integration::Event::OpenName(epoch, title) if epoch == self.native_epoch && self.loading => {
                    self.open_title = title.into();
                    cx.notify();
                }
                integration::Event::Opening(epoch, stage) if epoch == self.native_epoch && self.loading => {
                    self.mark_open_stage(stage, cx);
                }
                integration::Event::Opened(epoch, project, status, peaks)
                    if epoch == self.native_epoch =>
                {
                    self.startup_reopen_path = None;
                    self.helper_recovery_budget.reset(epoch);
                    self.source_open_retry = None;
                    let split_handoff = if self.source_split_handoff.as_ref().is_some_and(|handoff| handoff.epoch == epoch) {
                        self.source_split_handoff.take()
                    } else { None };
                    let adoption_started = Instant::now();
                    self.track_rename=None;self.tracks_flight.tracks_pending.cancel();self.tracks_audio_failed=false;
                    self.playback_failure.clear();
                    self.settings.update(cx, |settings, cx| settings.set_playback_status(Some(&status), cx));
                    self.native_graph=status.graph_generation;self.native_lane_revision=status.lane_revision;
                    #[cfg(feature="ui-tests")]
                    {self.last_playback_status=Some(status.clone());}
                    self.lyrics_editor_open=false;
                    self.lyrics_flight.lyrics_editor_pending.cancel();
                    self.loading = false;
                    self.mark_open_stage(integration::OpenStage::Complete, cx);
                    self.loaded_song = true;
                    self.header.update(cx, |header, cx| {
                        header.set_output_label(status.output_label.clone(), cx)
                    });
                    self.settings.update(cx, |settings, cx| {
                        settings.confirm_route(status.output_label.clone(), cx)
                    });
                    self.playhead.reset(0.);
                    self.playhead.admit((&status).into(), Instant::now());
                    self.duration = status.duration;
                    self.playing = false;
                    self.song_title = project.name.clone().into();
                    self.song_artist = "".into();
                    self.muted = project.muted;
                    self.solo = project.solo;
                    self.gain = project.gain.map(|v| (v * 100.).round() as u8);
                    self.retain_source_edits();
                    self.edit_seq = 0;
                    self.saved_seq = 0;
                    if self.source_working {
                        if let Some(previous) = self.project.as_ref().filter(|previous|
                            previous.dir != project.dir && self.stem_export_working_root.as_ref() != Some(&previous.dir))
                        {
                            source_jobs::discard_inactive_working_copy(&previous.dir, self.source_writer_busy());
                        }
                    }
                    if let Some((_, _, _, _, pending_path)) = self.source_pending.as_ref() {
                        source_jobs::discard_pending_working_copy(pending_path, Some(&project.dir), None);
                    }
                    self.source_working = false;
                    self.source_target = None;
                    let mut resume = None;
                    if let Some((pending, working, target, handoff, _)) = self
                        .source_pending
                        .take()
                        .filter(|(pending, _, _, _, _)| *pending == epoch)
                    {
                        let _ = pending;
                        self.source_working = working;
                        self.source_target = target;
                        resume = handoff;
                        if working {
                            self.edit_seq = 1;
                        }
                    }
                    if resume.is_none() {
                        self.header.update(cx, |header, cx| header.project_opened(!self.source_working, cx));
                    }
                    if self.source_working {
                        let split = resume.as_ref().is_some_and(|resume| resume.mode.is_some());
                        source_jobs::adopt_working_copy_with_value(&project.dir, split);
                        source_jobs::accept_interrupted_save(&project.dir);
                    }
                    self.saving = false;
                    // A replacement of this song is not navigation. In particular,
                    // leave library search or an open settings field focused.
                    self.focus_player = resume.is_none()
                        || (self.screen == Screen::Player && !self.quick_start.read(cx).is_open());
                    self.library.update(cx, |library, cx| {
                        library.set_open_song(Some(project.name.clone().into()), cx)
                    });
                    let grid_view = self.metronome.grid;
                    self.metronome = project.metronome.clone();
                    self.metronome.grid = grid_view;
                    if let Some(backend) = &self.backend {
                        if let Err(error) =
                            backend.adopt_metronome_preferences(epoch, self.metronome.clone())
                        {
                            // Audio already accepted this project. A preference
                            // queue/storage warning must not roll that audio back.
                            self.notice =
                                Some(Notice::error(format!("Could not retain metronome preferences: {error}")));
                        }
                    }
                    self.beats = project.beat.clone();
                    self.paint_beats = self.beats.as_ref().map(|g| Rc::new(g.clone()));
                    self.metronome_flight.metronome.cancel();
                    self.metronome_flight.metronome_accepted = 0;
                    self.metronome_flight.metronome_requested = None;
                    self.beat_job = None;
                    self.beat_result = None;
                    self.beat_auto_serials.clear();
                    self.beat_auto_save = false;
                    self.beat_mutation = 0;
                    self.transport_flight.count_in_anchor = None;
                    self.transport_flight.counting_in = false;
                    self.transport_flight.timing_status = Some(status.clone());
                    self.analysis_progress = project.pitch.warning.as_deref().filter(|warning|*warning=="Analyzing song…").map(|_|0.);
                    self.metronome_ui.update(cx, |s, cx| {
                        s.adopt(self.metronome.clone(), self.beats.clone(), cx)
                    });
                    self.metronome_open = false;
                    self.master_volume = project.master;
                    self.looping = project.looping;
                    self.transpose = project.transpose;
                    self.tempo = project.tempo;
                    self.header.update(cx, |header, cx| {
                        header.set_output_label(status.output_label.clone(), cx)
                    });
                    self.native_rate = status.rate;

                    let (s, e) = project.view.unwrap_or((0., status.duration));
                    if status.duration>0.{self.view_start=(s/status.duration).clamp(0.,0.999);self.view_end=(e/status.duration).clamp(self.view_start+0.001,1.);}else{self.view_start=0.;self.view_end=1.;}
                    self.karaoke = false;
                    self.lyric_document = project.lyrics.clone().unwrap_or_default();
                    self.lyric_ai_note_top.set(-1.);
                    self.lyric_hovered = None;
                    self.lyric_pressed = None;
                    self.lyric_hover_motion.set(Default::default());
                    self.lyric_active_motion.set(Default::default());
                    self.native_glows.borrow_mut().clear();
                    *self.layout_cache.borrow_mut() = None;
                    self.shape_cache.borrow_mut().clear();
                    pitch_strip::clear_labels();
                    lyrics_countdown::warm();
                    self.lyric_active.set(usize::MAX);
                    self.lyric_scroll.set(0.);
                    self.lyric_scroll_target.set(0.);
                    self.lyric_centering.set(None);
                    self.lyric_horizontal.set(false);
                    self.lyric_scroll_geometry.set(Default::default());
                    self.lyric_scroll_handle.set_offset(point(px(0.), px(0.)));
                    waveform::set_song_peaks(&project, &status, peaks, epoch, cx);
                    self.transport.update(cx, |transport, cx| {
                        transport.set_duration(status.duration, cx);
                        transport.set_audio_available(project.has_audio(),cx);
                        transport.set_native_mix(project.master, cx);
                        transport.set_karaoke(self.karaoke, cx);
                        transport.set_split_state(
                            !project.original,
                            project.raw["songFile"].is_string(),
                            !project.original
                                && project.lanes.iter().any(|(i, _)| *i == 0)
                                && project.raw["settings"]["leadVocalSeparated"] != true,
                            cx,
                        );
                    });
                    self.pitch_strip.update(cx, |pitch, cx| {
                        pitch.set_native(project.pitch.clone(), cx);
                        pitch.set_effects(status.rate, status.transpose, cx);
                    });
                    if !project.track_warnings.is_empty() {
                        self.success_toast.update(cx, |toast, cx| toast.show(project.track_warnings.join("\n"), cx));
                    }
                    self.project = Some(project);
                    self.refresh_stem_export_lanes(cx);
                    self.opened_carry(&status,cx);
                    self.sidebar_context(cx);
                    if !self.lyric_document.lines.is_empty(){self.sidebar_ready(None,cx);}
                    else if let Some(error)=self.project.as_ref().and_then(|p|p.lyrics_error.clone()){self.lyrics_sidebar.update(cx,|s,cx|s.failure(error,cx));}
                    else{self.lyrics_sidebar.update(cx,|s,cx|s.idle(cx));}
                    if resume.is_none() {
                        // Source loadPath clears selection before restoring it,
                        // even when the new song has identical saved bounds.
                        self.restart_cycle.reset();
                        match self.screen {
                            Screen::Settings | Screen::Log | Screen::Models if self.previous_screen == Screen::Training => {}
                            Screen::Settings | Screen::Log | Screen::Models => self.previous_screen = Screen::Player,
                            Screen::Training => {}
                            _ => self.screen = Screen::Player,
                        }
                        self.songs_catalog = false;
                    }
                    self.started = Instant::now();
                    self.lane_entered=self.project.as_ref().unwrap().lane_specs.iter().map(|lane|(lane.id.clone(),self.started)).collect();
                    let mute_karaoke_guide=resume.as_ref().is_none_or(|handoff|handoff.mode.is_some());
                    if let Some(resume) = resume {
                        let backing_ready = self.source_working && resume.mode == Some(source_jobs::Mode::Vocals);
                        self.resume_project_audio(resume, cx);
                        if backing_ready {
                            self.success_toast.update(cx, |toast, cx| toast.show(i18n::t("app.split.backingReady"), cx));
                        }
                    }
                    // Fresh loads/splits enter Karaoke. Same-song rename/import/
                    // deletion recovery keeps its restored mixer, including a
                    // guide the user deliberately unmuted while Karaoke was on.
                    self.restore_karaoke(mute_karaoke_guide,cx);
                    if let Some(handoff) = split_handoff.filter(|handoff| handoff.continue_after_acceptance(epoch))
                    {
                        // The six lanes are now accepted and remain useful even
                        // if the subsequent vocal separation fails or is cancelled.
                        self.source_job = Some(handoff.retired_job);
                        self.source_split = Some(source_jobs::Mode::Stems);
                        self.source_split_combined = true;
                        self.source_combined_next = Some((epoch, handoff.retired_job));
                    } else {
                        self.start_beat_detection(false, cx);
                    }
                    diagnostics::open_step(epoch, "player adopted song and envelopes", adoption_started);
                    if let Some((request, started)) = self.diagnostics_open_started.take().filter(|(request, _)| *request == epoch) {
                        diagnostics::open_step(request, "song ready (total)", started);
                    }
                }
                integration::Event::Status(epoch,status)=>{
                    let playing=status.playing;
                    self.playback_status(epoch,status,cx);
                    if epoch==self.native_epoch && playing && self.playing && !self.tracks_audio_failed {self.helper_recovery_budget.reset(epoch);}
                },
                integration::Event::Metronome(epoch, serial, met, beat, result)
                    if epoch == self.native_epoch =>
                {
                    let latest = self.metronome_flight.metronome.is_current(serial);
                    let auto_save = self.beat_auto_serials.remove(&serial);
                    match result {
                        Ok(_) if serial > self.metronome_flight.metronome_accepted => {
                            self.beat_auto_save |= auto_save && !self.source_working;
                            self.metronome_flight.metronome_accepted = serial;
                            if self.metronome != met || self.beats != beat {
                                self.edit_seq += 1;
                            }
                            self.metronome = met;
                            self.beats = beat;
                            self.paint_beats = self.beats.as_ref().map(|g| Rc::new(g.clone()));
                        }
                        Err(error) if latest => self.notice = Some(Notice::error(
                            metronome::update_error(&self.metronome, &met, error),
                        )),
                        _ => {}
                    }
                    // Older successes are still the engine's accepted state. Only
                    // the latest response settles or rolls back optimistic controls.
                    if latest {
                        self.metronome_flight.metronome.settle_serial(serial);
                        self.metronome_flight.metronome_requested = None;
                        self.metronome_ui.update(cx, |s, cx| {
                            s.adopt(self.metronome.clone(), self.beats.clone(), cx)
                        });
                    }
                }
                integration::Event::ImportedLibrary(epoch,outcome,status) if epoch==self.native_epoch=>{
                    if let Some(mut pending)=self.import_pending.take().filter(|p|p.epoch==epoch){
                        self.library_import_open=false;
                        self.library_import.update(cx,|s,cx|s.set_busy(false,cx));
                        if let Some(status)=&status{pending.resume.position=status.position;pending.resume.playing=status.playing;}
                        if !outcome.imported&&pending.mode==project_import::Mode::Copy&&status.is_some(){
                            let status=status.unwrap();self.playing=status.playing;
                            self.playhead.reset(status.position);
                            self.playhead.admit((&status).into(), Instant::now());
                            self.settings.update(cx, |settings, cx| settings.set_playback_status(Some(&status), cx));
                            self.native_graph=status.graph_generation;

                        }else{
                            // Source handleImport reanchors song.path; its keyed
                            // SongOutput remounts before adopting the new mix.
                            if self.project.as_ref().is_some_and(|project|project.dir!=outcome.dir) {
                                self.transport.update(cx,|transport,cx|transport.reset_song_output(cx));
                            }
                            self.open_source_output(source_jobs::Output{publication_hash:None,path:outcome.dir.clone(),working:false,target:None},Some(pending.resume),cx);
                        }
                        if let Some(warning)=outcome.warning {self.notice=Some(Notice::information(warning));}
                        else if outcome.imported {
                            let message = i18n::tv(
                                if outcome.moved { "app.project.moved" } else { "app.project.copied" },
                                &[("dir", i18n::shown_path(&outcome.dir))],
                            );
                            self.success_toast.update(cx,|s,cx|s.show(message,cx));
                        }
                        if let Some(backend)=&self.backend{backend.catalog();}
                        cx.notify();
                    }
                }
                integration::Event::Renamed(epoch, dir, warning, identity)
                    if epoch == self.native_epoch =>
                {
                    if let Some(mut pending) =
                        self.rename_pending.take().filter(|p| p.epoch == epoch)
                    {
                        if let Some((name, hash)) = identity {
                            pending.resume.title = Some(name);
                            if pending.working {
                                pending.target = Some(source_jobs::Target {
                                    dir: dir.clone(),
                                    fingerprint: hash,
                                    lyrics_fingerprint: pending.target.as_ref().and_then(|t|t.lyrics_fingerprint.clone()),
                                });
                            }
                        } else if pending.working {
                            if let Some(target) = &mut pending.target {
                                target.dir = dir.clone();
                            }
                        }
                        let renamed_dir = warning.is_none().then(|| i18n::shown_path(&dir));
                        let path = if pending.working {
                            pending.active_dir
                        } else {
                            dir
                        };
                        // A metadata-only working rename leaves song.path
                        // intact; a successful directory move reanchors it.
                        if self.project.as_ref().is_some_and(|project|project.dir!=path) {
                            self.transport.update(cx,|transport,cx|transport.reset_song_output(cx));
                        }
                        self.open_source_output(
                            source_jobs::Output {
                                publication_hash: None,
                                path,
                                working: pending.working,
                                target: pending.target,
                            },
                            Some(pending.resume),
                            cx,
                        );
                        if let Some(warning) = warning {
                            self.show_rename_error(warning, cx);
                        }
                        if let Some(dir) = renamed_dir {
                            let message = i18n::tv("app.project.renamed", &[("dir", dir)]);
                            self.success_toast.update(cx, |toast, cx| toast.show(message, cx));
                        }
                        if let Some(backend) = &self.backend {
                            backend.catalog();
                        }
                    }
                }
                integration::Event::LyricsEnvelope(epoch,serial,result) if epoch==self.native_epoch && self.lyrics_editor_open && serial==self.lyrics_editor_generation => {
                    match result {
                        Ok(envelopes)=>{self.lyrics_editor.update(cx,|s,cx|s.envelopes(envelopes.coarse.clone(),envelopes.fine.clone(),cx));self.lyrics_envelope_cache=Some(envelopes);},
                        Err(e)=>self.lyrics_editor.update(cx,|s,cx|{s.error=Some(format!("Could not read the vocal waveform: {e}"));cx.notify();}),
                    }
                }
                integration::Event::LyricsCapabilities(caps)=>{self.lyrics_precise_cap=caps.can_precise;self.lyrics_editor.update(cx,|s,cx|s.precise_cap(caps.can_precise,cx));self.sidebar_context(cx);},
                #[cfg(feature="ui-tests")]
                integration::Event::LyricsJobSettled(epoch,serial)=>{self.lyrics_sidebar_settled.push((epoch,serial));if self.lyrics_sidebar_settled.len()>128{self.lyrics_sidebar_settled.remove(0);}},
                integration::Event::LyricsSearch(epoch,serial,result) if epoch==self.native_epoch&&self.lyrics_flight.lyrics_search_pending.settle(epoch,serial).is_some()=>{
                    self.lyrics_flight.lyrics_search_pending.cancel();self.lyrics_sidebar.update(cx,|s,cx|s.search_results(result.unwrap_or_else(|e|{eprintln!("Lyrics search: {e}");vec![]}),cx));
                },
                integration::Event::LyricsResolved(epoch,serial,result) if epoch==self.native_epoch&&self.lyrics_flight.lyrics_sidebar.key()==Some((epoch,serial))=>self.sidebar_resolved(result,cx),
                integration::Event::LyricsAlignmentProgress(epoch,serial,progress) if self.lyrics_flight.lyrics_sidebar.key()==Some((epoch,serial))=>self.sidebar_progress(epoch,serial,progress,cx),
                integration::Event::LyricsAlignmentProgress(epoch,serial,progress) if self.lyrics_flight.lyrics_alignment.current().is_some_and(|(e,s,&(g,_))|e==epoch&&s==serial&&g==self.lyrics_editor_generation)&&epoch==self.native_epoch&&self.lyrics_editor_open=>{
                    let label=lyrics_editor::copy(match progress.stage.as_str(){"downloading-model"=>"stage.downloadingModel","transcribing"=>"stage.transcribing","searching"=>"stage.searching",_=>"stage.preparing"});
                    self.lyrics_editor.update(cx,|s,cx|s.alignment_progress(label,progress.percent,cx));
                }
                integration::Event::LyricsAligned(epoch,serial,result) if self.lyrics_flight.lyrics_alignment.current().is_some_and(|(e,s,&(g,_))|e==epoch&&s==serial&&g==self.lyrics_editor_generation)&&epoch==self.native_epoch&&self.lyrics_editor_open=>{
                    let (_,_,(_,revision))=self.lyrics_flight.lyrics_alignment.take().unwrap();
                    match result {
                        Ok(output)=>{
                            for warning in &output.warnings{eprintln!("Lyrics alignment: {warning}");}
                            if self.lyrics_editor.read(cx).revision()!=revision {
                                self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some("The draft changed while alignment was running. Align again to use your latest words.".into()),cx));
                            } else {
                                let check=lyrics_edit::AlignCheck{method:output.check.method,verdict:output.check.verdict.clone(),matched_pct:output.check.matched_pct,bad_lines:output.check.bad_lines,extra_sung:output.check.extra_sung};
                                self.lyrics_editor.update(cx,|s,cx|s.aligned((check.verdict!="mismatch").then_some(output.lines),Some(check),None,cx));
                            }
                        }
                        Err(lyrics_align::Failure::NeedsModel(needs))=>{
                            let mb=needs.iter().map(|n|n.size_mb).sum();let precise=needs.iter().any(|n|n.id=="aligner");self.lyrics_needs=needs;
                            self.lyrics_editor.update(cx,|s,cx|s.needs_model(precise,mb,precise,cx));
                        }
                        Err(lyrics_align::Failure::Cancelled)=>self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,None,cx)),
                        Err(e)=>self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some(e.to_string()),cx)),
                    }
                }
                integration::Event::LyricsSaved(epoch,serial,result) if epoch==self.native_epoch && self.lyrics_flight.lyrics_editor_pending.settle(epoch,serial).is_some() => {
                    self.lyrics_flight.lyrics_editor_pending.cancel();
                    match result {
                        Ok(saved)=>{
                            let document=saved.document;let fingerprint=saved.fingerprint;
                            if let Some(project)=&mut self.project{project.lyrics_raw=Some(saved.raw);project.has_lyrics=true;}
                            for warning in saved.warnings{eprintln!("Lyrics: {warning}");self.notice=Some(Notice::information(warning));}
                            self.beat_mutation+=1;self.beat_job=None;self.beat_result=None;
                            if let Some(backend)=&self.backend{backend.cancel_beat_detection();}
                            if let Some(project)=&mut self.project {project.lyrics=Some(document.clone());project.lyrics_error=None;project.lyrics_fingerprint=fingerprint;}
                            self.lyric_document=document;
                            self.lyric_horizontal.set(false);
                            self.lyric_scroll_geometry.set(Default::default());
                            self.native_glows.borrow_mut().clear();self.shape_cache.borrow_mut().clear();*self.layout_cache.borrow_mut()=None;
                            self.lyric_active.set(0);self.lyric_scroll.set(0.);self.lyric_scroll_target.set(0.);self.lyric_centering.set(None);self.lyric_scroll_handle.set_offset(point(px(0.),px(0.)));
                            self.lyrics_editor.update(cx,|s,cx|s.saved_revision(self.lyrics_editor_save_revision,None,cx));
                            self.sidebar_ready(None,cx);
                            self.start_beat_detection(false,cx);
                        }
                        Err(e)=>self.lyrics_editor.update(cx,|s,cx|s.saved(Some(e),cx)),
                    }
                }
                integration::Event::Saved(epoch, seq, raw, hash, custom, warnings, stamps) if epoch == self.native_epoch => {
                    if let Some(project) = &self.project {
                        diagnostics::info("app", format!("project saved: {}", diagnostics::short_path(&project.dir)));
                    }
                    self.saving = false;
                    self.saved_seq = seq;
                    if let Some(project) = &mut self.project {
                        if self.edit_seq == seq {
                            project.raw = raw;
                        } else {
                            // An unchanged save keeps the old savedAt, which may be absent:
                            // never replace a known value with null.
                            if !raw["savedAt"].is_null() {
                                project.raw["savedAt"] = raw["savedAt"].clone();
                            }
                            project.raw["stemHashes"] = raw["stemHashes"].clone();
                            project.raw["settings"]["custom"] = raw["settings"]["custom"].clone();
                        }
                        project.metadata_hash = hash;
                        for stored in custom {
                            if let Some(lane)=project.lane_specs.iter_mut().find(|l|l.id==stored.id&&l.custom){
                                lane.file=stored.file;
                                if let Some((_,path))=project.lanes.iter_mut().find(|(slot,_)|*slot==lane.slot){*path=lane.file.clone();}
                            }
                        }
                    }
                    if let Some(project)=&mut self.project{
                        for (id,stamp) in stamps{
                            if let Some(slot)=project.lane_specs.iter().find(|l|l.id==id).map(|l|l.slot){
                                if let Some(ordinal)=project.lanes.iter().position(|(s,_)|*s==slot){if let Some(current)=project.lane_stamps.get_mut(ordinal){*current=stamp;}}
                            }
                        }
                    }
                    self.refresh_stem_export_lanes(cx);
                    if !warnings.is_empty() {
                        self.header.update(cx, |header, cx| header.save_completed(epoch, cx));
                        self.notice = Some(Notice::information(warnings.join("\n")));
                    } else if let Some(dir) = self.project.as_ref().map(|project| project.dir.clone()) {
                        self.show_saved_project(&dir, &[], cx);
                    }
                }
                integration::Event::Playback(epoch, serial, status) if epoch == self.native_epoch => {
                    if self.transport_flight.native_play.is_current(serial) {
                        self.transport_flight.native_play.cancel();
                    }
                    let playing=status.playing;
                    self.playback_status(epoch,status,cx);
                    if playing && self.playing && !self.tracks_audio_failed {self.helper_recovery_budget.reset(epoch);}
                }
                integration::Event::Rate(epoch,serial,result) => self.rate_changed(epoch,serial,result,cx),
                integration::Event::RateTransportFailed(epoch,serial,error) => self.rate_transport_failed(epoch,serial,error,cx),
                integration::Event::AnalysisStopped(epoch) if epoch==self.native_epoch => {self.analysis_job=None;self.analysis_progress=None;}
                integration::Event::AnalysisStarted(epoch,job) if epoch==self.native_epoch && self.project.is_some() => { self.analysis_job=Some(job);self.analysis_progress=Some(0.); }
                integration::Event::AnalysisProgress(epoch,job,progress) if epoch==self.native_epoch && self.analysis_job==Some(job) && self.analysis_progress.is_some() && progress.is_finite()=> {self.analysis_progress=Some(self.analysis_progress.unwrap_or(0.).max(progress.clamp(0.,1.)));}
                integration::Event::Analyzed(epoch, job, result) if epoch == self.native_epoch && self.analysis_job==Some(job) && self.tracks_flight.tracks_pending.is_none() => {
                    self.analysis_progress=None;
                    self.analysis_job=None;
                    let analysis_ok=result.is_ok();
                    self.accept_project_analysis(result,cx);
                    if analysis_ok { a11y::announce(i18n::t("a11y.announce.analysisDone")); }
                }

                integration::Event::BeatsDetected(epoch, serial, result) if epoch == self.native_epoch => {
                    if self.beat_job.is_some_and(|(id,_,_)|id == serial) {
                        match result {
                            Ok(output) => self.stage_detected_beat(output),
                            Err(error) => {
                                self.beat_job = None;
                                self.notice = Some(Notice::error(format!("Beat detection failed: {error}")));
                            }
                        }
                    }
                }
                integration::Event::BeatsProgress(epoch, serial, progress) if epoch == self.native_epoch => {
                    if self.beat_job.is_some_and(|(id,_,_)|id == serial) && progress.is_finite() {self.beat_progress = progress.clamp(0.,1.);}
                }
                integration::Event::SaveFailed(epoch, error) if epoch == self.native_epoch => {
                    self.saving = false;
                    self.fail_leaving_save(&error);
                    self.notice = Some(Notice::error(if self.metronome_flight.metronome_save_waiting {
                        self.metronome_flight.metronome_save_waiting = false;
                        format!("Queued Save failed: {error}")
                    } else {
                        i18n::tv("app.project.saveFailed", &[("error", error)])
                    }));
                }
                integration::Event::Error(epoch, error, severity) if epoch == self.native_epoch => {
                    if self.loading
                        && let Some((request, started)) = self.diagnostics_open_started.take().filter(|(request, _)| *request == epoch)
                    {
                        diagnostics::event("app", format!("open · generation {request} · failed · {:.1} ms", diagnostics::elapsed_ms(started)), diagnostics::Level::Warn);
                    }
                    if let integration::Severity::Refused(command) = &severity {
                        if let integration::RefusedCommand::Seek { target } = command {
                            self.playhead.seek_rejected(*target);
                        }
                        diagnostics::event("audio", error.clone(), diagnostics::Level::Error);
                        self.notice = Some(Notice::error(error));
                        cx.notify();
                        continue;
                    }
                    if self.source_split_handoff.as_ref().is_some_and(|handoff| handoff.epoch == epoch && !handoff.cancelling) {
                        diagnostics::event("audio", error.clone(), diagnostics::Level::Error);
                        self.cancel_source(cx);
                        self.notice = Some(Notice::error(i18n::t("app.split.loadStemsFailed")));
                        cx.notify();
                        continue;
                    }
                    if self.source_split_handoff.as_ref().is_some_and(|handoff| handoff.epoch == epoch) {
                        self.source_split_handoff = None;
                    }
                    if self.source_combined_next.is_some_and(|(owner, _)| owner == epoch) { self.source_combined_next = None; }
                    let rate_save_failed=self.transport_flight.native_rate_save_requested;
                    let rate_navigation=self.transport_flight.native_rate_navigation.take();
                    self.reset_transport_timing(cx);
                    self.transport_flight.native_rate_navigation=rate_navigation;
                    diagnostics::event("audio",error.clone(),diagnostics::Level::Error);
                    self.beat_job = None;
                    self.beat_result = None;
                    self.beat_auto_serials.clear();
                    self.beat_auto_save = false;
                    self.metronome_flight.metronome_requested = None;
                    if let Some(backend) = &self.backend {backend.cancel_beat_detection();}
                    let error = if rate_save_failed {
                        format!("Queued Save did not run because native audio failed before the requested speed was accepted: {error}")
                    } else if self.metronome_flight.metronome_save_requested {
                        format!("Queued Save could not run because native audio failed: {error}")
                    } else if self.metronome_flight.metronome_save_waiting {
                        format!(
                            "Queued Save could not be confirmed after native audio failed: {error}"
                        )
                    } else {
                        error
                    };
                    self.metronome_flight.metronome.cancel();
                    self.metronome_flight.metronome_save_requested = false;
                    self.metronome_flight.metronome_save_waiting = false;
                    self.transport_flight.counting_in = false;
                    self.transport_flight.count_in_anchor = None;
                    self.metronome_open = false;
                    // Keep deferred navigation until this failure is acknowledged.
                    if let Some(backend) = &self.backend {
                        self.native_epoch = backend.current_epoch();
                    }
                    self.loading = false;
                    self.saving = false;
                    self.playing = false;
                    self.playhead.stop_projection();
                    self.reset_carry(cx);
                    self.loaded_song = false;
                    self.stop_training(cx);
                    self.retain_source_edits();
                    let startup_reopen = self.startup_reopen_path.take();
                    let mut exhausted = None;
                    if let Some((pending_epoch, working, _, _, path)) = self.source_pending.take() {
                        if startup_reopen.as_ref() == Some(&path) && pending_epoch == epoch && working
                            && matches!(&severity, integration::Severity::OpenPlayback { kind: Some(kind), .. }
                                if matches!(kind.code, "decode-failure" | "malformed-data" | "format-unreadable" | "unsupported-format"))
                            && source_jobs::fail_interrupted_save(&path)
                        {
                            exhausted = Some(path.clone());
                        }
                        source_jobs::discard_pending_working_copy(&path, None,
                            self.project.as_ref().filter(|_| self.source_writer_busy()).map(|project| project.dir.as_path()));
                    }
                    if self.source_working {
                        if let Some(project) = &self.project {
                            if self.source_writer_busy() {
                                // Keep a writer's source until that job retires.
                                self.source_pending = Some((epoch, true, self.source_target.clone(), None, project.dir.clone()));
                            } else if self.stem_export_working_root.as_ref() != Some(&project.dir) {
                                source_jobs::discard_working_copy(&project.dir);
                            }
                        }
                    }
                    self.project = None;
                    waveform::set_project_peaks(std::array::from_fn(|_| Vec::new()), waveform::ProjectPeakToken {
                        epoch: self.native_epoch,
                        graph_generation: 0,
                    });
                    self.settings.update(cx, |settings, cx| settings.set_playback_status(None, cx));
                    self.lyric_document = Arc::default();
                    self.native_glows.borrow_mut().clear();
                    self.shape_cache.borrow_mut().clear();
                    pitch_strip::clear_labels();
                    *self.layout_cache.borrow_mut() = None;
                    self.lyric_hits.borrow_mut().clear();
                    self.library.update(cx, |library, cx| library.set_open_song(None, cx));
                    self.enter_desktop_catalog(cx);
                    let input = self.source_open_retry.take();
                    if let integration::Severity::OpenPlayback { path, kind, lane, technical } = severity {
                        let target = playback_failure::RetryOpen::after_failure(self.native_epoch, path, input);
                        self.notice = None;
                        self.playback_failure.show_failed_open(self.native_epoch,
                            kind.map_or(playback_failure::Diagnostic::Transport, playback_failure::Diagnostic::Native),
                            target, lane, technical,
                        );
                    } else {
                        self.notice = Some(Notice::error(error));
                    }
                    if let Some(path) = exhausted {
                        self.show_interrupted_save_exhausted(&path, cx);
                    }
                }
                _ => {}
            }
            if telemetry_before.is_none_or(|before| before != self.telemetry_signature(cx)) {
                cx.notify();
            }
        }
        let song = self
            .project
            .as_ref()
            .filter(|project| !self.loading&&project.has_audio()&&!self.tracks_audio_failed)
            .map(|project| training_preparation::Song {
                source: self.native_epoch,
                name: project.name.clone(),
                key: training_preparation::effective_key(
                    &project.raw["settings"]["key"],
                    self.transpose,
                ),
                transpose: self.transpose,
            });
        self.training
            .update(cx, |screen, cx| screen.set_song(song, cx));
        self.sync_microphone(cx);
        self.sync_audio_provider(cx);
        self.poll_practice(cx);
        self.poll_training_recording(cx);
        self.poll_training_store(cx);
        self.poll_models(cx);
        self.poll_lyrics_download(cx);
        self.poll_sidebar_download(cx);
        self.flush_sidebar_after(cx);
        self.poll_drive(cx);
        self.poll_project_library(cx);
        self.poll_sources(cx);
        self.poll_exit_after_save(cx);
        self.poll_stem_export(cx);
        self.poll_engine_setup(cx);
        self.poll_diagnostics(cx);
        self.flush_beat_detection(cx);
        self.flush_save_edits(cx);
        self.flush_rate_intents(cx);
        self.flush_metronome_intents(cx);
        self.flush_carry(cx);
        self.flush_carry_navigation(cx);
        self.retry_helper_recovery(cx);
        self.pump_output_meter(cx);
    }
    fn retry_helper_recovery(&mut self,cx:&mut Context<Self>) {
        let Some(epoch)=self.helper_recovery else{return;};
        if epoch!=self.native_epoch || self.project.is_none() || self.audio_recovery.is_some()
            || self.source_publication_failure().is_some() {
            self.helper_recovery=None;return;
        }
        // A save/publication already in flight must first publish its current
        // metadata hash. One deferred EOF intent then captures that same owned
        // document, rather than losing recovery to a transient busy refusal.
        if self.has_save_edits() || self.saving || self.source_job.is_some() || self.source_publication_reading()
            || self.tracks_flight.tracks_pending.is_some() || self.carry_flight.carry.is_some()
            || self.metronome_flight.metronome.is_some() || self.rate_busy() || self.loading {return;}
        if !self.helper_recovery_budget.permits(epoch) {
            // HelperExited already surfaced the existing retained-project
            // failure state. Leave manual Settings retry available.
            self.helper_recovery=None;return;
        }
        let uid=self.settings.read(cx).output_uid();self.begin_audio_recovery(uid,true,cx);
        // A saturated admission queue has not consumed the one recovery intent.
        if self.audio_recovery.is_some(){self.helper_recovery_budget.admitted(epoch,self.audio_recovery_serial);self.helper_recovery=None;}
    }
    fn open_models(&mut self, origin: models::Origin, cx: &mut Context<Self>) {
        if self.engine_setup.read(cx).is_open(){self.close_engine_setup(cx);}
        if self.screen != Screen::Models {
            self.cancel_pending_voice_capture();
            self.previous_screen = if matches!(self.screen, Screen::Settings | Screen::Log) {
                self.previous_screen
            } else {
                self.screen
            };
            self.screen = Screen::Models;
            self.pause_practice(cx);
            self.models.update(cx, |m, cx| m.on_open(origin, cx));
        }
        if let Some(service) = &self.model_service {
            let snapshot = service.snapshot();
            self.models
                .update(cx, |m, cx| m.update_status(snapshot, cx));
            if origin == models::Origin::Auto {
                self.models.update(cx, |m, _| m.requested(None));
                if let Err(error) = service.download(None) {
                    self.models
                        .update(cx, |m, cx| m.failure(i18n::error_copy(&error, "models")
                            .unwrap_or_else(|| error.to_string()), cx));
                }
            } else {
                service.refresh();
            }
        }
        cx.notify();
    }
    /// Once, and only after a required download has had its own launch.
    fn offer_speech_model(&mut self, cx: &mut Context<Self>) {
        let config = audio_devices::directory();
        if speech_model_offer::dismissed(&config) {
            return;
        }
        self.open_models(models::Origin::Manual, cx);
        self.models.update(cx, |m, cx| m.offer_speech_model(cx));
        cx.background_executor()
            .spawn(async move {
                if let Err(error) = speech_model_offer::dismiss(&config) {
                    diagnostics::event("models", format!("Speech model offer not saved: {error:#}"), diagnostics::Level::Warn);
                }
            })
            .detach();
    }
    fn close_models(&mut self, cx: &mut Context<Self>) {
        if models::cancel_on_close(
            self.models.read(cx).origin,
            self.model_service.as_ref().is_some_and(|s| s.is_running()),
        ) {
            if let Some(service) = &self.model_service {
                service.cancel();
            }
        }
        self.screen = self.previous_screen;
        if self.source_job.is_none() {
            if let Some(service) = &self.source_service {
                let _=service.check();
            }
        }
        cx.notify();
    }
    fn poll_models(&mut self, cx: &mut Context<Self>) {
        let Some(service) = &self.model_service else {
            return;
        };
        let snapshot = service.snapshot();
        if snapshot.revision != self.model_revision {
            self.model_revision = snapshot.revision;
            self.models
                .update(cx, |m, cx| m.update_status(snapshot.clone(), cx));
            if !snapshot.busy
                && snapshot.error.is_none()
                && snapshot
                    .rows
                    .iter()
                    .any(|r| r.entry.id == "gpu-splitter" && r.present)
                && self.source_job.is_none()
            {
                if let Some(service) = &self.source_service {
                    let _=service.check();
                }
                if let Some(backend)=&self.backend{backend.lyrics_capabilities();}
            }
        }
        if snapshot.loaded && !self.model_auto_checked && !self.engine_setup.read(cx).is_open() {
            self.model_auto_checked = true;
            let automatic = std::env::var_os("SINGZ_GPUI_BACKGROUND").is_none()
                || gated_env!("SINGZ_GPUI_SPEECH_OFFER").is_some();
            if automatic && snapshot.error.is_none() {
                if !snapshot.required_done() {
                    self.open_models(models::Origin::Auto, cx);
                } else if snapshot.old_speech_model {
                    self.offer_speech_model(cx);
                }
            }
        }
        if self.screen == Screen::Models && self.models.read(cx).auto_done() {
            self.close_models(cx);
        }
        self.poll_voice_takes(cx);
        self.poll_release_highlights(cx);
        self.maybe_open_quick_start(std::env::var_os("SINGZ_GPUI_BACKGROUND").is_none(), cx);
    }
    fn maybe_open_quick_start(&mut self, allowed: bool, cx: &mut Context<Self>) {
        if allowed
            && !self.project_delete.read(cx).is_open()
            && self.delete_flight.delete_inspect.is_none()
            && self.release_startup_ready && self.release_pending.is_none() && !self.whats_new.read(cx).is_open()
            && self.model_auto_checked
            && !matches!(self.screen, Screen::Models | Screen::Settings | Screen::Log)
            && self.notice.is_none()
            && !self.lyrics_editor_open
            && !self.project_picker_open && !self.drive_projects_open
            && !self.library_import_open && !self.stem_export_open
            && !self.engine_setup.read(cx).is_open()
            && !self.loading
            && self.source_job.is_none()
            && self.quick_start.read(cx).pending_welcome()
            && self.quick_start.read(cx).anchors.get("settings").is_some()
        {
            self.open_quick_start(true, cx);
        }
    }
    fn sync_microphone(&mut self, cx: &mut Context<Self>) {
        let available = self.backend.is_some()
            && !self.loading
            && self.training_output_ready()
            && self.notice.is_none();
        self.training
            .update(cx, |s, cx| s.set_audio_available(available, cx));
        if self.screen != Screen::Training || !available {
            self.pause_practice(cx);
        }
        if self.screen != Screen::Settings {
            self.mic_permission_requested = false;
        }
        let settings_visible = self.screen == Screen::Settings;
        self.settings.update(cx, |s, cx| s.set_visible(settings_visible, cx));
        let Some(service) = &self.microphone else {
            return;
        };
        let settings = self.screen == Screen::Settings
            && gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").is_none();
        let player = self.screen == Screen::Player
            && self.project.is_some()
            && !self.loading
            && self.karaoke
            && self.mic_requested;
        let snapshot = service.snapshot();
        let capture_blocked = self.loading || self.notice.is_some()
            || self.helper_recovery.is_some() || self.audio_recovery.is_some()
            || self.tracks_audio_failed;
        let retained_preview = self.mic_intent.as_ref().filter(|intent| {
            ((settings && intent.owner == 1)
                || (self.screen == Screen::Player && self.mic_requested && intent.owner == 2))
                && matches!(snapshot.phase, microphone::Phase::Starting | microphone::Phase::Live)
        });
        let intent = if capture_blocked {
            retained_preview.cloned()
        } else if self.mic_prefs_valid
            && (settings
                || player
                || self.screen == Screen::Training
                    && self.practice.as_ref().is_some_and(|r| r.needs_microphone()))
        {
            Some(microphone::Intent {
                prefs: self.mic_prefs.clone(),
                request_permission: if settings {
                    self.mic_permission_requested
                } else {
                    true
                },
                owner: if settings {
                    1
                } else if player {
                    2
                } else {
                    training_capture::TRAINING_OWNER
                },
                serial: self.mic_serial,
            })
        } else {
            None
        };
        if self.mic_intent != intent {
            let result = if let Some(intent) = &intent {
                service.start(intent.clone())
            } else {
                service.stop()
            };
            match result {
                Ok(()) => self.mic_intent = intent,
                Err(error) => self.notice = Some(Notice::error(error.to_string())),
            }
        }
        let mut view = service.snapshot();
        let phase = if self.mic_pref_error.is_some() { &microphone::Phase::Error } else { &view.phase };
        let error = self.mic_pref_error.as_deref().or(view.error.as_deref());
        if view.revision != self.mic_view.revision
            || phase != &self.mic_view.phase
            || error != self.mic_view.error.as_deref()
        {
            self.settings
                .update(cx, |settings, cx| settings.set_microphone(view.clone(), cx));
            if let Some(error) = &self.mic_pref_error {
                view.phase = microphone::Phase::Error;
                view.error = Some(error.clone());
            }
            self.mic_view = view.clone();
            let pitch_view = if self.screen == Screen::Player {
                view
            } else {
                Default::default()
            };
            self.pitch_strip.update(cx, |pitch, cx| {
                pitch.set_microphone(pitch_view, self.playhead.position(), self.playing, cx)
            });
            cx.notify();
        }
    }
    fn native_command(&mut self, command: String, cx: &mut Context<Self>) {
        self.native_command_with_origin(command, true, cx);
    }
    fn native_command_with_origin(&mut self, command: String, user_initiated: bool, cx: &mut Context<Self>) -> bool {
        let play_intent = match command.as_str() {"play"|"play-flat"=>Some(true),"pause"=>Some(false),_=>None};
        if play_intent==Some(false) {self.region.play_requested=false;}
        if let Some(play) = play_intent && self.defer_publication_play(play, cx) { return true; }
        let serial=self.transport_flight.native_play.serial()+1;
        if play_intent==Some(false) && (self.rename_pending.is_some()
            || self.import_pending.as_ref().is_some_and(|pending|pending.mode==project_import::Mode::Move)) {
            // These operations already retire the old helper. Their new epoch
            // has no playback connection yet, so retain the user's Pause as
            // semantic intent rather than sending it to an unavailable graph.
            self.transport_flight.native_play.retire_at(serial);
            if self.playing {self.restart_cycle.reset();}
            self.playing=false;self.playhead.stop_projection();cx.notify();return true;
        }
        if !self.audio_available() && !command.starts_with("master ") && !command.starts_with("rate ") {return false;}
        if (command != "pause" && (self.loading || self.live_song_blocked())) || self.project.is_none() {
            return false;
        }
        if let Some(backend) = &self.backend {
            let edited = command.starts_with("lane ")
                || command.starts_with("master ")
                || command.starts_with("loop ")
                || command.starts_with("rate ")
                || command == "unloop";
            let result=if play_intent.is_some(){backend.playback(self.native_epoch,serial,command)}else{backend.control(self.native_epoch,command)};
            match result {
                Ok(()) => {
                    if let Some(target) = play_intent {
                        self.mark_native_play_intent(serial, target, user_initiated);
                    }
                    if edited {
                        self.edit_seq += 1;
                    }
                    return true;
                }
                Err(error) => {
                    self.notice = Some(Notice::error(error.to_string()));
                    cx.notify();
                }
            }
        }
        false
    }
    fn mark_native_play_intent(&mut self, serial: u64, target: bool, user_initiated: bool) {
        self.transport_flight.native_play.begin_at(self.native_epoch, serial, target);
        self.transport_flight.play_started_by_user = user_initiated;
        if self.playing != target {
            self.restart_cycle.reset();
        }
        if target {
            self.playhead.play_intent(Instant::now());
        } else {
            self.playhead.pause_intent(Instant::now());
        }
        self.playing = target;
    }
    fn test_training(&mut self, sound: usize, volume: f32, cx: &mut Context<Self>) {
        if self.screen != Screen::Training
            || self.loading
            || self.notice.is_some()
            || !self.training_output_ready()
        {
            return;
        }
        self.stop_training(cx);
        let Some(backend) = &self.backend else {
            return;
        };
        self.training_serial += 1;
        let instrument = match sound {
            0 => training_audio::Instrument::Piano,
            1 => training_audio::Instrument::Electric,
            2 => training_audio::Instrument::Guitar,
            _ => training_audio::Instrument::Organ,
        };
        let phrase = training_audio::Phrase {
            generation: self.training_serial,
            instrument,
            gain: volume,
            timing: Some(training_audio::Timing {
                note_duration: 2.75,
                attack: 0.032,
                release: 0.22,
                ..Default::default()
            }),
            cues: vec![training_audio::Cue {
                purpose: training_audio::Purpose::Answer,
                together: false,
                notes: vec![60],
                duration: None,
            }],
        };
        match backend.training_phrase(self.native_epoch, &phrase) {
            Ok(()) => {
                self.training_test = Some(phrase.generation);
                self.training
                    .update(cx, |s, cx| s.test_state(true, None, cx));
            }
            Err(error) => self
                .training
                .update(cx, |s, cx| s.test_state(false, Some(error.to_string()), cx)),
        }
    }
    fn start_practice(&mut self, config: Option<training_domain::Config>, cx: &mut Context<Self>) {
        if self
            .training_store
            .as_ref()
            .is_some_and(|store| !store.snapshot().available())
        {
            return;
        }
        if self.screen != Screen::Training
            || self.backend.is_none()
            || self.loading
            || !self.training_output_ready()
        {
            return;
        }
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
            .to_string();
        let mut config = config.unwrap_or_else(|| self.training.read(cx).config(seed.clone()));
        config.seed = seed;
        let (sound, volume, tolerance) = self.training.read(cx).practice_settings();
        self.stop_training(cx);
        self.training
            .update(cx, |screen, cx| screen.test_state(false, None, cx));
        self.mic_serial += 1;
        match training_run::Run::new(config, sound, volume, tolerance) {
            Ok(mut run) => {
                if run.needs_microphone() {
                    if self.settings.read(cx).input_availability() == Some(false) {
                        run.fail(i18n::t("training.error.mic.notFound"));
                    } else if !self.mic_prefs_valid {
                        run.fail(self.mic_pref_error.clone().unwrap_or_else(|| {
                            "Review the saved microphone device in Settings.".into()
                        }));
                    }
                }
                self.training
                    .update(cx, |s, cx| s.set_run(Some(run.snapshot()), cx));
                self.practice = Some(run);
            }
            Err(error) => self
                .training
                .update(cx, |s, cx| s.test_state(false, Some(error.to_string()), cx)),
        }
    }
    fn record_completed_practice(&mut self) {
        let (Some(run), Some(store)) = (&self.practice, &self.training_store) else {
            return;
        };
        if run.session.state() == training_session::State::Completed
            && self.training_recorded.as_deref() != Some(run.session.id())
            && store.snapshot().available()
        {
            match training_progress::Completion::create(&run.session, training_store::now()) {
                Ok(receipt) => {
                    store.completion(receipt);
                    self.training_recorded = Some(run.session.id().into());
                }
                Err(error) => {
                    eprintln!("Could not normalize completed practice: {error:#}");
                }
            }
        }
    }
    fn poll_training_store(&mut self, cx: &mut Context<Self>) {
        let Some(store) = &self.training_store else {
            return;
        };
        let snapshot = store.snapshot();
        if !snapshot.loaded {
            return;
        }
        if !snapshot.available() {
            if self.training_store_revision != snapshot.revision {
                self.training_store_revision = snapshot.revision;
                self.stop_training(cx);
                self.training.update(cx, |screen, cx| screen.set_history(snapshot, cx));
            }
            return;
        }
        if self.training_store_revision != snapshot.revision {
            let initial = self.training_profile_sent.is_none();
            if initial {
                self.training.update(cx, |screen, cx| {
                    screen.restore_profile(&snapshot.preferences, &snapshot.controls, cx)
                });
                self.training_profile_sent =
                    Some((snapshot.preferences.clone(), snapshot.controls.clone()));
            } else if self.training.update(cx, |screen, cx| screen.restore_repaired_controls(&snapshot, cx)) {
                self.training_profile_sent.as_mut().unwrap().1 = snapshot.controls.clone();
            }
            self.training_store_revision = snapshot.revision;
            self.training
                .update(cx, |screen, cx| screen.set_history(snapshot.clone(), cx));
        }
        let profile = self.training.read(cx).profile();
        if self.training_profile_sent.as_ref() != Some(&profile) {
            let controls = (!self.training.read(cx).controls_need_recovery()).then(|| profile.1.clone());
            store.preferences(profile.0.clone(), controls);
            self.training_profile_sent = Some(profile);
        }
        self.record_completed_practice();
    }
    fn pause_practice(&mut self, cx: &mut Context<Self>) {
        if self.screen != Screen::Training { self.detach_training_recording(cx); }
        if let Some(run) = &mut self.practice {
            if !matches!(
                run.phase,
                training_run::Phase::Paused | training_run::Phase::Summary
            ) {
                run.pause();
            }
            self.training
                .update(cx, |s, cx| s.set_run(Some(run.snapshot()), cx));
        }
        self.cancel_training_cue(cx);
    }
    fn training_owns_audio(&self) -> bool {
        self.training_test.is_some() || self.practice.as_ref().is_some_and(|run| {
            !matches!(run.phase, training_run::Phase::Paused | training_run::Phase::Summary)
        })
    }
    fn training_output_ready(&self) -> bool {
        self.project.is_none() || (!self.tracks_audio_failed && self.audio_recovery.is_none()
            && (self.source_publication.is_none() || self.training_owns_audio()))
    }
    fn continue_practice(&mut self, cx: &mut Context<Self>) {
        if !self.training_output_ready() || self.loading || self.notice.is_some() {
            return;
        }
        if let Some(run) = &mut self.practice {
            if run.resume() {
                self.mic_serial += 1;
            }
        }
        cx.notify();
    }
    fn poll_practice(&mut self, cx: &mut Context<Self>) {
        let output_ready = self.training_output_ready();
        let Some(mut run) = self.practice.take() else {
            return;
        };
        if self.screen == Screen::Training
            && self.notice.is_none()
            && !self.loading
            && output_ready
        {
            match run.tick(&self.mic_view) {
                Ok(Some(plan)) => {
                    self.training_serial += 1;
                    let generation = self.training_serial;
                    let instrument = match run.sound {
                        0 => training_audio::Instrument::Piano,
                        1 => training_audio::Instrument::Electric,
                        2 => training_audio::Instrument::Guitar,
                        _ => training_audio::Instrument::Organ,
                    };
                    let phrase = training_audio::Phrase {
                        generation,
                        instrument,
                        gain: run.volume,
                        cues: plan.cues.clone(),
                        timing: Some(plan.timing),
                    };
                    match self
                        .backend
                        .as_ref()
                        .unwrap()
                        .training_phrase(self.native_epoch, &phrase)
                    {
                        Ok(()) => {
                            self.training_test = Some(generation);
                            run.cue_requested(generation, &plan);
                            self.practice_reached = None;
                        }
                        Err(error) => run.fail(training_run::start_error(&error.to_string())),
                    }
                }
                Ok(None) => {}
                Err(error) => run.fail(error.to_string()),
            }
            if matches!(
                run.phase,
                training_run::Phase::Respond | training_run::Phase::Completing
            ) && run.session.config().task != training_domain::Task::Identify
            {
                let token = (run.displayed_prompt().index, run.target);
                if self.practice_reached != Some(token)
                    && run.live.display_midi.is_some_and(|m| {
                        (m - run.displayed_prompt().targets[run.target].midi as f64).abs() * 100.
                            <= run.tolerance
                    })
                    && self.mic_view.clarity >= 0.75
                {
                    if let (Some(backend), Some(generation)) = (&self.backend, self.training_test) {
                        let _ = backend.control(
                            self.native_epoch,
                            format!("cue-confirm {generation} {}", run.volume),
                        );
                        self.practice_reached = Some(token);
                    }
                }
            }
        }
        if matches!(
            run.phase,
            training_run::Phase::Paused | training_run::Phase::Summary
        ) {
            self.cancel_training_cue(cx);
        }
        self.training
            .update(cx, |s, cx| s.set_run(Some(run.snapshot()), cx));
        self.practice = Some(run);
    }
    fn stop_training(&mut self, cx: &mut Context<Self>) {
        self.detach_training_recording(cx);
        self.record_completed_practice();
        self.practice = None;
        self.practice_reached = None;
        self.training.update(cx, |s, cx| s.set_run(None, cx));
        self.cancel_training_cue(cx);
    }
    fn cancel_training_cue(&mut self, cx: &mut Context<Self>) {
        if let Some(generation) = self.training_test.take() {
            if let Some(backend) = &self.backend {
                if let Err(error) = backend.cancel_training(self.native_epoch, generation) {
                    self.notice = Some(Notice::error(error.to_string()));
                }
            }
            self.training
                .update(cx, |s, cx| s.test_state(false, None, cx));
        }
    }
    fn training_status(&mut self, status: &training_audio::Status, cx: &mut Context<Self>) {
        if self.training_test == Some(status.generation) {
            self.training_last = Some(status.clone());
        }
        if let Some(run) = &mut self.practice {
            run.cue_receipt(status);
            return;
        }
        if self.training_test == Some(status.generation)
            && !status.active
            && status.end_host_ns > 0
            && status.now_host_ns
                >= status
                    .end_host_ns
                    .saturating_add((status.output_latency_ms * 1_000_000.) as u64)
        {
            self.stop_training(cx);
        }
    }
    fn open_lyrics_editor(&mut self, _window:&mut Window, cx:&mut Context<Self>){self.open_lyrics_editor_intent(cx);}
    fn open_lyrics_editor_intent(&mut self,cx:&mut Context<Self>){
        if self.finishing_editor_tracks_on_exit()||self.loading||self.source_blocks_player()||!self.audio_available()||self.project.is_none(){return;}
        if self.lyrics_flight.lyrics_sidebar.is_some(){self.cancel_sidebar_lyrics(cx);self.lyrics_sidebar_editor_after=true;cx.notify();return;}
        self.cancel_sidebar_lyrics(cx);self.cancel_lyrics_alignment(cx);self.lyrics_editor_generation+=1;
        self.lyrics_editor_epoch=self.native_epoch;
        let project=self.project.as_ref().unwrap();
        // Saved content belongs to the project, independently of sidebar status.
        self.lyrics_editor_credit=project.lyrics_raw.as_ref().and_then(|r|r["credit"].as_str()).map(str::to_owned);
        let lines=if let Some(raw)=project.lyrics_raw.as_ref() {
            match project_lyrics::editor_lines(raw) {
                Ok(lines)=>lines,
                Err(error)=>{self.notice=Some(Notice::error(format!("Could not open saved lyrics: {error}")));cx.notify();return;}
            }
        } else {
            self.lyric_document.lines.iter().map(|l|lyrics_edit::Line{start:l.start as f64,end:l.end as f64,text:l.text.clone(),words:l.words.iter().map(|w|lyrics_edit::Word{w:w.text.clone(),s:w.start as f64,e:w.end as f64}).collect()}).collect()
        };
        let skipped=project.lyrics_raw.as_ref().and_then(|r|r["lines"].as_array()).map_or(0,|rows|rows.len().saturating_sub(lines.len()));
        let notice=(skipped>0).then(||i18n::tv("lyrics.editor.skippedRows",&[("n",skipped.to_string())]));
        self.lyrics_editor.update(cx,|s,cx|{s.open(project.name.clone(),lines,self.duration as f64,self.lyrics_precise_cap,cx);s.set_notice(notice,cx);s.context_playback(self.playhead.position() as f64,self.duration as f64,self.playing,if self.backend.is_some()&&!self.transport_flight.counting_in&&self.playhead.pending_seek().is_none()&&self.capture_file.is_none(){self.playhead.anchor().map(|(p,t)|(p as f64,t))}else{None},self.native_rate as f64,self.playhead.loop_range().map(|(s,e)|(s as f64,e as f64)),cx);});
        self.lyrics_editor_open=true;self.metronome_open=false;self.transport.update(cx,|t,cx|{t.dismiss_popovers(cx);});
        if let Some((_,source))=project.lanes.iter().find(|(i,_)|*i==0){
            if let Some(cache)=self.lyrics_envelope_cache.as_ref().filter(|c|c.source==*source&&Some(c.stamp)==project.vocal_stamp) {
                self.lyrics_editor.update(cx,|s,cx|s.envelopes(cache.coarse.clone(),cache.fine.clone(),cx));
            }else if let Some(backend)=&self.backend {if let Err(e)=backend.lyrics_envelope(self.native_epoch,self.lyrics_editor_generation,project){self.lyrics_editor.update(cx,|s,cx|{s.error=Some(e.to_string());cx.notify();});}}
        }
        if let Some(backend)=&self.backend{backend.lyrics_capabilities();}
        cx.notify();
    }
    fn close_lyrics_editor(&mut self, cx: &mut Context<Self>) {
        self.lyrics_editor_open = false;
        self.focus_player = true;
        self.cancel_lyrics_alignment(cx);
        if let Some(backend) = &self.backend { backend.cancel_lyrics_preview(); }
        cx.notify();
    }
    fn cancel_lyrics_alignment(&mut self,cx:&mut Context<Self>){
        if let Some(backend)=&self.backend{backend.cancel_lyrics_alignment();}
        if let Some(service)=&self.lyrics_download_service{if service.is_running(){service.cancel();}}
        self.lyrics_flight.lyrics_alignment.cancel();self.lyrics_flight.lyrics_download_pending=None;self.lyrics_needs.clear();
        self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,None,cx));
    }
    fn start_lyrics_alignment(&mut self,precise:bool,download:bool,cx:&mut Context<Self>){
        let tier=if precise{lyrics_align::Tier::Precise}else{lyrics_align::Tier::Align};
        if !self.lyrics_editor_open||self.loading||self.lyrics_editor_epoch!=self.native_epoch||self.lyrics_flight.lyrics_editor_pending.is_some(){return;}
        let revision=self.lyrics_editor.read(cx).revision();
        if download&&!self.lyrics_needs.is_empty(){
            let mut config=model_service::configuration();if !config.fixture{config.flavor=self.lyrics_needs[0].flavor;}
            let ids:Vec<String>=self.lyrics_needs.iter().map(|n|n.id.clone()).collect();
            if !config.fixture{config.entries=model_catalog::registry(config.flavor,env!("CARGO_PKG_VERSION"));}
            config.entries.retain(|e|ids.contains(&e.id));
            let service=model_service::Service::from_config(config);
            // Inventory is asynchronous. Retain the explicit download intent
            // until this service has completed its initial model check.
            self.lyrics_download_service=Some(service);
            self.lyrics_flight.lyrics_download_pending=Some((self.native_epoch,self.lyrics_editor_generation,revision,tier));
            self.lyrics_download_started=false;
            self.lyrics_editor.update(cx,|s,cx|s.alignment_progress(lyrics_editor::copy("stage.downloadingModel"),0.,cx));
            return;
        }
        let draft=lyrics_edit::lines_from_rows(self.lyrics_editor.read(cx).rows(),self.duration as f64);
        if let (Some(backend),Some(project))=(&self.backend,&self.project){
            let serial=self.lyrics_flight.lyrics_alignment.reserve();
            match backend.align_lyrics(self.native_epoch,serial,project,draft,tier){
                Ok(())=>{self.lyrics_flight.lyrics_alignment.activate(self.native_epoch,serial,(self.lyrics_editor_generation,revision));self.lyrics_editor.update(cx,|s,cx|s.alignment_progress(lyrics_editor::copy("stage.preparing"),0.,cx));}
                Err(e)=>self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some(e.to_string()),cx)),
            }
        }
    }
    fn poll_lyrics_download(&mut self,cx:&mut Context<Self>){
        let Some((epoch,generation,revision,tier))=self.lyrics_flight.lyrics_download_pending else{return;};
        if epoch!=self.native_epoch||generation!=self.lyrics_editor_generation||!self.lyrics_editor_open{self.cancel_lyrics_alignment(cx);return;}
        let Some(service)=&self.lyrics_download_service else{return;};let status=service.snapshot();
        if !self.lyrics_download_started {
            if !status.loaded {return;}
            let ids=self.lyrics_needs.iter().map(|n|n.id.clone()).collect();
            match service.download(Some(ids)) {
                Ok(())=>self.lyrics_download_started=true,
                Err(error)=>{
                    self.lyrics_flight.lyrics_download_pending=None;
                    let message = i18n::error_copy(&error, "models").unwrap_or_else(|| error.to_string());
                    self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some(message),cx));
                }
            }
            return;
        }
        if service.is_running()||!status.loaded {
            let progress=if status.progress.is_empty(){0.}else{status.progress.values().sum::<f32>()/status.progress.len() as f32};
            self.lyrics_editor.update(cx,|s,cx|s.alignment_progress(lyrics_editor::copy("stage.downloadingModel"),progress,cx));return;
        }
        self.lyrics_flight.lyrics_download_pending=None;
        if let Some(error)=&status.error {
            let message = lyrics_align::model_download_error(tier == lyrics_align::Tier::Precise, error.clone());
            self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some(message),cx));
        }
        else if self.lyrics_editor.read(cx).revision()!=revision {self.lyrics_editor.update(cx,|s,cx|s.aligned(None,None,Some("The draft changed during the download. Align again to use your latest words.".into()),cx));}
        else {self.start_lyrics_alignment(tier==lyrics_align::Tier::Precise,false,cx);}
    }
    fn restore_metronome_widget(&mut self, cx: &mut Context<Self>) {
        let (met, grid) = self.metronome_flight.metronome_requested.as_ref().map(|(_,m,g)|(m.clone(),g.clone())).unwrap_or_else(||(self.metronome.clone(),self.beats.clone()));
        self.metronome_ui.update(cx, |s,cx|s.adopt(met,grid,cx));
    }
    fn start_beat_detection(&mut self, explicit: bool, cx: &mut Context<Self>) {
        if !self.audio_available(){return;}
        let Some(project) = &self.project else {return;};
        if self.loading || self.rate_busy() || self.live_song_blocked() || !project.lanes.iter().any(|(i,_)|*i == 1) {return;}
        let desired = if self.metronome_flight.metronome.is_some() {self.metronome_ui.read(cx).grid.as_ref()} else {self.beats.as_ref()};
        if !explicit && !beat_analysis::needed(desired) {return;}
        if let Some(backend) = &self.backend {
            self.beat_job_serial += 1;
            let serial = self.beat_job_serial;
            match backend.detect_beats(self.native_epoch, serial, project, explicit) {
                Ok(()) => {self.beat_job = Some((serial, self.beat_mutation, explicit));self.beat_result = None;self.beat_progress = 0.02;}
                Err(e) => self.notice = Some(Notice::error(format!("Cannot start beat detection: {e}"))),
            }
        }
        cx.notify();
    }
    fn apply_beat_grid(&mut self, grid: beat::Beats, auto_save: bool, cx: &mut Context<Self>) {
        let before = self.metronome_flight.metronome.serial();
        self.apply_metronome(self.metronome.clone(), Some(grid), cx);
        if auto_save && self.metronome_flight.metronome.serial() > before && self.metronome_flight.metronome.is_current(self.metronome_flight.metronome.serial()) {
            self.beat_auto_serials.insert(self.metronome_flight.metronome.serial());
        }
    }
    fn stage_detected_beat(&mut self, output: beat_analysis::Output) {
        // A receipt can wait behind a rate change or publication. Its right
        // to auto-save comes from the document that received it.
        let auto_save = !self.source_working && self.source_publication.is_none()
            && self.publication_play_intent().is_none();
        self.beat_result = Some((output, auto_save));
    }
    fn flush_beat_detection(&mut self, cx: &mut Context<Self>) {
        if (self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy()||self.region_busy()){return;}
        if self.metronome_flight.metronome.is_some() || self.loading || self.audio_recovery.is_some() {return;}
        if let Some((output, auto_save)) = self.beat_result.take() {
            if let Some((serial, mutation, explicit)) = self.beat_job.take() {
                if output.epoch == self.native_epoch && output.revision == serial && mutation == self.beat_mutation
                    && (explicit || beat_analysis::needed(self.beats.as_ref())) {
                    for warning in &output.warnings {eprintln!("Beat analysis: {warning}");}
                    if let Some(mut grid) = output.grid {
                        grid.user_bars = self.beats.as_ref().and_then(|g|g.user_bars.clone());
                        grid = grid.apply_user_bars();
                        self.apply_beat_grid(grid, !explicit && auto_save, cx);
                    } else if explicit {self.notice = Some(Notice::information(i18n::t("app.beat.notFound")));}
                }
            }
        }
        if self.beat_auto_save && self.metronome_flight.metronome.is_none() && !self.saving && !self.source_working
            && self.source_job.is_none() && self.rename_pending.is_none() && !self.metronome_flight.metronome_save_requested && !self.metronome_flight.metronome_save_waiting {
            self.save_project(cx);
            if self.saving || self.export_save_waiting() {
                self.beat_auto_save = false;
                self.metronome_flight.metronome_save_waiting = self.saving;
            }
        }
    }
    fn apply_metronome(
        &mut self,
        met: beat::Metronome,
        beats: Option<beat::Beats>,
        cx: &mut Context<Self>,
    ) {
        if !self.audio_available(){return;}
        if self.backend.is_some()
            && (self.loading
                || self.rate_busy() || self.live_song_blocked()
                || self.project.is_none())
        {
            self.notice =
                Some(Notice::information("Metronome audio cannot change while the current audio owner is busy."));
            self.restore_metronome_widget(cx);
            return;
        }
        if self.metronome_flight.metronome.is_none() && self.metronome == met && self.beats == beats {
            return;
        }
        if let Some(backend) = &self.backend {
            let serial = self.metronome_flight.metronome.reserve();
            match backend.metronome(self.native_epoch, serial, met.clone(), beats.clone()) {
                Ok(()) => {
                    self.metronome_flight.metronome.activate(self.native_epoch, serial, ());
                    self.metronome_flight.metronome_requested = Some((serial, met, beats));
                    self.restore_metronome_widget(cx);
                }
                Err(error) => {
                    self.notice = Some(Notice::error(metronome::update_error(&self.metronome, &met, error.to_string())));
                    self.restore_metronome_widget(cx);
                }
            }
        } else {
            self.metronome = met;
            self.beats = beats;
            self.paint_beats = self.beats.as_ref().map(|g| Rc::new(g.clone()));
        }
        cx.notify();
    }
    fn flush_metronome_intents(&mut self, cx: &mut Context<Self>) {
        if self.audio_recovery.is_some() || self.source_publication_reading() { return; }
        if self.drive_capture_busy(){return;}
        if (self.tracks_flight.tracks_pending.is_some()||self.carry_flight.carry.is_some()||self.rate_busy()){return;}
        if self.metronome_flight.metronome.is_some() {
            return;
        }
        if self.editor_tracks_need_settling() {
            let leaving = self.metronome_flight.metronome_navigation.is_some()
                || self.finishing_editor_tracks_on_exit();
            if self.lyrics_editor_open || self.has_save_edits() {
                if leaving { return; }
            } else {
                self.save_edits.tracks_waited_for_editor = false;
                if leaving && self.edit_seq != self.saved_seq {
                    self.save_edits.saving_editor_tracks = true;
                    self.metronome_flight.metronome_save_requested = true;
                }
            }
        }
        if self.metronome_flight.metronome_save_requested {
            if self.stem_export_save_conflicts() {
                return;
            }
            let finishing_save = self.finishing_export_save_on_exit();
            if self.lyrics_flight.lyrics_sidebar.is_some()
                || (!finishing_save && (self.lyrics_sidebar_download_waiting || self.lyrics_sidebar_editor_after))
            {
                return;
            }
            if self.loading
                || self.saving
                || (!finishing_save && (self.library_import_open || self.lyrics_editor_open))
                || self.import_pending.is_some()
                || self.lyrics_flight.lyrics_editor_pending.is_some()
                || self.source_job.is_some()
                || self.rename_pending.is_some()
            {
                return;
            }
            if self.backend.is_none() || self.project.is_none() {
                self.metronome_flight.metronome_save_requested = false;
                self.notice = Some(Notice::error(
                    "Queued Save could not run because its project is no longer available."
                ));
                cx.notify();
                return;
            }
            self.metronome_flight.metronome_save_requested = false;
            self.save_project(cx);
            if self.has_queued_project_save() { return; }
            if self.saving || self.source_job.is_some() {
                // Wait for completion as well as dispatch. This protects the
                // asynchronous working-copy Save from Open's cancellation path.
                self.metronome_flight.metronome_save_waiting = true;
            } else {
                let error = self
                    .notice
                    .take()
                    .map(|notice| notice.to_string())
                    .unwrap_or_else(|| "The Save could not be started.".into());
                self.notice = Some(Notice::error(format!("Queued Save failed: {error}")));
            }
            cx.notify();
        }
        if self.metronome_flight.metronome_save_waiting {
            if self.loading
                || self.saving
                || self.source_job.is_some()
                || self.rename_pending.is_some()
            {
                return;
            }
            self.metronome_flight.metronome_save_waiting = false;
        }
        if self.save_edits.epoch == self.native_epoch && self.save_edits.saving_editor_tracks {
            if self.finishing_editor_tracks_on_exit() || self.save_in_flight() || self.has_queued_project_save() {
                return;
            }
            self.save_edits.saving_editor_tracks = false;
            if self.edit_seq != self.saved_seq {
                // Keep the unsaved track edits available for a retry.
                self.metronome_flight.metronome_navigation = None;
            }
        }
        // A second correction may have been accepted during the previous Save.
        // Let the next poll dispatch its Save before releasing queued navigation.
        if self.beat_auto_save && !self.source_working {return;}
        if self.notice.is_some() || self.has_save_edits() {
            return;
        }
        if let Some((path, source)) = self.metronome_flight.metronome_navigation.take() {
            if source {
                self.open_source(path, cx);
            } else {
                self.open_project(path, cx);
            }
        }
    }
    fn save_project(&mut self, cx: &mut Context<Self>) {
        if let Some(failure) = self.source_publication_failure() {
            self.notice = Some(Notice::error(failure.to_owned()));
            cx.notify();
            return;
        }
        if self.audio_recovery.is_some() || self.source_publication_reading() || !self.can_dispatch_save_on_exit() { return; }
        let finishing_save = self.finishing_export_save_on_exit();
        if self.drive_capture_busy() {self.metronome_flight.metronome_save_requested=true;cx.notify();return;}
        if self.rate_busy(){self.transport_flight.native_rate_save_requested=true;cx.notify();return;}
        if self.carry_flight.carry.is_some(){self.carry_flight.carry_save_requested=true;cx.notify();return;}
        if self.tracks_flight.tracks_pending.is_some(){self.notice=Some(Notice::information("Wait for the track changes before saving."));cx.notify();return;}
        if (!finishing_save && self.project_delete.read(cx).is_open()) || self.delete_flight.delete.is_some() { return; }
        // Only an otherwise valid Save can become a deferred intent. A click
        // during an existing load/Save/source operation must not save a later song.
        if self.loading
            || self.saving
            || (!finishing_save && (self.library_import_open || self.lyrics_editor_open))
            || self.import_pending.is_some()
            || self.lyrics_flight.lyrics_editor_pending.is_some()
            || self.source_job.is_some()
            || self.rename_pending.is_some()
            || self.backend.is_none()
            || self.project.is_none()
        {
            return;
        }
        if self.defer_region_save() {cx.notify();return;}
        if self.source_working && (self.lyrics_flight.lyrics_sidebar.is_some()
            || (!finishing_save && self.lyrics_sidebar_download_waiting))
        {
            self.metronome_flight.metronome_save_requested=true;cx.notify();return;
        }
        if self.metronome_flight.metronome.is_some() {
            self.metronome_flight.metronome_save_requested = true;
            cx.notify();
            return;
        }
        if self.stem_export_save_conflicts() {
            self.metronome_flight.metronome_save_requested = true;
            cx.notify();
            return;
        }
        self.commit_track_name(cx);
        if let (Some(backend), Some(project)) = (&self.backend, &self.project) {
            self.metronome_flight.metronome_save_requested = false;
            let seq = self.edit_seq;
            let mix = self.current_mix(project);
            if self.source_working {
                match project_store::update_mix(project.raw.clone(), &mix) {
                    Ok(raw) => self.start_source(
                        source_jobs::Job::Save {
                            dir: project.dir.clone(),
                            custom: mix.custom.clone(),
                            raw,
                            target: self.source_target.clone(),
                            voice_owner: project.voice_song_id.clone(),
                        },
                        cx,
                    ),
                    Err(error) => {
                        let error = error.to_string();
                        self.fail_leaving_save(&error);
                        self.notice = Some(Notice::error(i18n::tv("app.project.saveFailed", &[("error", error)])));
                    }
                }
                return;
            }
            match backend.save(self.native_epoch, seq, project, mix) {
                Ok(()) => self.saving = true,
                Err(error) => {
                    let error = error.to_string();
                    self.fail_leaving_save(&error);
                    self.notice = Some(Notice::error(i18n::tv("app.project.saveFailed", &[("error", error)])));
                }
            }
            cx.notify();
        }
    }
    fn seek_native(&mut self, cx: &mut Context<Self>) {
        if !self.audio_available() { self.playhead.seek_refused(); return; }
        let requested = self.playhead.position();
        if self.loading || self.live_song_blocked() || self.project.is_none() {
            self.playhead.seek_refused();
            return;
        }
        self.transport_flight.count_in_anchor = None;
        let target = requested.clamp(0., self.duration);
        if let Some(backend) = &self.backend {
            match backend.control(self.native_epoch, format!("seek {target}")) {
                Ok(()) => {
                    self.playhead.seek(target);
                    self.playhead.seek_queued(Instant::now());
                    if self.stem_export_open { self.backdrop_clock.seek(self.native_epoch, target); }
                }
                Err(error) => {
                    self.playhead.seek_refused();
                    self.notice = Some(Notice::error(error.to_string()));
                }
            }
        } else {
            self.playhead.seek_refused();
        }
        cx.notify();
    }
    fn sync_lane(&mut self, i: usize, cx: &mut Context<Self>) {
        self.set_lane_mix(i, self.gain[i], self.muted[i], self.solo[i], cx);
    }

    fn set_lane_mix(&mut self, i: usize, gain: u8, muted: bool, solo: bool, cx: &mut Context<Self>) {
        if self.loading || self.audio_recovery.is_some() || self.tracks_audio_failed
            || self.tracks_flight.tracks_pending.is_some() || self.carry_flight.carry.is_some()
            || self.import_pending.is_some() || self.rename_pending.is_some()
            || (self.source_job.is_some() && self.source_split.is_none() && !self.source_saving)
        {
            return;
        }
        if let Some(backend) = &self.backend {
            let Some(lane) = self.project.as_ref()
                .and_then(|project| project.lanes.iter().position(|(slot, _)| *slot == i)) else { return; };
            let command = format!("lane {lane} {} {} {}", f32::from(gain) / 100., u8::from(muted), u8::from(solo));
            if let Err(error) = backend.control(self.native_epoch, command) {
                self.notice = Some(Notice::error(error.to_string()));
                cx.notify();
                return;
            }
            self.edit_seq += 1;
        }
        self.gain[i] = gain;
        self.muted[i] = muted;
        self.solo[i] = solo;
        cx.notify();
    }
    fn mute_native_karaoke_guide(&mut self) -> bool {
        // Source openKaraoke leaves the guide under Carry's schedule when armed.
        if self.carry.enabled || self.muted[0] {
            return true;
        }
        let Some(lane) = self.project.as_ref().filter(|project| project.lane_id(0) == Some("vocals"))
            .and_then(|project| project.lanes.iter().position(|(slot, _)| *slot == 0)) else {
                return true;
            };
        let command = format!("lane {lane} {} 1 {}", self.gain[0] as f32 / 100., u8::from(self.solo[0]));
        if let Some(backend) = &self.backend {
            if let Err(error) = backend.control(self.native_epoch, command) {
                self.notice = Some(Notice::error(error.to_string()));
                return false;
            }
            self.edit_seq += 1;
        } else {
            return false;
        }
        self.muted[0] = true;
        true
    }
    fn native_transport(&mut self, event: transport::TransportEvent, cx: &mut Context<Self>) {
        use transport::TransportEvent::*;
        if matches!(event, Record) { self.toggle_voice_record(cx); return; }
        if let Tempo(value)=event {self.request_tempo(value,cx);return;}
        if let Transpose(value)=event {self.request_transpose(value,cx);return;}
        if matches!(event, StemFiles) {
            // This footer action is source onReveal, distinct from mixer Export.
            if !self.loading {
                if let Some(path) = self.project.as_ref().filter(|project| project.lane_id(0) == Some("vocals"))
                    .and_then(|project| project.lanes.iter().find(|(slot, _)| *slot == 0).map(|(_, path)| path.clone())) {
                    system_ui::reveal_path(cx, &path);
                }
            }
            return;
        }
        if let Volume(value) = event {
            if self.native_command_with_origin(format!("master {value}"), true, cx) {
                self.master_volume = value;
            }
            self.transport.update(cx, |transport, cx| transport.set_native_mix(self.master_volume, cx));
            return;
        }
        if matches!(event, CancelSplit) {
            self.cancel_source(cx);
            return;
        }
        if matches!(event, Play) && let Some(play) = self.publication_play_intent() {
            self.native_command(if play { "pause" } else { "play" }.into(), cx);
            return;
        }
        if self.loading || self.live_song_blocked() || self.project.is_none() {
            if matches!(event, Karaoke) {
                self.transport.update(cx, |transport, cx| transport.set_karaoke(self.karaoke, cx));
            }
            // The refusal itself, countable by the transport legs driver.
            #[cfg(feature="ui-tests")]
            if self.loading && matches!(event, Play) {
                self.loading_play_refusals += 1;
            }
            return;
        }
        if !self.audio_available() { return; }
        match event {
            Record | CancelSplit => unreachable!(),
            Split(mode) => self.split_source(mode, cx),
            Play => {
                let playing=self.transport_flight.native_play.payload().map_or(self.playing,|target|*target);
                if playing && self.cancel_pending_voice_capture() {
                    cx.notify();
                }
                if !playing {
                    if self.region_busy() {self.region.play_requested=!self.region.play_requested;return;}
                    if let Some((start,end))=self.region_target().selection {
                        if self.playhead.position()<start-0.05 || self.playhead.position()>=end-0.05 {
                            self.playhead.seek(start);self.seek_native(cx);
                        }
                    }
                    if self.region_target().selection.is_none()&&transport_timing::play_rewinds_finished_song(self.playhead.transport_completed(),self.playhead.position(),self.duration) {
                        self.playhead.seek(0.);self.seek_native(cx);
                    }
                    if self.metronome.count_in_bars > 0 {
                        self.transport_flight.count_in_anchor = Some(self.playhead.position());
                    }
                }
                self.native_command(if playing { "pause" } else { "play" }.into(), cx);
            }
            Restart => {
                self.playhead.seek(self.restart_cycle.next(self.region_target().selection,self.playing));
                self.seek_native(cx);
            }
            Loop => {
                let target=self.region_target();
                if self.rate_busy() {
                    self.transport_flight.queued_loop.toggle(target);
                } else {
                    self.request_region(region_gesture::Target{looping:!target.looping,..target},cx);
                }
            }
            Volume(_) => unreachable!(),
            Karaoke => {
                if !self.karaoke && !self.mute_native_karaoke_guide() {
                    self.transport.update(cx, |transport, cx| transport.set_karaoke(self.karaoke, cx));
                    cx.notify();
                    return;
                }
                self.karaoke = !self.karaoke;
                self.remember_karaoke(self.karaoke,cx);
                self.prepare_karaoke_lyrics(cx);
                self.transport
                    .update(cx, |transport, cx| transport.set_karaoke(self.karaoke, cx));
            }
            Transpose(_) | Tempo(_) => unreachable!(),
            _ => self.notice = Some(Notice::information("This control is not available in this version yet.")),
        }
        cx.notify();
    }
    fn zoom_by(&mut self, factor: f32, cx: &mut Context<Self>) {
        self.timeline_input(timeline_viewport::Input::Zoom{factor:factor as f64,anchor_fraction:None},cx);
    }

    fn toggle(&mut self, cx: &mut Context<Self>) {
        if self.playhead.position() >= self.duration {
            self.playhead.seek(0.);
        }
        if self.backend.is_some() {
            self.native_transport(transport::TransportEvent::Play, cx);
            return;
        }
        self.playing = !self.playing;
        self.last = Instant::now();
        cx.notify();
    }
    fn lyric_countdown_cue(&self,playing:bool)->Option<lyrics_countdown::Cue> {
        let position=self.display_position()+0.15;
        let next=self.lyric_document.lines.partition_point(|line|line.start<=position);
        let start=self.lyric_document.lines.get(next)?.start;
        lyrics_countdown::at_target(next,start,next.checked_sub(1).map(|i|self.lyric_document.lines[i].end),position,playing)
    }
    fn lyric_countdown_preload(&self)->Option<lyrics_countdown::Cue> {
        let position=self.display_position()+0.15;
        let next=self.lyric_document.lines.partition_point(|line|line.start<=position);
        let start=self.lyric_document.lines.get(next)?.start;
        let previous_end=next.checked_sub(1).map(|i|self.lyric_document.lines[i].end);
        // Prepare a gap's first label before the previous line ends. This is
        // only an asset key: the visible cue still uses the exact source policy.
        let at=previous_end.map_or(position,|end|position.max(end));
        lyrics_countdown::at_target(next,start,previous_end,at,true)
            .or_else(||(if next==0{start>=1.2}else{start-previous_end.unwrap_or(0.)>=3.})
                .then_some(lyrics_countdown::Cue{line:next,kind:lyrics_countdown::Kind::Dots(3)}))
    }
    #[cfg(feature="ui-tests")]
    fn lyric_countdown_review_state(&self)->serde_json::Value {
        let clock=self.lyric_countdown_clock.borrow();
        let cue=clock.current().map(|(cue,level)|serde_json::json!({"line":cue.line,
            "kind":if matches!(cue.kind,lyrics_countdown::Kind::Seconds(_)){"seconds"}else{"dots"},
            "count":match cue.kind{lyrics_countdown::Kind::Seconds(n)=>n,lyrics_countdown::Kind::Dots(n)=>n as u32},
            "text":cue.kind.text(),"pulseLevel":if cfg!(target_os="windows"){0}else{level}}));
        serde_json::json!({"cue":cue,"bounds":clock.bounds,"spriteReady":clock.sprite_ready,
            "position":self.playhead.position(),"anticipatedPosition":self.playhead.position()+0.15,"playing":self.playing,"karaoke":self.karaoke,
            "windowsFrozenPulse":cfg!(target_os="windows")})
    }
    fn lyrics(&self, cx: &mut Context<Self>) -> AnyElement {
        if self.lyric_document.lines.is_empty() {
            self.lyric_countdown_clock.borrow_mut().clear();
            self.lyric_horizontal.set(false);
            self.lyric_scroll_geometry.set(Default::default());
            self.lyric_scroll_handle.set_offset(point(px(0.), self.lyric_scroll_handle.offset().y));
            let message = self
                .project
                .as_ref()
                .and_then(|p| p.lyrics_error.clone())
                .map(|e| format!("Could not load saved lyrics: {e}"))
                .unwrap_or_else(|| "No synced lyrics in this project.".into());
            return div()
                .flex_1()
                .p(px(22.))
                .text_size(px(13.))
                .text_color(rgb(DIM))
                .child(message)
                .into_any_element();
        }
        let position = self.display_position() + 0.15;
        let document = self.lyric_document.clone();
        let active = document.active(position);
        let line_started = position >= document.lines[0].start;
        let native_glows = self.native_glows.clone();
        let suspended = self.notice.is_some()
            || self.engine_setup.read(cx).is_open()
            || self.whats_new.read(cx).is_open()
            || self.quick_start.read(cx).is_open()
            || matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models);
        let countdown_clock=self.lyric_countdown_clock.clone();
        let countdown_suspended=suspended||self.modal_was_open;
        let countdown=countdown_clock.borrow_mut().observe(self.lyric_countdown_cue(self.playing),Instant::now(),countdown_suspended,self.native_epoch);
        let countdown_line=countdown.map(|(cue,_)|cue.line);
        let countdown_preload=if countdown_suspended{countdown.map(|(cue,_)|cue)}else{self.lyric_countdown_preload()};
        let glow_textures = self.glow_textures.clone();
        let glow_bands = self.glow_bands.clone();
        let stats = self.frame_stats.clone();
        let profile = gated_env!("SINGZ_GPUI_PROFILE").is_some()
            || gated_env!("SINGZ_GPUI_OFFSCREEN_BENCHMARK").is_some();
        let inject_alloc = gated_env!("SINGZ_C72_INJECT_ALLOC").is_some();
        let shapes = self.shape_cache.clone();
        let layouts = self.layout_cache.clone();
        let scrolling = self.lyric_scroll.clone();
        let scroll_active = self.lyric_scroll_active.clone();
        let scroll_target = self.lyric_scroll_target.clone();
        let centering = self.lyric_centering.clone();
        let carry_mask=self.carry_paint_mask();
        let active_line = self.lyric_active.clone();
        let extent = self.lyric_extent.clone();
        let ai_note_top=self.lyric_ai_note_top.clone();
        let ai_note_height = self.lyric_ai_note_height.clone();
        let show_ai_note=self.backend.is_some()&&self.lyrics_sidebar.read(cx).is_whisper();
        let view_height = self.lyric_view_height.clone();
        let scroll_handle = self.lyric_scroll_handle.clone();
        let horizontal = self.lyric_horizontal.get();
        let horizontal_state = self.lyric_horizontal.clone();
        let horizontal_geometry = self.lyric_scroll_geometry.clone();
        let owner = cx.entity().downgrade();
        let layout = self.lyric_hits.clone();
        let hits = layout.clone();
        let hover_hits = hits.clone();
        let hovered = self.lyric_hovered.filter(|_| !suspended && !self.lyrics_editor_open);
        let hover_motion = self.lyric_hover_motion.clone();
        let active_motion = self.lyric_active_motion.clone();
        let press_hits = hits.clone();
        div()
            .id("lyrics-body")
            .when(hovered.is_some(), |d| a11y::hint(d, i18n::t("lyrics.panel.lines.jumpHere")))
            .on_mouse_move(cx.listener(move |this, event: &MouseMoveEvent, _, cx| {
                if this.lyric_pressed.is_some_and(|(_, press)| {
                    (event.position.x - press.x).abs() > px(4.)
                        || (event.position.y - press.y).abs() > px(4.)
                }) {
                    this.lyric_pressed = None;
                }
                let over_line = hover_hits.borrow().iter()
                    .find(|(_, bounds)| bounds.contains(&event.position)).map(|(row, _)| *row);
                if this.lyric_hovered != over_line {
                    this.lyric_hovered = over_line;
                    cx.notify();
                }
            }))
            .on_hover(cx.listener(|this, inside: &bool, _, cx| {
                // GPUI also reports "left" for the first move after a press, so the press itself
                // ends only by distance above or by the click.
                if !inside && this.lyric_hovered.take().is_some() {
                    cx.notify();
                }
            }))
            .relative()
            .flex_1()
            .min_h_0()
            .overflow_hidden()
            .when(hovered.is_some(), |d| d.cursor_pointer())
            .on_scroll(cx.listener(|this, event: &ScrollEvent, _, cx| {
                this.lyric_pressed = None;
                let mut delta = match event.delta {
                    ScrollDelta::Pixels(point) => point,
                    ScrollDelta::Lines(point) => point.map(|value| px(value * 25.375)),
                };
                if event.modifiers.shift && delta.x == px(0.) {
                    delta = point(delta.y, px(0.));
                }
                let max = (this.lyric_extent.get() - this.lyric_view_height.get()).max(0.);
                let offset = (this.lyric_scroll.get() - f32::from(delta.y)).clamp(0., max);
                let x = px(this.lyric_scroll_geometry.get().clamp_offset(
                    f32::from(this.lyric_scroll_handle.offset().x + delta.x),
                ));
                this.lyric_scroll.set(offset);
                this.lyric_scroll_target.set(offset);
                this.lyric_centering.set(None);
                this.lyric_scroll_handle.set_offset(point(x, px(-offset)));
                this.lyric_scroll_active.set(false);
                cx.notify();
                cx.stop_propagation();
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, e: &MouseDownEvent, _, _| {
                this.lyric_pressed = press_hits.borrow().iter()
                    .find(|(_, bounds)| bounds.contains(&e.position))
                    .map(|(index, _)| (*index, e.position));
            }))
            .on_click(cx.listener(move |this, e: &ClickEvent, _, cx| {
                let Some((index, _)) = this.lyric_pressed.take() else { return };
                if e.standard_click() && hits.borrow().iter().any(|(row, bounds)| {
                    *row == index && bounds.contains(&e.position())
                }) {
                    this.playhead.seek(this.lyric_document.start(index).clamp(0., this.duration));
                    this.seek_native(cx);
                    cx.notify();
                }
            }))
            .child(
                div()
                    .id("lyrics-scroll-extent")
                    .absolute()
                    .top_0()
                    .left_0()
                    .right(px(10.))
                    .bottom(px(if horizontal { 10. } else { 0. }))
                    // The parent owns wheel deltas. Track geometry without
                    // GPUI applying the same bubbling wheel event a second time.
                    .overflow_hidden()
                    .track_scroll(&self.lyric_scroll_handle)
                    .child(div().h(px(self.lyric_extent.get()))
                        .w(px(self.lyric_scroll_geometry.get().content_width))),
            )
            .child(
                canvas(
                    |b, _, _| b,
                    move |_, b, w, cx| alloc_probe::scope_text(|| {
                        // Negative control for the allocation probe (ui-tests builds only).
                        if inject_alloc { std::hint::black_box(Box::new(0_u64)); }
                        let _timer = profile.then(|| PaintTimer {
                            start: Instant::now(),
                            stats: stats.clone(),
                        });
                        let mut cache = shapes.borrow_mut();
                        // Warm the next numeric caption while paused too.
                        // UIKit prepares masks off-thread; the
                        // prepared sprites are retained in `cache`, so a steady
                        // frame neither formats a caption nor builds UIKit's key.
                        if let Some(cue) = countdown_preload
                            && let lyrics_countdown::Kind::Seconds(seconds) = cue.kind
                        {
                            let _ = cache.countdown_sprite(&cue.kind.text(), 1., w, cx);
                            if seconds > 4 {
                                let _ = cache.countdown_sprite(&lyrics_countdown::Kind::Seconds(seconds - 1).text(), 1., w, cx);
                            }
                        }
                        let mut cached_layout = layouts.borrow_mut();
                        let width_key = f32::from(b.size.width).round() as i32;
                        if cached_layout.as_ref().map(|entry| entry.0) != Some(width_key) {
                            let space = f32::from(cache.shape(" ", rgb(TEXT).into(), 1., w).width);
                            let available = f32::from(b.size.width) - 40.;
                            let mut lines = Vec::new();
                            let mut top = 18.;
                            for lyric_line in &document.lines {
                                let mut x = 0.;
                                let mut row = 0.;
                                let mut words = Vec::new();
                                for word in &lyric_line.words {
                                    let text = word.text.as_str();
                                    let width =
                                        f32::from(cache.shape(text, rgb(TEXT).into(), 1., w).width);
                                    if x > 0. && x + width > available {
                                        x = 0.;
                                        row += 1.;
                                    }
                                    words.push((text.to_owned(), x, row * 25.375, width));
                                    x += width + space;
                                }
                                let height = (row + 1.) * 25.375 + 14.;
                                lines.push((top, height, words));
                                top += height;
                            }
                            *cached_layout = Some((width_key, lines));
                        }
                        let lines = &cached_layout.as_ref().unwrap().1;
                        let base_metrics = cache.shape(" ", rgb(TEXT).into(), 1., w);
                        let base_baseline =
                            w.text_baseline(base_metrics.ascent, base_metrics.descent, px(25.375));
                        let (active_top, active_height, _) = &lines[active];
                        let active_top=active_top+if countdown_line.is_some_and(|line|line<active){lyrics_countdown::CUE_HEIGHT}else{0.};
                        let active_height=active_height+if countdown_line==Some(active){lyrics_countdown::CUE_HEIGHT}else{0.};
                        let now = Instant::now();
                        let reduced_motion = cx.reduce_motion() || suspended;
                        let mut hover = hover_motion.get();
                        let hover_progress = hover.sample(hovered, now, 0.15, reduced_motion);
                        hover_motion.set(hover);
                        let mut activation = active_motion.get();
                        let activation_progress = activation.sample(line_started.then_some(active), now, 0.25, reduced_motion);
                        active_motion.set(activation);
                        let scale_for = |row| 1. + 0.03 * activation.level(row, activation_progress);
                        // Measure the same shaped rows and active paragraph transform
                        // used below; the scroll extent must include offscreen long words.
                        let mut geometry = lyric_scroll_geometry::Geometry::new(f32::from(b.size.width));
                        for (i, (_, _, words)) in lines.iter().enumerate() {
                            let scale = scale_for(i);
                            geometry.add_paragraph(scale, words.iter().map(|(_, x, _, width)| (*x, *width)));
                        }
                        let geometry_changed = horizontal_geometry.replace(geometry) != geometry;
                        let horizontal_changed = horizontal_state.replace(geometry.overflows()) != geometry.overflows();
                        let old_offset = scroll_handle.offset();
                        scroll_handle.set_offset(point(px(geometry.clamp_offset(f32::from(old_offset.x))), old_offset.y));
                        if geometry_changed || horizontal_changed {
                            let owner = owner.clone();
                            w.on_next_frame(move |_, cx| {
                                let _ = owner.update(cx, |_, cx| cx.notify());
                            });
                        }
                        let rows_end = lines.last().map_or(0., |(top, height, _)| top + height)
                            + if countdown.is_some() { lyrics_countdown::CUE_HEIGHT } else { 0. };
                        let note_top = if show_ai_note { rows_end } else { -1. };
                        let note_changed = ai_note_top.replace(note_top) != note_top;
                        let note_height = if show_ai_note { ai_note_height.get() } else { 0. };
                        let content_height = rows_end + note_height + f32::from(w.viewport_size().height) * 0.4;
                        if (extent.replace(content_height) - content_height).abs() > 0.5 || note_changed {
                            let owner = owner.clone();
                            w.on_next_frame(move |_, cx| {
                                let _ = owner.update(cx, |_, cx| cx.notify());
                            });
                        }
                        view_height.set(f32::from(b.size.height));
                        let mut previous = scrolling.get();
                        let external_offset = -f32::from(scroll_handle.offset().y);
                        if (external_offset - previous).abs() > 0.5 {
                            previous = external_offset;
                            scroll_target.set(external_offset);
                            centering.set(None);
                        }
                        if active_line.replace(active) != active {
                            let target = (active_top + active_height / 2.
                                - f32::from(b.size.height) / 2.)
                                .max(0.);
                            scroll_target
                                .set((target * w.scale_factor()).round() / w.scale_factor());
                        }
                        let target = scroll_target
                            .get()
                            .min((extent.get() - f32::from(b.size.height)).max(0.));
                        let (offset, animating) = if (target - previous).abs() > 0.2 && !cx.reduce_motion() {
                            let motion = centering.get().filter(|motion| motion.to == target)
                                .unwrap_or_else(|| lyrics_view::Centering::new(previous, target, now));
                            let (offset, animating) = motion.at(now);
                            centering.set(animating.then_some(motion));
                            (offset, animating)
                        } else {
                            centering.set(None);
                            (target, false)
                        };
                        scroll_active.set(animating);
                        if (animating || hover_progress < 1. || activation_progress < 1.) && !suspended {
                            alloc_probe::exempt_animation(|| w.request_animation_frame());
                        }
                        scrolling.set(offset);
                        scroll_handle.set_offset(point(scroll_handle.offset().x, px(-offset)));
                        layout.borrow_mut().clear();
                        w.with_content_mask(Some(ContentMask { bounds: b }), |w| {
                            for (i, (top, height, words)) in lines.iter().enumerate() {
                                let before=if countdown_line.is_some_and(|line|line<i){lyrics_countdown::CUE_HEIGHT}else{0.};
                                let cue_height=if countdown_line==Some(i){lyrics_countdown::CUE_HEIGHT}else{0.};
                                let y = b.origin.y + px(top + before - offset);
                                layout.borrow_mut().push((
                                    i,
                                    Bounds::new(
                                        point(b.origin.x, y),
                                        size(b.size.width, px(*height+cue_height)),
                                    ),
                                ));
                                if f32::from(y - b.origin.y) + height + cue_height < 0. || y > b.bottom() {
                                    continue;
                                }
                                let scale = scale_for(i);
                                let hover_alpha = hover.level(i, hover_progress) * 0.04;
                                if hover_alpha > 0. {
                                    let height = *height + cue_height;
                                    let row = Bounds::new(
                                        point(b.left() + scroll_handle.offset().x + px(6.), y - px(height * (scale - 1.) / 2.)),
                                        size((b.size.width - px(12.)) * scale, px(height * scale)),
                                    );
                                    w.paint_quad(quad(row, px(10.), rgb(0xfff0d6).alpha(hover_alpha),
                                        px(0.), transparent_black(), BorderStyle::Solid));
                                }
                                if carry_mask.as_ref().is_some_and(|mask|mask.get(i)==Some(&true)) {
                                    let bounds=Bounds::new(point(b.left()+scroll_handle.offset().x+px(6.),y),size(b.size.width-px(12.),px(*height+cue_height)));
                                    w.paint_quad(fill(bounds,rgba(if i==active&&line_started{0xffa02821}else{0xffa0280d})));
                                    w.paint_quad(fill(Bounds::new(bounds.origin,size(px(3.),bounds.size.height)),rgba(if i==active&&line_started{0xffa028ff}else{0xffa02873})));
                                }
                                if let Some((cue,level))=countdown.filter(|(cue,_)|cue.line==i) {
                                    let origin=point(b.left()+scroll_handle.offset().x+px(20.),y+px(7.));
                                    let level = if cfg!(target_os = "windows") { 0 } else { level };
                                    let ready = match cue.kind {
                                        lyrics_countdown::Kind::Dots(count) => {
                                            lyrics_countdown::paint_dots(w, origin, count, level);
                                            true
                                        }
                                        lyrics_countdown::Kind::Seconds(_) => cache.countdown_sprite(&cue.kind.text(), 1., w, cx)
                                            .is_some_and(|sprite| singz_uikit::paint_lyric_countdown(sprite, origin, level, w)),
                                    };
                                    {let mut clock=countdown_clock.borrow_mut();clock.bounds=Some((f32::from(origin.x),f32::from(origin.y),f32::from(b.size.width)-40.,11.));clock.sprite_ready=ready;}
                                    if ready {lyrics_view::note_countdown_paint();}
                                    if !countdown_suspended&&!cfg!(target_os="windows"){alloc_probe::exempt_animation(||w.request_animation_frame());}
                                }
                                let y=y+px(cue_height);
                                let raster_scale = if scale >= 1.015 { 1.03 } else { 1. };
                                let baseline_adjustment = if scale != 1. {
                                    let metrics = cache.shape(" ", rgb(TEXT).into(), raster_scale, w);
                                    base_baseline * scale
                                        - w.text_baseline(
                                            metrics.ascent,
                                            metrics.descent,
                                            px(25.375 * scale),
                                        )
                                } else {
                                    px(0.)
                                };
                                let color = rgb(if i == active && line_started {
                                    TEXT
                                } else if i < active {
                                    DIM
                                } else {
                                    FAINT
                                });
                                for (j, (text, x, row, width)) in words.iter().enumerate() {
                                    let origin = point(
                                        b.origin.x
                                            + scroll_handle.offset().x
                                            + px(6. + (14. + x) * scale),
                                        y + px((7. + row) * scale - height * (scale - 1.) / 2.)
                                            + baseline_adjustment,
                                    );
                                    // CSS applies the fixed 14px text shadow to the active word only.
                                    // GPUI caches this filtered outline in its sprite atlas; no blur runs per frame.
                                    let timing = &document.lines[i].words[j];
                                    let word_start = timing.start;
                                    let word_end = timing.end;
                                    let native_bands = if i == active && line_started
                                        && position >= word_start
                                        && position < word_end
                                    {
                                        document.masks.get(text).map(|mask| {
                                            cache.glow_bands(text, || native_glows.borrow_mut().get(text, mask))
                                        })
                                    } else {
                                        None
                                    };
                                    if i == active && line_started && position >= word_start && position < word_end
                                    {
                                        if let Some(texture) = native_bands
                                            .as_deref()
                                            .and_then(|b| b.last())
                                            .or_else(|| glow_textures.get(text.as_str()))
                                        {
                                            let bounds = Bounds::new(
                                                origin - point(px(21.), px(21.)),
                                                size(
                                                    px(width * scale + 42.),
                                                    px(25.375 * scale + 42.),
                                                ),
                                            );
                                            let _ = w.paint_image(
                                                bounds,
                                                bounds,
                                                Corners::default(),
                                                texture.clone(),
                                                0,
                                                false,
                                            );
                                        }
                                    }
                                    if i != active || !line_started {
                                        let line = cache.shape(text, color.into(), raster_scale, w);
                                        lyrics_view::paint_word(&line, color.into(), origin, scale, raster_scale, w, cx);
                                        continue;
                                    }
                                    let p = (timing.sweep_progress(position) * 200.).round() / 200.;
                                    let dpr = w.scale_factor();
                                    // Snap the transformed line's paint offset separately from
                                    // its local baseline, as Blink does for vector text. Word
                                    // advances retain their fractional positions inside the line.
                                    let metrics = cache.shape(" ", color.into(), raster_scale, w);
                                    let line_left = b.left() + scroll_handle.offset().x + px(6.);
                                    let local_baseline =
                                        px((7. + row) * scale - height * (scale - 1.) / 2.)
                                            + base_baseline * scale;
                                    let paint_origin = point(
                                        px((f32::from(line_left) * dpr).round() / dpr)
                                            + px((14. + x) * scale),
                                        px((f32::from(y) * dpr).round() / dpr)
                                            + px((f32::from(local_baseline) * dpr).round() / dpr)
                                            - w.text_baseline(
                                                metrics.ascent,
                                                metrics.descent,
                                                px(25.375 * scale),
                                            ),
                                    );
                                    let feather = 17.5 * 0.4 * scale;
                                    let edge = p * (width * scale + 2. * feather) - feather;
                                    // Approved native paint: readable base, amber feather, then
                                    // a continuous bright core and cached halo. Preserve these
                                    // alpha layers; Electron's flatter paint is not this baseline.
                                    let base = cache.shape(text, color.into(), raster_scale, w);
                                    lyrics_view::paint_word(&base, color.into(), paint_origin, scale, raster_scale, w, cx);
                                    let amber_color = rgb(ACCENT).into();
                                    let amber = cache.shape(text, amber_color, raster_scale, w);
                                    let solid = (edge - feather).clamp(0., width * scale);
                                    if solid > 0. {
                                        w.with_content_mask(
                                            Some(ContentMask {
                                                bounds: Bounds::new(
                                                    point(paint_origin.x, b.top()),
                                                    size(px(solid), b.size.height),
                                                ),
                                            }),
                                            |w| {
                                                lyrics_view::paint_word(&amber, amber_color, paint_origin, scale, raster_scale, w, cx);
                                            },
                                        );
                                    }
                                    for slice in 0..12 {
                                        let left = (edge - feather
                                            + slice as f32 * 2. * feather / 12.)
                                            .max(0.);
                                        let right = (edge - feather
                                            + (slice + 1) as f32 * 2. * feather / 12.)
                                            .min(width * scale);
                                        if right <= left {
                                            continue;
                                        }
                                        let alpha = 1. - (slice as f32 + 0.5) / 12.;
                                        let ink_color = rgb(ACCENT).alpha(alpha).into();
                                        let ink = cache.shape(text, ink_color, raster_scale, w);
                                        w.with_content_mask(
                                            Some(ContentMask {
                                                bounds: Bounds::new(
                                                    point(paint_origin.x + px(left), b.top()),
                                                    size(px(right - left), b.size.height),
                                                ),
                                            }),
                                            |w| {
                                                lyrics_view::paint_word(&ink, ink_color, paint_origin, scale, raster_scale, w, cx);
                                            },
                                        );
                                    }
                                    // 18px feathered band moves through glyphs, never selects a letter.
                                    if position >= word_start && position < word_end && p > 0. {
                                        lyrics_view::note_advancing_word();
                                        let pen = p * width * scale;
                                        let light_width = 18.;
                                        let texture_bounds = Bounds::new(
                                            paint_origin - point(px(21.), px(21.)),
                                            size(px(width * scale + 42.), px(25.375 * scale + 42.)),
                                        );
                                        for slice in 0..12 {
                                            let u = (slice as f32 + 0.5) / 12.;
                                            let intensity = (1. - (u * 2. - 1.).abs()).powf(1.5);
                                            let left = pen - light_width / 2.
                                                + slice as f32 * light_width / 12.;
                                            let clip = Bounds::new(
                                                point(paint_origin.x + px(left), b.top()),
                                                size(px(light_width / 12.), b.size.height),
                                            );
                                            w.with_content_mask(
                                                Some(ContentMask { bounds: clip }),
                                                |w| {
                                                    if let Some(bands) = native_bands
                                                        .as_deref()
                                                        .or_else(|| glow_bands.get(text.as_str()))
                                                    {
                                                        let index =
                                                            (intensity * 8.).ceil().clamp(1., 8.)
                                                                as usize
                                                                - 1;
                                                        if w.paint_image(
                                                            texture_bounds,
                                                            texture_bounds,
                                                            Corners::default(),
                                                            bands[index].clone(),
                                                            0,
                                                            false,
                                                        )
                                                        .is_ok()
                                                        {
                                                            lyrics_view::note_glow_draw();
                                                            stats
                                                                .borrow_mut()
                                                                .advancing_glow_draws += 1;
                                                        }
                                                    }
                                                    let light = rgb(0xffdf9c).alpha(intensity).into();
                                                    let leading = cache.shape(text, light, raster_scale, w);
                                                    lyrics_view::paint_word(&leading, light, paint_origin, scale, raster_scale, w, cx);
                                                },
                                            );
                                        }
                                    }
                                }
                            }
                        });
                    }),
                )
                .absolute()
                .top_0()
                .left_0()
                .right(px(10.))
                .bottom(px(if horizontal { 10. } else { 0. })),
            )
            .when(show_ai_note&&self.lyric_ai_note_top.get()>=0.,|body|body.child(
                lyrics_sidebar::whisper_note()
                    .absolute().left(px(6.)).right(px(16.))
                    .top(px(self.lyric_ai_note_top.get()-self.lyric_scroll.get()))
                    .child({
                        let height = self.lyric_ai_note_height.clone();
                        canvas(move |b, _, _| height.set(f32::from(b.size.height)), |_, _, _, _| {})
                            .absolute().inset_0()
                    })
                    .child(a11y::button(singz_uikit::lyrics_sidebar_link("lyrics-ai-fix", i18n::t("lyrics.panel.whisperNote.fix"), true),
                        i18n::t("lyrics.panel.whisperNote.fix"))
                        .focusable().tab_index(0)
                        .on_mouse_down(MouseButton::Left,|_,_,cx|cx.stop_propagation())
                        .on_key_down(cx.listener(|this, event: &KeyDownEvent, w, cx| {
                            if matches!(event.keystroke.key.as_str(), "enter" | "space") {
                                this.open_lyrics_editor(w, cx);
                                cx.stop_propagation();
                            }
                        }))
                        .on_click(cx.listener(|this,_,w,cx|this.open_lyrics_editor(w,cx))))
            ))
            .child(
                div()
                    .absolute()
                    .top_0()
                    .right_0()
                    .bottom(px(if horizontal { 10. } else { 0. }))
                    .w(px(10.))
                    .child(singz_uikit::production_scrollbar(&self.lyric_scroll_handle)),
            )
            .when(horizontal, |body| {
                body.child(
                    div()
                        .absolute()
                        .left_0()
                        .right(px(10.))
                        .bottom_0()
                        .h(px(10.))
                        .child(singz_uikit::production_scrollbar_horizontal(
                            &self.lyric_scroll_handle,
                        )),
                )
                .child(
                    div()
                        .absolute()
                        .right_0()
                        .bottom_0()
                        .size(px(10.))
                        .bg(rgb(0xffffff)),
                )
            })
            .into_any_element()
    }
    fn lane(&self, i: usize, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let color=self.lane_color(i);
        let lane_spec=self.project.as_ref().and_then(|p|p.lane_specs.iter().find(|s|s.slot==i));
        let custom=lane_spec.is_some_and(|s|s.custom);
        let editing=lane_spec.is_some_and(|s|self.track_rename.as_ref().is_some_and(|(epoch,id)|*epoch==self.native_epoch&&*id==s.id));
        let label=self.lane_label(i);
        let lane_name=label.to_string();
        let your_turn = lane_spec.is_some_and(|lane| self.lane_is_ducked(&lane.id));
        let grid = self.paint_beats.clone().filter(|_| self.metronome.grid);
        let beat_cache = self.beat_cache.clone();
        let position = self.display_position();
        let duration = self.duration;
        let view_start = self.view_start;
        let view_end = self.view_end;
        let fade = self.fade[i];
        let waveform_owner = cx.entity().downgrade();
        let ordinal=self.project.as_ref().and_then(|p|p.lanes.iter().position(|(slot,_)|*slot==i)).unwrap_or(i);
        let lane_count = self.project.as_ref().map_or(tracks::BUILTIN_SLOTS, |p| p.lanes.len());
        let dense = lane_count >= 6;
        let track_editable = self.source_publication_failure().is_none();
        let elapsed=lane_spec.and_then(|lane|self.lane_entered.get(&lane.id)).unwrap_or(&self.started).elapsed().as_secs_f32();
        let entrance = |delay: f32| {
            let phase = ((elapsed - ordinal as f32 * 0.07 - delay) / 0.55).clamp(0., 1.);
            if cx.reduce_motion() { 1. }
            else if phase == 0. || phase == 1. { phase }
            else { library::cubic_bezier(phase, 0.2, 0.7, 0.2, 1.) }
        };
        let controls_enter = entrance(0.);
        let enter = entrance(0.04);
        let geometry = Rc::new(Cell::new(None::<Bounds<Pixels>>));
        let hit = geometry.clone();
        let gain = self.gain[i] as f32 / 100.;
        div()
            .flex()
            .flex_1()
            .min_h(px(if dense { 48. } else { 64. }))
            .child(
                div()
                    .relative().top(px((1. - controls_enter) * 10.)).opacity(controls_enter)
                    .border_b_1().border_color(rgba(0xfff0d614))
                    .w(px(timeline_host::LANE_CONTROLS_WIDTH))
                    .flex_shrink_0()
                    .pl(px(14.))
                    .pr(px(18.))
                    .flex()
                    .flex_col()
                    .justify_center()
                    .gap(px(if dense { 2. } else { 9. }))
                    .when(
                        i == self
                            .project
                            .as_ref()
                            .and_then(|p| p.lanes.first().map(|(i, _)| *i))
                            .unwrap_or(0),
                        |d| self.quick_start.read(cx).anchors.track(d, "stems"),
                    )
                    .child(
                        div().id(("lane-title",i))
                            .flex()
                            .items_center()
                            .gap(px(9.))
                            .group("custom-track-title")
                            .when(custom,|row|self.track_probe(format!("title-{i}"),row))
                            .when(custom,|row|row.tab_group())
                            .child(
                                div()
                                    .size(px(9.))
                                    .rounded_full()
                                    .bg(rgb(color).alpha(if fade < 0.5 { 0.4 } else { 1. }))
                                    .shadow(if fade < 0.5 {
                                        vec![]
                                    } else {
                                        vec![glow(color, 0.7, 10.)]
                                    }),
                            )
                            .when(editing,|row|row.child(singz_uikit::track_name_input(&self.track_name_input,color).accessibility_id("track-name").aria_label(i18n::tv("player.lane.nameOf", &[("track", lane_name.clone())]))))
                            .when(!editing,|row| {
                                let color = if fade > 0.5 { TEXT } else { FAINT };
                                row.child(if custom {
                                    custom_tracks_host::custom_track_name(i, label, color)
                                        .when(track_editable, |name| name.on_click(cx.listener(move|this,event:&ClickEvent,w,cx|{
                                            if event.click_count()==2{this.begin_track_name(i,w,cx);}
                                        })))
                                } else {
                                    singz_uikit::track_name_label(("lane-name", i), label, color)
                                })
                            })
                            .when(your_turn && !editing, |row| row.child(
                                a11y::text_region(("lane-your-turn", i), i18n::t("player.lane.yourTurn"))
                                    .ml(px(8.)).px(px(8.)).py(px(2.)).rounded_full()
                                    .text_size(px(10.)).font_family(singz_uikit::tokens::DISPLAY_700)
                                    .text_color(rgb(0x12100d)).bg(rgb(color)).whitespace_nowrap()
                                    .child(i18n::t("player.lane.yourTurn"))
                            ))
                            .when(custom&&!editing,|row|row
                                .child(self.track_probe(format!("edit-{i}"),singz_uikit::track_action(("lane-edit",i),"✎",false)
                                        .role(gpui_kit::accesskit::Role::Button).aria_label(i18n::tv("player.lane.rename",&[("track",lane_name.clone())])))
                                    .when(track_editable, |button| button.track_focus(&self.track_action_focus[i][0]).tab_index(0)
                                        .on_key_down(cx.listener(move|this,event:&KeyDownEvent,w,cx|{
                                            if matches!(event.keystroke.key.as_str(),"enter"|"space"){this.begin_track_name(i,w,cx);cx.stop_propagation();}
                                        }))
                                        .on_click(cx.listener(move|this,_,w,cx|this.begin_track_name(i,w,cx))))
                                    .when(!track_editable, |button| singz_uikit::disabled_control(singz_uikit::audio_control(button, false), false)))
                                .child(self.track_probe(format!("remove-{i}"),singz_uikit::track_action(("lane-remove",i),"✕",true)
                                        .role(gpui_kit::accesskit::Role::Button).aria_label(i18n::tv("player.lane.remove",&[("track",lane_name.clone())])))
                                    .when(track_editable, |button| button.track_focus(&self.track_action_focus[i][1]).tab_index(1)
                                        .on_key_down(cx.listener(move|this,event:&KeyDownEvent,_,cx|{
                                            if matches!(event.keystroke.key.as_str(),"enter"|"space"){this.remove_custom_track(i,cx);cx.stop_propagation();}
                                        }))
                                        .on_click(cx.listener(move|this,_,_,cx|this.remove_custom_track(i,cx))))
                                    .when(!track_editable, |button| singz_uikit::disabled_control(singz_uikit::audio_control(button, false), false))))
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(6.))
                            .items_center()
                            .child(
                                self.track_probe(format!("mute-{i}"),singz_uikit::stem_chip_with_focus(("m", i), "M", self.muted[i], color, self.track_mix_focus[i][0].clone(), {
                                    let entity=cx.entity().downgrade();
                                    move |_,cx| {let _=entity.update(cx,|this,cx| {
                                        this.set_lane_mix(i, this.gain[i], !this.muted[i], this.solo[i], cx);
                                    });}
                                })),
                            )
                            .when(lane_count > 1, |row| row.child(
                                self.track_probe(format!("solo-{i}"),singz_uikit::stem_chip_with_focus(("s", i), "S", self.solo[i], ACCENT, self.track_mix_focus[i][1].clone(), {
                                    let entity=cx.entity().downgrade();
                                    move |_,cx| {let _=entity.update(cx,|this,cx| {
                                        this.set_lane_mix(i, this.gain[i], this.muted[i], !this.solo[i], cx);
                                    });}
                                })),
                            ))
                            .child(self.track_probe(format!("gain-{i}"),singz_uikit::stem_volume_with_focus(("gain", i), gain, color, self.track_gain_focus[i].clone(), {
                                let entity = cx.entity().downgrade();
                                move |value, _, cx| {
                                    let _ = entity.update(cx, |this, cx| {
                                        this.set_lane_mix(i, (value * 100.).round() as u8, this.muted[i], this.solo[i], cx);
                                    });
                                }
                            }).child(shell_motion::slider_focus_ring(self.track_gain_focus[i].clone(), 0., 0.))).capture_key_down(cx.listener(move |this, event: &KeyDownEvent, window, cx| {
                                if !this.track_gain_focus[i].is_focused(window) {
                                    return;
                                }
                                let step = match event.keystroke.key.as_str() {
                                    "pageup" => 10,
                                    "pagedown" => -10,
                                    _ => return,
                                };
                                let next = (i16::from(this.gain[i]) + step).clamp(0, 100) as u8;
                                if this.gain[i] != next {
                                    this.set_lane_mix(i, next, this.muted[i], this.solo[i], cx);
                                }
                                window.prevent_default();
                                cx.stop_propagation();
                            }))),
                    ),
            )
            .child(
                div()
                    .id(("wave", i))
                    .opacity(enter * if your_turn { 0.35 } else { 1. })
                    .border_b_1().border_color(rgba(0xfff0d614))
                    .on_scroll(cx.listener(|this,event:&ScrollEvent,window,cx| {if let Some(bounds)=this.region.bounds.get(){this.timeline_scroll(event,bounds,window,cx);}}))
                    .on_pinch(cx.listener(|this,event:&PinchEvent,_,cx| {if let Some(bounds)=this.region.bounds.get(){this.timeline_pinch(event,bounds,cx);}}))
                    .flex_1()
                    .relative()
                    .cursor(if self.region.resize_hover {CursorStyle::ResizeLeftRight}else{CursorStyle::IBeam})
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, e: &MouseDownEvent, _, cx| {
                            if let Some(b) = hit.get() {
                                this.begin_region(f32::from(e.position.x),this.region.bounds.get().unwrap_or(b),cx);
                            }
                        }),
                    )
                    .child(waveform::lane(waveform::Lane {
                        index: i,
                        color,
                        position,
                        duration,
                        fade,
                        enter,
                        view_start,
                        view_end,
                        owner: waveform_owner,
                    }))
                    .child(
                        canvas(
                            move |b, _, _| {
                                geometry.set(Some(b));
                                b
                            },
                            move |_, b, w, cx| {
                                if let Some(g) = &grid {
                                    beat_grid::paint(
                                        &mut beat_cache.borrow_mut(),
                                        g,
                                        view_start * duration,
                                        view_end * duration,
                                        b,
                                        false,
                                        w,
                                        cx,
                                    );
                                }
                            },
                        )
                        .size_full(),
                    ),
            )
    }
    fn notice_close(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let weak=cx.entity().downgrade();
        let button=singz_uikit::settings_control_with_focus(pill("notice-close", "Close", false), self.notice_focus.clone(), true,
            move|_,cx|{let _=weak.update(cx,|this,cx|{this.notice=None;cx.notify();});})
            .on_click(cx.listener(|this,_,_,cx|{this.notice=None;cx.notify();}));
        #[cfg(feature="ui-tests")]
        {
            let measured=self.notice_close_bounds.clone();
            return button.relative().child(canvas(move|b,_,_|{measured.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0());
        }
        #[cfg(not(feature="ui-tests"))]
        button
    }
    fn cancel_source_from_escape(&mut self, cx: &mut Context<Self>) {
        // Escape has no Save-cancel action in the current interface. A writer
        // may already have committed before its result reaches the next frame.
        if (self.source_job.is_some() && self.source_split.is_some()) || self.source_split_loading() {
            self.cancel_source(cx);
        }
    }
    /// Closing a screen never cancels an unrelated audio/document transaction.
    fn dismiss_screen_on_escape(&mut self, cx: &mut Context<Self>) -> bool {
        match self.screen {
            Screen::Training => {
                if !self.training.update(cx, |training, cx| training.dismiss_popup(cx)) {
                    self.screen=if self.loaded_song {Screen::Player}else{Screen::Library};
                    self.focus_player=true;
                }
            }
            Screen::Log => {
                if !self.log_panel.update(cx, |log, cx| log.dismiss_popup(cx)) {
                    self.close_diagnostics(cx);
                }
            }
            Screen::Library if self.backend.is_some() && self.loaded_song => {
                self.screen=Screen::Player;self.focus_player=true;
            }
            Screen::Settings => {
                if !self.settings.update(cx, |settings, cx| settings.dismiss_popup(cx)) {
                    self.screen=self.previous_screen;
                }
            }
            _=>return false,
        }
        cx.notify();true
    }

}
impl Player {
    fn blurred_modal_open(&self, cx: &App) -> bool {
        matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models)
            || self.project_delete.read(cx).is_open() || self.lyrics_editor_open
            || self.project_picker_open || self.drive_projects_open
            || self.library_import_open || self.stem_export_open
            || self.downloads.read(cx).is_open()
            || self.engine_setup.read(cx).is_open() || self.whats_new.read(cx).is_open()
    }
    fn display_position(&self) -> f64 {
        self.backdrop_clock.position(self.native_epoch, self.playhead.position())
    }
}

impl Render for Player {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        waveform::release_evicted(window);
        poll_cadence::kick();
        self.sync_audio_provider(cx);
        #[cfg(feature="ui-tests")]
        self.notice_close_bounds.set(None);
        self.poll_locale(window,cx);
        self.sync_microphone(cx);
        self.sync_audio_provider(cx);
        if self.screen!=Screen::Player {self.carry_open=false;}
        self.refresh_carry_widget(cx);
        let progress = self.source_split_handoff.as_ref()
            .and_then(|handoff| handoff.progress(self.native_epoch))
            .or_else(|| self.source_combined_next.filter(|(epoch, _)| *epoch == self.native_epoch)
                .map(|_| source_jobs::SplitProgress::stage("Loading stems…", 99., source_jobs::Mode::Stems, true, false)))
            .or_else(|| self.source_split.filter(|_| self.source_job.is_some()).map(|mode|
                source_jobs::SplitProgress::stage(&self.source_status.label, self.source_status.percent,
                    mode, self.source_split_combined, self.source_cancelling == self.source_job)));
        self.transport
            .update(cx, |t, cx| t.set_split_progress(progress, cx));
        let audio_available=self.audio_available();
        let can_reveal_stems=self.backend.is_none() || self.project.as_ref().is_some_and(|p|
            p.lane_id(0)==Some("vocals") && p.lanes.iter().any(|(slot,_)|*slot==0));
        let split_disabled = self.save_in_flight() || self.source_publication.is_some();
        let add_track_disabled = self.source_publication_failure().is_some();
        let export_inputs_busy = self.stem_export_inputs_busy();
        self.transport.update(cx,|t,cx|{t.set_audio_available(audio_available,cx);t.set_stem_reveal(can_reveal_stems,cx);t.set_split_disabled(split_disabled,cx);t.set_export_blocks_split(export_inputs_busy,cx);});
        if add_track_disabled && (self.track_header_focus[0].is_focused(window)
            || self.track_action_focus.iter().flatten().any(|focus| focus.is_focused(window)))
        { self.focus_player = true; }
        if self.transport.update(cx,|t,_|t.take_focus_player(window)) && self.screen==Screen::Player {
            self.focus_player=true;
        }
        if self.focus_after_title {
            self.focus_after_title = false;
            if window.focused(cx).is_none() || self.header.read(cx).title_input_focused(window, cx)
            {
                self.focus_player = true;
            }
        }
        if self.track_focus_after_name{
            self.track_focus_after_name=false;
            if self.track_name_input.read(cx).focus_handle(cx).is_focused(window){self.focus_player=true;}
        }
        if self.track_focus_removed.drain(..).any(|slot|self.track_gain_focus[slot].is_focused(window)||self.track_mix_focus[slot].iter().any(|focus|focus.is_focused(window))||self.track_action_focus[slot].iter().any(|focus|focus.is_focused(window))){self.focus_player=true;}
        for (index,enabled) in [self.muted.iter().any(|value|*value),self.solo.iter().any(|value|*value)].into_iter().enumerate() {
            if !enabled&&self.track_reset_focus[index].is_focused(window){self.focus_player=true;}
        }
        if self.backend.is_some()&&!self.audio_available()&&self.track_header_focus[1].is_focused(window){self.focus_player=true;}
        if self.take_focus_removed(window) {self.focus_player=true;}
        let save_enabled=!self.loading && !self.saving && !self.source_saving
            && self.source_publication.is_none() && self.audio_recovery.is_none();
        if !save_enabled && self.header.read(cx).save_control_focused(window) {
            self.focus_player=true;
        }
        // The paint-order owner for this frame (see `overlay_gate`). A request to focus the player waits while
        // anything is painted above it, and is served the first frame nothing is.
        let active = self.active_layers(cx);
        let topmost = overlay_gate::topmost_of(active);
        overlay_gate::set(active);
        let base_screen = if matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models) {
            self.previous_screen
        } else {
            self.screen
        };
        let opening = base_screen != Screen::Training && self.opening_content().is_some();
        let opening_uncovered = opening && topmost.is_none();
        if opening_uncovered && !self.opening_was_uncovered {
            // The search, card or player control that held focus was unmounted.
            // The song page needs a focus route for shortcuts and header Tab.
            self.focus_player = true;
        }
        self.opening_was_uncovered = opening_uncovered;
        let explicit_player_focus=self.focus_player && topmost.is_none();
        if explicit_player_focus {
            self.focus_handle.focus(window, cx);
            self.focus_player = false;
        }
        let notice_open=self.notice.is_some();
        let modal_open = self.output_covered(cx);
        let export_controls = overlay_gate::exposes_transport(topmost);
        let player_covered = modal_open && !export_controls;
        let backdrop_open = self.blurred_modal_open(cx);
        if backdrop_open && !self.backdrop_clock.is_open() {
            // Underlay popovers are deferred by GPUI and paint after the root.
            // Close them before a dialog opens so they cannot paint above it.
            self.carry_open = false;
            self.metronome_open = false;
            self.transport.update(cx, |transport, cx| { transport.dismiss_popovers(cx); });
            self.language_menu.update(cx, |menu, cx| menu.close(window, cx));
            self.training.update(cx, |training, cx| { training.dismiss_popup(cx); });
        }
        self.backdrop_clock.observe(backdrop_open, self.native_epoch, self.playhead.position());
        if modal_open != self.modal_was_open {
            // Resume from now, excluding time spent behind a modal.
            self.last = Instant::now();
            if modal_open {
                self.previous_focus = window.focused(cx);
                if !self.quick_start.read(cx).is_open()
                    || matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models)
                    || self.notice.is_some()
                {
                    self.focus_handle.focus(window, cx);
                }
            } else {
                // Navigation/import may remove the control that opened this
                // modal. Its explicit focus handoff wins over restoring that
                // stale handle, or subsequent shortcuts have no mounted route.
                // When nothing held focus as the modal opened (a mouse click on a card that then
                // failed to open), there is nothing to restore, and a keyboard user would be left
                // with no focus and a Tab that goes nowhere: the player root takes it.
                let previous = self.previous_focus.take();
                if !explicit_player_focus {
                    match previous {
                        Some(previous) if self.focus_handle.contains(&previous,window) => previous.focus(window,cx),
                        _ => self.focus_handle.focus(window,cx),
                    }
                }
            }
            self.modal_was_open = modal_open;
        }
        if player_covered {
            // Footer popovers use deferred paint. Suppress them as soon as a
            // higher owner covers the footer, including a notice over export.
            self.transport.update(cx, |transport, cx| { transport.dismiss_popovers(cx); });
        }
        if notice_open!=self.notice_was_open {
            if notice_open { self.save_overlay_restore(window,cx); self.notice_focus.focus(window,cx); }
            self.notice_was_open=notice_open;
        }
        if notice_open && !self.notice_focus.is_focused(window) {
            self.save_overlay_restore(window, cx);
            self.notice_focus.focus(window, cx);
        }
        if self.overlay_restore.is_some() && !notice_open {
            if let Some((epoch, previous)) = self.overlay_restore.take() {
                if !explicit_player_focus {
                    let restorable = epoch == self.native_epoch && self.focus_handle.contains(&previous, window);
                    if restorable { previous.focus(window, cx); }
                    else if !topmost.is_some_and(|layer| self.request_layer_default_focus(layer, cx)) && !(topmost.is_some() && self.focus_is_live(topmost, window, cx)) {
                        // The saved control was unmounted (a notice took the guide or What's New away, or a status
                        // replaced it) and the owner has no default of its own: focus goes to the owner's own scope
                        // (a menu), else the player root, which keeps a dispatch path. A live control of something
                        // behind the owner does not count as the owner's focus.
                        if topmost == Some(overlay_gate::Layer::LanguageMenu) {
                            self.language_menu.update(cx, |menu, cx| menu.focus_scope(window, cx));
                        } else {
                            self.focus_handle.focus(window, cx);
                        }
                    }
                }
            }
        }
        self.serve_voice_settings_focus(topmost == Some(overlay_gate::Layer::VoiceSettings), window, cx);
        // Restoring the control that was focused before a modal can land on a handle that is no longer
        // mounted (a card whose open failed), which leaves nothing focused: no shortcut and no Tab reaches
        // the page. Whenever no modal is open and nothing holds focus, the player root does.
        if !modal_open && !self.language_menu.read(cx).is_open() && window.focused(cx).is_none() {
            self.focus_handle.focus(window,cx);
        }
        let bar_scene = if opening {
            Some(library::BarScene::Opening)
        } else if base_screen == Screen::Library {
            Some(library::BarScene::Catalog)
        } else {
            None
        };
        let animate_bars = window.is_visible() && !cx.reduce_motion() && topmost.is_none()
            && !cx.active_drag_is::<ExternalPaths>();
        self.library.update(cx, |library, cx| {
            library.set_catalog_mounted(bar_scene == Some(library::BarScene::Catalog), cx);
            library.set_bar_scene(bar_scene, animate_bars, cx);
        });
        if self.stem_export_open {
            let sources_ready = self.stem_export_sources_ready();
            self.stem_export_dialog.update(cx, |dialog, cx| dialog.set_sources_ready(sources_ready, cx));
        }
        let transport_mounted=self.screen==Screen::Player || matches!(self.screen,Screen::Settings|Screen::Log|Screen::Models)&&self.previous_screen==Screen::Player;
        if !self.karaoke||!transport_mounted {self.lyric_countdown_clock.borrow_mut().clear();}
        self.restart_cycle.observe_component(transport_mounted);
        self.restart_cycle.observe(self.region_target().selection,self.playing);
        let transport_rate = self.requested_rate();
        let region = self.region_target();
        let region_looping = region.looping;
        // A queued Play while switching rates is still interruptible. The
        // starting indicator belongs to starting the stopped native graph.
        let starting = self.transport_flight.native_play.payload() == Some(&true)
            && !self.rate_busy()
            && self.transport_flight.timing_status.as_ref().is_none_or(|status| !status.playing);
        let output_mounted=(self.screen==Screen::Player
            ||(matches!(self.screen,Screen::Settings|Screen::Log|Screen::Models)&&self.previous_screen==Screen::Player))
            &&(!self.loading||self.source_pending.is_some()||self.audio_recovery.is_some());
        let record = self.voice_record_control(modal_open, cx);
        let rebind_play = self.publication_play_intent();
        let transport_playing = rebind_play.unwrap_or(self.playing);
        self.transport.update(cx, |transport, cx| {
            transport.set_record(record, cx);
            transport.set_play_during_rebind(rebind_play.is_some(), cx);
            transport.set_output_mounted(output_mounted,self.master_volume,cx);
            transport.set_state(
                self.display_position(),
                transport_playing,
                transport_rate.1,
                region_looping,
                cx,
            );
            transport.set_play_context(region.selection.is_some(), starting, cx);
            transport.set_karaoke(self.karaoke, cx);
            transport.set_tempo(transport_rate.0, cx);
        });
        let base_catalog = self.screen == Screen::Library
            || matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models)
                && self.previous_screen == Screen::Library;
        let voice_chip = {
            let view = self.settings.read(cx).voice_view();
            let player_mounted = self.screen == Screen::Player
                || (matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models) && self.previous_screen == Screen::Player);
            (view.on && !(player_mounted && self.voice_lane_mounted()))
                .then(|| (i18n::t("player.voice.monitorChip"), view.badge.map(|badge| badge.0), view.pending))
        };
        let published_seq = self.deferred_publication_save_seq();
        let displayed_save_seq = published_seq.unwrap_or(self.saved_seq);
        self.header.update(cx, |header, cx| {
            header.set_overlay_open(modal_open, cx);
            header.set_voice_monitor(voice_chip,cx);
            header.set_import_available(!self.rate_busy()&&self.tracks_flight.tracks_pending.is_none()&&!self.tracks_audio_failed&&self.source_publication.is_none()&&self.project.as_ref().is_some_and(|p|!self.source_working&&!p.dir.starts_with(&self.catalog_root)),cx);
            header.set_rename_enabled(
                !self.rate_busy() && !self.loading
                    && self.tracks_flight.tracks_pending.is_none() && !self.tracks_audio_failed
                    && !self.saving
                    && self.source_job.is_none()
                    && self.source_publication.is_none()
                    && self.rename_pending.is_none()
                    && self.metronome_flight.metronome.is_none()
                    && !self.metronome_flight.metronome_save_requested
                    && !self.metronome_flight.metronome_save_waiting
                    && !self.transport_flight.counting_in,
                cx,
            );
            header.set_save_enabled(save_enabled,cx);
            header.set_project_status(
                self.project.is_some() && (!self.source_working || self.source_target.is_some()
                    || published_seq.is_some() || self.source_publication_failure().is_some()),
                self.edit_seq != displayed_save_seq,
                self.native_epoch,
                cx,
            );
            header.set_save_status(
                if self.save_in_flight() || self.transport_flight.native_rate_save_requested || self.metronome_flight.metronome_save_requested || self.metronome_flight.metronome_save_waiting {
                    1
                } else if self.edit_seq == displayed_save_seq && !self.rate_busy() {
                    if published_seq.is_some() { 3 } else { 2 }
                } else {
                    0
                },
                cx,
            );
            header.set_native_status(
                self.project.is_some()
                    || self.training_test.is_some()
                        && self
                            .training_last
                            .as_ref()
                            .is_some_and(|s| s.generation == self.training_test.unwrap_or(0)),
                cx,
            );
            let training = self.screen == Screen::Training
                || matches!(self.screen, Screen::Settings | Screen::Log | Screen::Models)
                    && self.previous_screen == Screen::Training;
            header.set_training(training, cx);
            header.set_state(
                self.loaded_song && !training && !opening,
                base_catalog,
                self.song_title.clone(),
                cx,
            )
        });
        let now = Instant::now();
        let dt = now.duration_since(self.last).as_secs_f32();
        self.last = now;
        let mut demand = frame_demand::FrameDemand::default();
        demand.set(frame_demand::Source::Startup, self.started.elapsed().as_secs_f32() < 1.1);
        demand.set(frame_demand::Source::LyricsScroll, self.karaoke && self.lyric_scroll_active.get());
        demand.set(frame_demand::Source::LaneEnter,
            !cx.reduce_motion() && self.project.as_ref().is_some_and(|project|project.lane_specs.iter().enumerate().any(|(ordinal,lane)|self.lane_entered.get(&lane.id).is_some_and(|entered|entered.elapsed().as_secs_f32()<0.59+ordinal as f32*0.07))));
        let solo = self.solo.iter().any(|s| *s);
        for i in 0..tracks::LANE_SLOTS {
            let target = if !self.muted[i] && (!solo || self.solo[i]) {
                1.
            } else {
                0.14
            };
            if (self.fade[i] - target).abs() > 0.002 {
                self.fade[i] += (target - self.fade[i]) * (dt / 0.15).min(1.);
                demand.set(frame_demand::Source::LaneFade, true);
            }
        }
        if self.backend.is_some() {
            self.playhead.shown(now);
            // A pending receipt gets at most one second on the existing frame
            // clock, even while paused; ordinary idle schedules no extra frames.
            demand.set(frame_demand::Source::Playback, self.playing && !self.transport_flight.counting_in);
            demand.set(frame_demand::Source::PendingSeek, self.playhead.pending_seek().is_some());
        }
        if self.playing && self.backend.is_none() && self.screen == Screen::Player && !modal_open {
            self.playhead.advance_demo(dt as f64 * self.tempo as f64, self.duration, self.looping);
            if self.playhead.position() >= self.duration { self.playing = false; }
            demand.set(frame_demand::Source::DemoPlayback, true);
        }
        // Deterministic capture only: external runner advances song time one display-frame at a time.
        if let Some(path) = self.capture_file.clone() {
            if let Ok(value) = std::fs::read_to_string(&path) {
                if let Ok(position) = value.trim().parse::<f64>() {
                    self.playhead.seek(position.clamp(0., self.duration));
                    self.playing = false;
                    window.on_next_frame(move |_, _| {
                        let _ = std::fs::write(path.with_extension("ack"), value);
                    });
                }
            }
            demand.set(frame_demand::Source::Capture, true);
        }
        demand.set(frame_demand::Source::Voice, self.voice_animating(cx));
        demand.set(frame_demand::Source::Timeline, self.advance_timeline(
            now, self.screen == Screen::Player && !player_covered && !self.stem_export_open,
        ));
        self.pitch_strip.update(cx, |strip, cx| {
            strip.set_position(self.display_position(), cx);
            strip.set_view(self.view_start, self.view_end, cx);
        });
        demand.set(frame_demand::Source::CountIn, self.playing && self.transport_flight.timing_status.as_ref().is_some_and(|status|status.count_in_heard.is_some()));
        #[cfg(feature = "ui-tests")]
        UI_FRAME_DEMAND_BITS.store(demand.bits(), std::sync::atomic::Ordering::Relaxed);
        #[cfg(feature = "ui-tests")]
        frame_log::note_frame(!demand.is_empty(), self.display_position());
        if !demand.is_empty() && self.screen == Screen::Player && !player_covered && !self.stem_export_open {
            #[cfg(feature = "ui-tests")]
            UI_FRAME_REQUESTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            window.request_animation_frame();
        }

        if self.screen != Screen::Player || player_covered {
            self.metronome_open = false;
        }
        self.metronome_ui.update(cx, |s, cx| {
            s.context(self.display_position(), self.duration);
            s.set_can_detect(self.project.as_ref().is_some_and(|p|p.lanes.iter().any(|(i,_)|*i == 1)),cx);
        });
        self.lyrics_sidebar.update(cx, |sidebar, cx| sidebar.set_covered(self.lyrics_editor_open, cx));
        if self.lyrics_editor_open {
            self.lyrics_editor.update(cx,|s,cx|s.context_playback(self.playhead.position() as f64,self.duration as f64,self.playing,if self.backend.is_some()&&!self.transport_flight.counting_in&&self.playhead.pending_seek().is_none()&&self.capture_file.is_none(){self.playhead.anchor().map(|(p,t)|(p as f64,t))}else{None},self.native_rate as f64,self.playhead.loop_range().map(|(s,e)|(s as f64,e as f64)),cx));
        }
        self.pitch_strip.update(cx, |s, cx| {
            s.set_beat_tempo(self.beats.as_ref().map(|g| g.bpm), cx);
            s.set_analysis(self.analysis_progress, self.beat_job.map(|_| self.beat_progress), self.screen == Screen::Settings, cx);
        });
        self.transport.update(cx, |t, cx| {
            let enabled = self.metronome.click || self.metronome.grid;
            if t.met_enabled != enabled {
                t.met_enabled = enabled;
                cx.notify();
            }
        });
        if !backdrop_open { self.refresh_transport_timing(cx); }
        self.transport.update(cx,|t,cx|t.reconcile_focus(window,cx));
        let ruler_grid = self.paint_beats.clone().filter(|_| self.metronome.grid);
        let ruler_view = (
            self.view_start * self.duration,
            self.view_end * self.duration,
        );
        self.beat_handles.update(cx, |handles, cx| handles.set_context(
            ruler_grid.clone().filter(|_| !modal_open && self.metronome_flight.metronome.is_none() && !self.source_blocks_player()),
            if export_controls { 0. } else { ruler_view.0 },
            if export_controls { self.duration } else { ruler_view.1 },
            self.duration, cx));
        // Built with the player screen; an open export dialog mounts them above its backdrop.
        let mut zoom_controls = None;
        self.backdrop_clock.painted(self.native_epoch, self.playhead.position());
        let playback_failure = self.render_playback_failure(window,cx);
        let footer_visible = playback_failure.is_none();
        let content = if opening {
            let (title, step, fraction) = self.opening_content().expect("opening content");
            self.library.read(cx).opening_view(title, &i18n::t(step), fraction, cx).into_any_element()
        } else { match base_screen {
            Screen::Training => self.training.clone().into_any_element(),
            Screen::Library => div().flex().flex_col().flex_1().min_h_0()
                .child(self.library.clone()).children(playback_failure).into_any_element(),
            Screen::Settings | Screen::Log | Screen::Models => unreachable!(),
            Screen::Player => {
                let timeline_width =
                    (f32::from(window.viewport_size().width) - if self.karaoke { 360. } else { 0. } - 260.)
                        .max(1.);
                let span = (self.view_end - self.view_start) * self.duration;
                let step = [
                    0.1, 0.2, 0.5, 1., 2., 5., 10., 15., 30., 60., 120., 300., 600.,
                ]
                .into_iter()
                .find(|step| span>0.&&timeline_width as f64 * step / span >= 74.)
                .unwrap_or(600.);
                let ticks = timeline_host::ruler_ticks(timeline_viewport::View {
                    start: self.view_start * self.duration,
                    end: self.view_end * self.duration,
                }, step);
                let scrub_bounds = self.region.bounds.clone();
                let scrub_hit = scrub_bounds.clone();
                let head =
                    if self.duration>0.&&self.view_end>self.view_start{(self.display_position()/self.duration-self.view_start)/(self.view_end-self.view_start)}else{-1.};
                let region_owner=cx.entity().downgrade();
                let selection=self.region_target().selection.and_then(|(s,e)| {
                    let span=(self.view_end-self.view_start)*self.duration;
                    if span<=0. {return None;}
                    let left=(s-self.view_start*self.duration)/span;
                    let right=(e-self.view_start*self.duration)/span;
                    (right>0. && left<1.).then_some((left.max(0.),right.min(1.)))
                });
                let playhead = div()
                    .absolute()
                    .left(px(238.))
                    .right(px(22.))
                    .top(px(4.))
                    .bottom(px(10.))
                    .on_scroll(cx.listener(|this,event:&ScrollEvent,window,cx| {
                        if !this.scroll_voice_rows(event,window,cx) {
                            if let Some(bounds)=this.region.bounds.get(){this.timeline_scroll(event,bounds,window,cx);}
                        }
                    }))
                    .on_pinch(cx.listener(|this,event:&PinchEvent,_,cx| {if let Some(bounds)=this.region.bounds.get(){this.timeline_pinch(event,bounds,cx);}}))
                    .child(
                        canvas(
                            move |bounds, _, _| {
                                scrub_bounds.set(Some(bounds));
                                bounds
                            },
                            move |_, _, window, _| {
                                if !modal_open {
                                    let owner = region_owner.clone();
                                    window.on_mouse_event(move |event: &MouseDownEvent, phase, _, cx| {
                                        if phase == DispatchPhase::Capture {
                                            let _ = owner.update(cx, |this, cx| this.voice_outside_press(event.position, cx));
                                        }
                                    });
                                }
                                let moving=region_owner.clone();
                                window.on_mouse_event(move |event:&MouseMoveEvent,phase,_,cx| {
                                    if phase!=DispatchPhase::Capture {return;}
                                    let _=moving.update(cx,|this,cx| {
                                        this.track_voice_drag(event,cx);
                                        if this.region.gesture.is_some() {
                                            if event.pressed_button==Some(MouseButton::Left) {
                                                this.move_region(f32::from(event.position.x),cx);
                                            } else {this.region.gesture=None;}
                                        } else {this.hover_region(event.position,cx);}
                                    });
                                });
                                let ending=region_owner.clone();
                                window.on_mouse_event(move |event:&MouseUpEvent,phase,_,cx| {
                                    if phase!=DispatchPhase::Capture || event.button!=MouseButton::Left {return;}
                                    let _=ending.update(cx,|this,cx|{this.finish_take_drag(event.position.x,cx);this.end_region(cx);});
                                });
                            },
                        )
                        .absolute()
                        .inset_0(),
                    )
                    .when_some(selection,|overlay,(left,right)|overlay.child(div().absolute().top_0().bottom_0()
                        .left(relative(left as f32)).w(relative((right-left).max(0.) as f32))
                        .bg(rgba(0xffa02817)).border_l_1().border_r_1().border_color(rgba(0xffa02899))))
                    .when((0. ..=1.).contains(&head), |overlay| {
                        overlay.child(canvas(
                            |b, _, _| b,
                            move |_, b, w, _| alloc_probe::scope(|| {
                                playhead_overlay::paint(w, b, head);
                            }),
                        ).absolute().inset_0())
                    });
                let ruler_grid_cache = self.beat_cache.clone();
                // The source zoom cluster is z=6, above the z=5 scrub/playhead layer.
                // Keep the ruler-relative geometry (4px stack inset + 3px top) while
                // painting this opaque control group after that layer.
                let ruler_frame=Rc::new(ruler_clearance::Frame::default());
                #[cfg(feature="ui-tests")]
                { self.ruler_frame=ruler_frame.clone(); }
                let ruler_column_right=window.viewport_size().width-if self.karaoke {px(360.)}else{px(0.)};
                let zoom_segment = singz_uikit::zoom_segment(
                    [
                        ("zoom-out", "−".into(), "player.stack.zoomOutTitle", Some(1.4)),
                        ("zoom-in", "+".into(), "player.stack.zoomInTitle", Some(0.65)),
                        ("zoom-fit", i18n::t("player.stack.full"), "player.stack.showWholeSongTitle", None),
                    ].into_iter().enumerate().map(|(i, (id, label, title, factor))| {
                        let enabled = factor.is_some() || self.view_start != 0. || self.view_end != 1.;
                        let button = self.track_probe(id.into(), a11y::button(
                            singz_uikit::zoom_button(id, label, !enabled), i18n::t(title)));
                        let activate = move |this: &mut Player, cx: &mut Context<Player>| {
                            if let Some(factor) = factor { this.zoom_by(factor, cx); }
                            else { this.timeline_input(timeline_viewport::Input::Fit, cx); }
                        };
                        if export_controls {
                            let owner = cx.weak_entity();
                            singz_uikit::settings_control_with_focus(button, self.zoom_focus[i].clone(), enabled, move |window, cx| {
                                let _ = owner.update(cx, |this, cx| {
                                    activate(this, cx);
                                    if factor.is_none() { this.zoom_focus[1].focus(window, cx); }
                                });
                            })
                        } else {
                            button.on_click(cx.listener(move |this, _, _, cx| activate(this, cx)))
                        }
                    })
                );
                zoom_controls = Some(ruler_frame.zoom(div().id("ruler-zoom-group")
                    .absolute().right(px(22.) + if export_controls { window.viewport_size().width - ruler_column_right } else { px(0.) })
                    .top(px(7.) + if export_controls { px(window_chrome::HEADER_HEIGHT) } else { px(0.) })
                    .pl(px(10.)).bg(rgb(BG)).occlude()
                    .when(export_controls, |zoom| zoom.track_focus(&self.export_zoom_scope))
                    .child(zoom_segment)));
                div().aria_hidden(self.stem_export_open).flex().flex_col().flex_1().min_h_0()
                .child(div().flex().flex_1().min_h_0()
                    .child(div().flex_1().min_w_0().min_h_0().flex().flex_col()
                        .child(div().relative().flex_1().min_h_0().overflow_hidden().pl(px(10.)).pr(px(22.)).pt(px(4.)).pb(px(10.)).flex().flex_col()
                            .child(div().h(px(30.)).flex_shrink_0().flex()
                                .child(div().w(px(timeline_host::LANE_CONTROLS_WIDTH)).pl(px(14.)).flex().gap(px(5.)).items_center()
                                    .child(singz_uikit::song_button_with_focus(self.track_probe("add".into(),a11y::hint(a11y::button(singz_uikit::ruler_button("add-track",i18n::t("player.stack.addTrack"),false,add_track_disabled),i18n::t("player.stack.addTrack")), i18n::t("player.stack.addTrackTitle"))),self.track_header_focus[0].clone(),!add_track_disabled,{
                                        let entity=cx.entity().downgrade();
                                        move|w,cx| {let _=entity.update(cx,|this,cx| {
                                            // Source Add blurs before invoking its chooser.
                                            this.focus_handle.focus(w,cx);this.browse_custom_tracks(cx);
                                        });}
                                    }))
                                    .children(["M","S","↓"].into_iter().enumerate().map(|(i,label)| {
                                        let disabled=match i {0=>!self.muted.iter().any(|value|*value),1=>!self.solo.iter().any(|value|*value),_=>self.backend.is_some()&&!self.audio_available()};
                                        let button=self.track_probe(if i==2{"export".into()}else{format!("all-track-{i}")},a11y::button(singz_uikit::ruler_button(("all-track",i),label,true,disabled),i18n::t(["player.stack.unmuteAll","player.stack.unsoloAll","player.stack.exportTitle"][i]))
                                            .when(i==2, |d| a11y::hint(d, i18n::t("player.stack.exportTitle"))));
                                        if i<2 {
                                            let entity=cx.entity().downgrade();
                                            singz_uikit::song_button_with_focus(button,self.track_reset_focus[i].clone(),!disabled,move|_,cx| {
                                                let _=entity.update(cx,|this,cx| {
                                                    for lane in 0..tracks::LANE_SLOTS {
                                                        if i == 0 && this.muted[lane] {
                                                            this.set_lane_mix(lane, this.gain[lane], false, this.solo[lane], cx);
                                                        } else if i == 1 && this.solo[lane] {
                                                            this.set_lane_mix(lane, this.gain[lane], this.muted[lane], false, cx);
                                                        }
                                                    }
                                                });
                                            })
                                        }else{
                                            let entity=cx.entity().downgrade();
                                            singz_uikit::song_button_with_focus(button,self.track_header_focus[1].clone(),!disabled,move|_,cx| {
                                                let _=entity.update(cx,|this,cx| {
                                                    if (this.tracks_flight.tracks_pending.is_some()||this.carry_flight.carry.is_some())||this.tracks_audio_failed{return;}
                                                    this.open_stem_export(cx);cx.notify();
                                                });
                                            })
                                        }
                                    }))
                                )
                                .child(div().id("time-ruler").relative().flex_1()
                                    .on_scroll(cx.listener(|this,event:&ScrollEvent,window,cx| {if let Some(bounds)=this.region.bounds.get(){this.timeline_scroll(event,bounds,window,cx);}}))
                                    .on_pinch(cx.listener(|this,event:&PinchEvent,_,cx| {if let Some(bounds)=this.region.bounds.get(){this.timeline_pinch(event,bounds,cx);}}))
                                    .cursor(if self.region.resize_hover {CursorStyle::ResizeLeftRight}else{CursorStyle::IBeam}).border_b_1().border_color(rgba(0xfff0d614))
                                    .on_mouse_down(MouseButton::Left,cx.listener(move |this,event:&MouseDownEvent,_,cx| {
                                        if let Some(bounds)=scrub_hit.get() {
                                            if event.position.x>bounds.right()-px(130.) {return;}
                                            this.begin_region(f32::from(event.position.x),bounds,cx);
                                        }
                                    }))
                                    .child(canvas(|b,_,_|b,move|_,b,w,cx|{if let Some(g)=&ruler_grid{beat_grid::paint(&mut ruler_grid_cache.borrow_mut(),g,ruler_view.0,ruler_view.1,b,true,w,cx);}}).absolute().top_0().left_0().size_full())
                                    .children(ticks.into_iter().map(|(tick,fraction)| {
                                        let text=timeline_host::ruler_label(tick,step);
                                        div().absolute().left(relative(fraction as f32)).ml(px(-30.)).w(px(60.)).top(px(8.)).flex().justify_center()
                                            .child(ruler_frame.label(text.clone(),singz_uikit::tracked_text(text,"SingZ Mono 400",9.,0.54,FAINT),ruler_column_right))
                                    }))
                                    .child(self.beat_handles.clone())
                                ))
                            .child(div().id("stem-lane-scroll").track_scroll(&self.stem_scroll_handle).flex().flex_col().flex_1().min_h_0().overflow_y_scroll().children(self.project.as_ref().map(|p|p.lanes.iter().map(|(slot,_)|*slot).collect::<Vec<_>>()).unwrap_or_else(||(0..6).collect()).into_iter().map(|i|self.lane(i,cx))).when(self.voice_lane_mounted(), |d| d.child(self.voice_take_strip(modal_open,timeline_width,cx)))).when(self.audio_available(),|d|d.child(playhead)).when(self.voice_lane_mounted(),|d|d.child(self.voice_gutter_stripe())).children((!export_controls).then(|| zoom_controls.take()).flatten()))
                        .when(self.karaoke, |column| column.child(self.pitch_strip.clone())))
                    .when(self.karaoke,|row|row.child(div().id("lyrics-sidebar").role(gpui_kit::accesskit::Role::Group).accessibility_id("lyrics-sidebar").aria_label(i18n::t("lyrics.panel.title")).w(px(lyrics_sidebar::WIDTH)).flex_shrink_0().border_l_1().border_color(rgba(0xfff0d614)).bg(rgba(0x1b181466)).flex().flex_col()
                        .child(div().h(px(53.)).flex_shrink_0().when(true,|d|self.quick_start.read(cx).anchors.track_box(d,"lyrics",[0.,0.,0.,1.])).px(px(18.)).pt(px(14.)).pb(px(12.)).flex().items_center().justify_between().border_b_1().border_color(rgba(0xfff0d614))
                            .child(singz_uikit::tracked_text(i18n::t("lyrics.panel.title"),"SingZ Display 800",15.,0.3,TEXT))
                            .child(a11y::hint(pill("guide",i18n::t("lyrics.panel.guide.label"),!self.muted[0]), i18n::t(if self.muted[0] {"lyrics.panel.guide.titleOff"} else {"lyrics.panel.guide.titleOn"})).h(px(26.)).rounded(px(7.)).px(px(10.)).text_size(px(11.)).shadow(vec![]).bg(if self.muted[0]{rgba(0)}else{rgba(0xffa02821)}).border_color(if self.muted[0]{rgba(0xfff0d614)}else{rgba(0xffa0288c)}).on_click(cx.listener(|this,_,_,cx| { if (this.tracks_flight.tracks_pending.is_some()||this.carry_flight.carry.is_some())||this.tracks_audio_failed{return;}this.muted[0]=!this.muted[0];this.sync_lane(0,cx);cx.notify(); }))))
                        .when(self.backend.is_none(),|sidebar|sidebar.child(div().h(px(59.)).flex_shrink_0().px(px(18.)).py(px(9.)).border_b_1().border_color(rgba(0xfff0d614)).flex().flex_col().gap(px(4.))
                            .child(div().flex().items_center().gap(px(8.)).child(singz_uikit::source_badge(if self.project.is_none(){"Edited"}else{match self.lyric_document.source.as_str(){"lrclib"=>"Synced","whisper"=>"AI transcribed",_=>"Edited"}},true)).child(div().flex_1().text_size(px(11.5)).text_color(rgb(DIM)).child(if self.project.is_none(){"Demo lyrics".to_owned()}else if self.lyric_document.credit.is_empty(){"Saved lyrics".to_owned()}else{self.lyric_document.credit.clone()})).child(singz_uikit::lyrics_action("lyric-check",i18n::t("lyrics.panel.checkAlign.label"))))
                            .child(div().flex().gap(px(8.)).children([i18n::t("lyrics.panel.precise.label"),i18n::t("lyrics.panel.edit.label"),i18n::t("lyrics.panel.change.label")].into_iter().enumerate().map(|(i,label)| {
                                let bounds=self.lyrics_edit_bounds.clone();
                                singz_uikit::lyrics_action(("lyric-action",i),label).on_click(cx.listener(move|this,_,w,cx| {
                                    if i==1 {this.open_lyrics_editor(w,cx);}else{this.notice=Some(Notice::information("This lyrics action is not connected yet."));cx.notify();}
                                })).when(i==1,|d|d.relative().child(canvas(move|b,_,_|{bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0()))
                            })))))
                        .when(self.backend.is_some(),|sidebar|sidebar.child(self.lyrics_sidebar.clone()))
                        .when(self.backend.is_none()||self.lyrics_sidebar.read(cx).shows_lyrics(),|sidebar|sidebar.child(self.lyrics(cx)))
                        .relative()
                        .with_animation("lyrics-panel-entrance",
                            Animation::new(std::time::Duration::from_millis(300)).with_easing(lyrics_view::panel_ease),
                            |panel, progress| panel.left(px(24. * (1. - progress))).opacity(progress)))))
                .when(playback_failure.is_none() && self.settings.read(cx).output_uses_default_for_missing_device(), |player| {
                    player.child(div().id("player-output-fallback").flex_shrink_0().px(px(18.)).py(px(6.))
                        .text_size(px(12.)).text_color(rgb(DIM)).child(settings::SettingsScreen::output_fallback_message()))
                })
                .when(!export_controls && playback_failure.is_none(), |player| player.child(self.transport.clone()))
                .children(playback_failure).into_any_element()
            }
        }};
        let tab_held = !export_controls && self.overlay_owns_input_without_menu(cx) && self.focus_handle.is_focused(window);
        let root = div()
            .id("app")
            .when(tab_held, |root| root.key_context("SingZTabHeld").on_action(cx.listener(|_, _: &HoldTab, _, cx| cx.stop_propagation())))
            .when(export_controls, |root| root.key_context("SingZExportControls")
                .on_action(cx.listener(|this, _: &stem_export_dialog::NextFocus, w, cx| this.tab_export_controls(false, w, cx)))
                .on_action(cx.listener(|this, _: &stem_export_dialog::PreviousFocus, w, cx| this.tab_export_controls(true, w, cx))))
            .role(gpui_kit::accesskit::Role::Group)
            .accessibility_id("app")
            .aria_label("SingZ")
            .on_drop::<ExternalPaths>(cx.listener(|this, paths: &ExternalPaths, _, cx| {
                if this.backend.is_some() && !this.quick_start.read(cx).is_open() && !this.project_delete.read(cx).is_open() {
                    if let Some(path) = paths.paths().first() {
                        this.open_source(path.clone(), cx);
                    }
                }
            }))
            .track_focus(&self.focus_handle)
            .capture_key_down(cx.listener(|this,event:&KeyDownEvent,window,cx|desktop_keyboard::capture(this,event,window,cx)))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                #[cfg(feature="ui-tests")]
                if std::env::var_os("SINGZ_GPUI_EMPTY_PROJECT_TEST").is_some()&&event.keystroke.key=="s"&&(event.keystroke.modifiers.platform||event.keystroke.modifiers.control){
                    eprintln!("EMPTY_PROJECT actual CmdS root admission: rootFocus={} headerFocus={:?} import={} rename={} source={:?} saving={} rate={} met={} metSave={} waiting={}",this.focus_handle.is_focused(window),this.header.read(cx).focused_control(window),this.library_import_open,this.track_rename.is_some(),this.source_job,this.saving,this.rate_busy(),this.metronome_flight.metronome.is_some(),this.metronome_flight.metronome_save_requested,this.metronome_flight.metronome_save_waiting);
                }
                let desktop_command=(cfg!(target_os="macos")&&event.keystroke.modifiers.platform)
                    ||(!cfg!(target_os="macos")&&event.keystroke.modifiers.control);
                if desktop_command&&event.keystroke.key=="," {
                    this.open_desktop_settings(window,cx);cx.stop_propagation();return;
                }
                // The topmost notice owns keys, even above an editor or a
                // failed Source publication. Escape must not cancel that work.
                if this.notice.is_some() {
                    if event.keystroke.key=="escape" { this.notice=None;cx.notify(); }
                    cx.stop_propagation();return;
                }
                if this.export_controls_exposed(cx) {
                    if event.keystroke.key == "escape" && !this.transport.read(cx).bpm_focused(window, cx) {
                        if this.carry_open {
                            this.carry_open = false;
                            this.transport.read(cx).footer_focus("transport-carry").focus(window, cx);
                        } else if this.metronome_open {
                            this.metronome_ui.update(cx, |s, cx| s.cancel(window, cx));
                            this.metronome_open = false;
                            this.transport.read(cx).footer_focus("transport-met").focus(window, cx);
                        } else {
                            let closed = this.transport.update(cx, |t, cx| t.escape_popover(window, cx));
                            if !closed { this.close_stem_export(cx); }
                        }
                        cx.notify();
                    } else if this.transport.read(cx).bpm_focused(window, cx) {
                        return;
                    }
                    cx.stop_propagation();
                    return;
                }
                if this.language_menu.read(cx).is_open(){return;}
                if this.transport.read(cx).bpm_focused(window,cx)&&!(event.keystroke.key=="s"&&((cfg!(target_os="macos")&&event.keystroke.modifiers.platform)||(!cfg!(target_os="macos")&&event.keystroke.modifiers.control))){return;}
                if this.track_rename.is_some(){
                    if event.keystroke.key=="escape"{this.track_rename=None;this.focus_player=true;cx.notify();}
                    cx.stop_propagation();return;
                }
                if this.project_delete.read(cx).is_open() { cx.stop_propagation();return; }
                if event.keystroke.key=="escape" { this.cancel_delete_inspection(); }
                if this.backend.is_some()&&this.karaoke&&this.lyrics_sidebar.read(cx).input_focused(window,cx){return;}
                if this.lyrics_editor_open&&this.lyrics_editor.read(cx).text_input_focused(window,cx){return;}
                if this.drive_projects_open&&this.drive_projects.read(cx).text_input_focused(window,cx){return;}
                if this.downloads.read(cx).takes_text(event,window,cx){return;}
                if this.voice_settings_open() {
                    // Focus can rest on the root for a frame; the dialog still owns every key.
                    if event.keystroke.key=="escape" { this.close_voice_settings(window,cx); }
                    cx.stop_propagation();return;
                }
                if this.lyrics_editor_open||this.project_picker_open||this.drive_projects_open||this.library_import_open||this.stem_export_open||this.engine_setup.read(cx).is_open()||this.whats_new.read(cx).is_open() {cx.stop_propagation();return;}
                if this.carry_open {cx.stop_propagation();return;}
                if this.metronome_open {
                    if event.keystroke.key == "escape" {
                        this.metronome_ui.update(cx, |s, cx| s.cancel(window, cx));
                        this.metronome_open = false;
                        this.focus_player = true;
                        cx.notify();
                        cx.stop_propagation();
                        return;
                    }
                    if this.metronome_ui.read(cx).focused(window, cx) {
                        return;
                    }
                }
                if this.quick_start.read(cx).is_open() {
                    cx.stop_propagation();
                    return;
                }
                if this.header.read(cx).is_editing() {
                    // Leave ordinary text keys available to the platform IME.
                    // The capture guard already excludes title-entry focus.
                    return;
                }
                if this.screen == Screen::Models {
                    cx.stop_propagation();
                    return;
                }
                if this.screen == Screen::Settings {
                    // Settings owns input even while focus is transitioning or
                    // a field disappears; application song/file keys stay behind it.
                    if event.keystroke.key == "escape" { this.dismiss_screen_on_escape(cx); }
                    cx.stop_propagation();
                    return;
                }
                if (this.carry_flight.carry.is_some()||this.rate_busy())&&event.keystroke.key=="s"&&((cfg!(target_os="macos")&&event.keystroke.modifiers.platform)||(!cfg!(target_os="macos")&&event.keystroke.modifiers.control)) {
                    this.save_project(cx);cx.stop_propagation();return;
                }
                if event.keystroke.key == "escape"
                    && this.transport.update(cx, |t, cx| t.dismiss_popovers(cx))
                {
                    cx.stop_propagation();
                    return;
                }
                if this.transport.read(cx).has_popover() {
                    // Owned transport menus keep song/file commands behind
                    // them, including while a menu item loses eligibility.
                    cx.stop_propagation();
                    return;
                }
                let command = (cfg!(target_os = "macos") && event.keystroke.modifiers.platform)
                    || (!cfg!(target_os = "macos") && event.keystroke.modifiers.control);
                if this.backend.is_some() && command && event.keystroke.key == "o"
                    && this.opening_content().is_some()
                {
                    this.browse(cx);
                    cx.stop_propagation();
                    return;
                }
                if this.opening_content().is_some() && matches!(this.screen, Screen::Library | Screen::Player) {
                    // Escape leaves the open request running. The header's normal
                    // keyboard handlers still own their focused controls.
                    if event.keystroke.key == "escape" { cx.stop_propagation(); }
                    return;
                }
                if event.keystroke.key=="escape" && this.dismiss_screen_on_escape(cx) {
                    cx.stop_propagation();return;
                }
                let publication_file_command = command && this.source_publication_failure().is_some()
                    && matches!(event.keystroke.key.as_str(), "s" | "o" | "f");
                if this.live_song_blocked() && !publication_file_command {
                    if event.keystroke.key == "escape" {
                        this.cancel_source_from_escape(cx);
                    }
                    cx.stop_propagation();
                    return;
                }
                if this.backend.is_some() && this.screen==Screen::Player && event.keystroke.key=="escape" {
                    if this.cancel_pending_voice_capture() {
                        cx.notify();cx.stop_propagation();return;
                    }
                    this.region.gesture=None;
                    let target=this.region_target();
                    if target.selection.is_some() {
                        this.request_region(region_gesture::Target{selection:None,..target},cx);
                    } else {
                        this.karaoke=false;
                        this.remember_karaoke(false,cx);
                        this.transport.update(cx,|transport,cx|transport.set_karaoke(false,cx));
                    }
                    cx.notify();cx.stop_propagation();return;
                }
                if this.backend.is_some() && command && event.keystroke.key == "o" {
                    this.browse(cx);
                    cx.stop_propagation();
                    return;
                }
                if this.backend.is_some() && command && event.keystroke.key == "f" {
                    if this.library.read(cx).search_visible() {
                        this.enter_desktop_catalog(cx);
                        this.library
                            .update(cx, |library, cx| library.focus_search(window, cx));
                        cx.notify();
                    }
                    cx.stop_propagation();
                    return;
                }
                if this.backend.is_some()
                    && event.keystroke.key == "s"
                    && ((cfg!(target_os = "macos") && event.keystroke.modifiers.platform)
                        || (!cfg!(target_os = "macos") && event.keystroke.modifiers.control))
                {
                    this.save_project(cx);
                    cx.stop_propagation();
                    return;
                }
                if this.backend.is_some()
                    && this.screen == Screen::Player
                    && this.notice.is_none()
                    && this.focus_handle.is_focused(window)
                {
                    match event.keystroke.key.as_str() {
                        "space" => {
                            this.native_transport(transport::TransportEvent::Play, cx);
                            cx.stop_propagation();
                            return;
                        }
                        "home" => {
                            this.native_transport(transport::TransportEvent::Restart, cx);
                            cx.stop_propagation();
                            return;
                        }
                        "left" | "right" => {
                            let direction = if event.keystroke.key == "left" {
                                -1.
                            } else {
                                1.
                            };
                            this.playhead.seek((this.playhead.position() + direction * 5.).clamp(0., this.duration));
                            this.seek_native(cx);
                            cx.stop_propagation();
                            return;
                        }
                        _ => {}
                    }
                }
            }))
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .when(cfg!(not(target_os = "macos")), |root| root.bg(rgb(BG)))
            .child(
                self.background
                    .render(window.viewport_size(), window.scale_factor()),
            )
            .font_family("SingZ Display 400")
            .font_weight(FontWeight::NORMAL)
            .text_color(rgb(TEXT))
            .text_size(px(14.));
        let desktop = div().id("desktop-layout").relative().flex().flex_col().flex_1().min_h_0().w_full()
            .when(export_controls, |desktop| {
                desktop.a11y_dialog(i18n::t("player.stack.export")).accessibility_id("export-dialog")
            })
            .when(self.stem_export_open && !export_controls, |desktop| desktop.aria_hidden(true))
            .child(
                window_chrome::header(self.header_drag.clone(), window.is_fullscreen())
                    .aria_hidden(self.stem_export_open).child(self.header.clone()),
            )
            .child(content)
            .when(self.carry_open && !player_covered, |root| {
                let popover = self.carry_popover.clone();
                root.child(if export_controls { deferred(popover).with_priority(120).into_any_element() }
                    else { popover.into_any_element() })
            })
            .when(self.metronome_open, |root| {
                if let Some(anchor) = self.transport.read(cx).guides.get("metronome") {
                    self.metronome_ui
                        .update(cx, |s, _| s.trigger = Some(anchor));
                    let popover = div()
                            .absolute()
                            .left(px((f32::from(anchor.left()) - 8.)
                                .clamp(8., f32::from(window.viewport_size().width) - 332.)))
                            .bottom(window.viewport_size().height - anchor.top() + px(12.))
                            .child(self.metronome_ui.clone());
                    root.child(if export_controls { deferred(popover).with_priority(120).into_any_element() }
                        else { popover.into_any_element() })
                } else {
                    root
                }
            })
            .when(self.notice.is_none(), |root| root
                .when(!self.rename_error.read(cx).visible(), |root| root.child(self.success_toast.clone()))
                .child(self.rename_error.clone()))
            // The desktop file-drop scrim sits below modal dialogs, as in Electron.
            .when(cx.active_drag_is::<ExternalPaths>(), |root| {
                root.child(desktop_drop::overlay())
            })
            .when(self.whats_new.read(cx).is_open() && self.release_surface_available(cx),|root|{
                root.child(self.whats_new.clone())
            })
            .when(self.engine_setup.read(cx).is_open(),|root|{
                root.child(self.engine_setup.clone())
            })
            .when(self.stem_export_open, |root| root.child(dialog_scrim::modal()
                .id("export-scrim")
                .on_click(cx.listener(|this, _, _, cx| {
                    this.close_stem_export(cx);
                    cx.stop_propagation();
                }))))
            .when(export_controls && base_screen == Screen::Player && !opening, |root| root
                .children(zoom_controls)
                .when(footer_visible, |root| root.child(div().flex_shrink_0().occlude().child(self.transport.clone()))))
            .when(self.stem_export_open, |root| {
                root.child(self.stem_export_dialog.clone())
            });
        let root = root.child(desktop)
            .when(!export_controls, |root| root.child(self.a11y_semantics(cx)))
            .when(self.library_import_open, |root| {
                root.child(self.library_import.clone())
            })
            .when(self.project_picker_open, |root| {
                root.child(self.project_picker.clone())
            })
            .when(self.drive_projects_open, |root| {
                root.child(self.drive_projects.clone())
            })
            .when(self.project_delete.read(cx).is_open(), |root| {
                root.child(self.project_delete.clone())
            })
            .when(self.lyrics_editor_open, |root| {
                root.child(crate::dialog_scrim::modal().id("lyrics-editor-scrim").a11y_dialog(i18n::t("lyrics.panel.edit.label")).absolute().inset_0().on_mouse_down(MouseButton::Left,cx.listener(|s,_,_,cx|{
                        s.lyrics_editor.update(cx,|editor,cx|editor.request_close(cx));cx.stop_propagation();
                    })).child(self.lyrics_editor.clone()))
            })
            .when(self.downloads.read(cx).is_open(), |root| root.child(self.downloads.clone()))
            .when(self.voice_settings_open(), |root| root.child(self.voice_track_dialog(cx)))
            .when(self.screen == Screen::Settings, |root| {
                root.child(
                    self.settings.read(cx).entrance.scrim(cx)
                        .id("settings-scrim")
                        .a11y_dialog(i18n::t("settings.title"))
                        .on_mouse_down(
                            MouseButton::Left,
                            cx.listener(|this, event: &MouseDownEvent, _, cx| {
                                if !this.settings.read(cx).card_contains(event.position) {
                                    this.screen = this.previous_screen;
                                    cx.notify();
                                    cx.stop_propagation();
                                }
                            }),
                        )
                        .child(self.settings.clone()),
                )
            })
            .when(self.screen == Screen::Log, |root| {
                root.child(self.log_panel.clone())
            })
            .when(self.screen == Screen::Models, |root| {
                root.child(self.models.clone())
            });
        #[cfg(feature = "ui-tests")]
        let root = root.when(self.text_phase_check, |root| {
            root.child(ui_text_phase::overlay())
        });
        let root = root.when(self.quick_start_mounted(cx), |root| root.child(self.quick_start.clone()));
        let root=root.when(self.language_menu.read(cx).is_open(),|root|root.child(self.language_menu.clone()));
        let root = root.when(self.screen == Screen::Log || self.engine_setup.read(cx).is_open(), |root| {
            root.child(gpui_kit::base::TextSelectionLayer)
        });
        let root = root.when_some(self.notice.as_ref(), |root, notice| {
                let text = SharedString::from(notice.to_string());
                let scrim = crate::dialog_scrim::modal().id("notice-scrim");
                let scrim = if notice.is_error() {
                    scrim.a11y_alert_dialog(text.clone())
                } else {
                    scrim.a11y_dialog(text.clone())
                };
                root.child(
                    scrim
                        .key_context("SingZNotice").on_action(cx.listener(|_, _: &a11y::TrapFocus, _, cx| cx.stop_propagation())).child(
                        singz_uikit::modal_card()
                            .w(px(480.))
                            .gap(px(20.))
                            .child(text)
                            .child(self.notice_close(cx)),
                    ),
                )
            });
        let root = root.when(
                cfg!(any(target_os = "windows", target_os = "linux")),
                |root| root.child(singz_uikit::window_buttons(window.is_maximized())),
            )
            .when(
                cfg!(target_os = "linux") && !window.is_maximized() && !window.is_fullscreen(),
                |root| root.children(singz_uikit::window_resize_edges(window.viewport_size())),
            );
        root
    }
}

actions!(singz_player, [HoldTab]);

struct Assets;
impl AssetSource for Assets {
    fn load(&self, path: &str) -> anyhow::Result<Option<Cow<'static, [u8]>>> {
        Ok(Some(Cow::Borrowed(match path {
            "icons/close.svg" => return gpui_kit::assets::Assets.load(path),
            "voice-speaker" => include_bytes!("../assets/icons/voice-speaker.svg"),
            "voice-settings" => include_bytes!("../assets/icons/voice-settings.svg"),
            "voice-reset" => include_bytes!("../assets/icons/voice-reset.svg"),
            "voice-spinner" => include_bytes!("../assets/icons/voice-spinner.svg"),
            "voice-trash" => include_bytes!("../assets/icons/voice-trash.svg"),
            "transport-met" => include_bytes!("../assets/icons/transport-met.svg"),
            "transport-carry" => include_bytes!("../assets/icons/transport-carry.svg"),
            "transport-mic" => include_bytes!("../assets/icons/transport-mic.svg"),
            "transport-speaker" => include_bytes!("../assets/icons/transport-speaker.svg"),
            "training-session-back" => include_bytes!("../assets/icons/training-session-back.svg"),
            "transport-chevron" => include_bytes!("../assets/icons/transport-chevron.svg"),
            "header-logo-z" => include_bytes!("../assets/icons/header-logo-z.svg"),
            "header-gear" => include_bytes!("../assets/icons/header-gear.svg"),
            "header-catalog" => include_bytes!("../assets/icons/header-catalog.svg"),
            "header-downloads" => include_bytes!("../assets/icons/header-downloads.svg"),
            "language-system" => include_bytes!("../assets/icons/language-system.svg"),
            "language-check" => include_bytes!("../assets/icons/language-check.svg"),
            "play" => include_bytes!("../assets/icons/play.svg"),
            "pause" => include_bytes!("../assets/icons/pause.svg"),
            "restart" => include_bytes!("../assets/icons/restart.svg"),
            "loop" => include_bytes!("../assets/icons/loop.svg"),
            _ => return Ok(None),
        })))
    }
    fn list(&self, _: &str) -> anyhow::Result<Vec<SharedString>> {
        Ok(vec![])
    }
}

fn main() {
    let crash_events = diagnostics::install_panic_hook(audio_devices::directory().join("logs"), release_highlights::CURRENT_VERSION);
    let previous_crashes = diagnostics::pending_crashes(&audio_devices::directory().join("logs"));
    #[cfg(feature="ui-tests")]
    ui_crash::before_start();
    // Keep the ui-tests marker referenced so ELF/MSVC linkers cannot discard it.
    #[cfg(feature = "ui-tests")]
    std::hint::black_box(SINGZ_GPUI_UI_TESTS_BUILD_MARKER);
    if std::env::args_os().nth(1).as_deref()==Some(std::ffi::OsStr::new("--native-build-info")) {
        if native_build_info::print().is_err() {
            eprintln!("Cannot read native build metadata");std::process::exit(1);
        }
        return;
    }
    updater_apply::run_if_requested();
    // Resolve the packaged capability before constructing the UI.
    let _ = downloads_view::available();
    updater_host::startup();
    migrate::startup();
    text_rendering::configure();
    let application=gpui_kit::application().with_assets(Assets);
    application.on_reopen(desktop_lifecycle::reopen);
    application.run(|cx| {
        gpui_kit::init(cx);
        text_context_menu::install(cx);
        quick_start::init(cx);
        singz_uikit::init(cx);
        #[cfg(target_os = "linux")]
        cx.set_global(gpui_kit::component::WindowFrameStyle {
            shadow_size: px(0.),
            border_size: px(0.),
        });
        #[cfg(target_os = "macos")]
        {
            gpui_kit::component::Theme::global_mut(cx).tokens.background =
                Hsla::from(rgba(0)).into();
        }
        let background = std::env::var_os("SINGZ_GPUI_BACKGROUND").is_some();
        desktop_lifecycle::install_cursor_policy(cx);
        desktop_lifecycle::install_actions(cx);
        // The updater and crash services belong to the application, not to the first
        // window: they follow whichever player is live, and Close then Reopen moves them.
        desktop_lifecycle::on_quit_run(cx, updater_host::on_quit);
        let startup_pending = std::cell::Cell::new(!previous_crashes.is_empty());
        let deliver_crash = std::rc::Rc::new(move |view: &Entity<Player>, cx: &mut App| {
            if !startup_pending.get() && !diagnostics::background_panic_pending() { return; }
            // One-shot state: only a player whose window is registered may consume it. A closed
            // window's player can stay upgradeable while the open result still references it.
            if !desktop_lifecycle::is_current_live(cx, view) { return; }
            let player = view.read(cx);
            if player.language_state.is_none() || player.notice.is_some() { return; }
            let sink = player.diagnostics.as_ref().map(|service| service.sink());
            if startup_pending.get() {
                if let Some(sink) = sink {
                    startup_pending.set(false);
                    if diagnostics::report_crashes(&previous_crashes, &sink) {
                        view.update(cx, |player, cx| { player.notice = Some(Notice::error(i18n::t("app.crash.previous"))); cx.notify(); });
                        return;
                    }
                }
            }
            if diagnostics::take_background_panic() {
                view.update(cx, |player, cx| { player.notice = Some(Notice::error(i18n::t("app.crash.internal"))); cx.notify(); });
            }
        });
        let on_new_player = deliver_crash.clone();
        desktop_lifecycle::on_view_installed::<Player>(cx, move |view, cx| {
            // Polls only while this player lives, and clears the busy flag it set when it goes.
            desktop_lifecycle::poll_while_alive(view, cx, std::time::Duration::from_secs(1), |player, cx| player.poll_updater(cx), || updater_host::set_busy(false));
            let on_player_change = on_new_player.clone();
            cx.observe(view, move |view, cx| on_player_change(&view, cx)).detach();
            on_new_player(view, cx);
        });
        cx.spawn(async move |cx| {
            // A notice with no window waits: the pending flag survives until a player is installed.
            while crash_events.recv().await.is_ok() {
                cx.update(|cx| if let Some(view) = desktop_lifecycle::current_view::<Player>(cx) { deliver_crash(&view, cx); });
            }
        }).detach();
        // The window opens asynchronously: everything that needs the player runs once it exists.
        desktop_lifecycle::open_player_window(cx, move |opened, cx| {
        let (window_handle, view) = opened.expect("open player");
        // Closed while the request was finishing: nothing window-bound may start, and the
        // services were already bound to this player where its window was built.
        if window_handle.update(cx, |_, _, _| ()).is_err() { return; }
        #[cfg(feature="ui-tests")]
        ui_crash::run(window_handle, view.clone(), cx);

        #[cfg(feature = "ui-tests")]
        if let Some(directory) = gated_env!("SINGZ_GPUI_DURING_SAVE_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_during_save::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(all(feature="ui-tests",target_os="macos"))]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_DESKTOP_LIFECYCLE_TEST") {
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_desktop_lifecycle::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_PROJECT_KEY_TEST") {
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_project_key::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_DIAGNOSTICS_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_diagnostics::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_ENGINE_SETUP_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_engine_setup::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(all(feature = "ui-tests", target_os = "macos"))]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_ACCESSIBILITY_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_accessibility::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(all(feature = "ui-tests", any(target_os = "macos", target_os = "windows")))]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_ACCESSIBILITY_ROUTES_TEST") { assert!(background && std::env::var_os("SINGZ_MUTE").is_some()); ui_accessibility_routes::run(window_handle, view.clone(), directory.into(), cx); }
        #[cfg(all(feature = "ui-tests", target_os = "macos"))]
        if let Some(directory) = gated_env!("SINGZ_GPUI_SHELL_PARITY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_shell_parity::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_GUIDE_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_quick_start::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_METRONOME_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_metronome::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_LYRICS_EDITOR_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_lyrics_editor::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_LIBRARY_IMPORT_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_library_import::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(all(feature = "ui-tests", target_os = "macos"))]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_DOWNLOADS_E2E") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            assert!(std::env::var_os("SINGZ_GPUI_CONFIG_DIR").is_some());
            downloads_view::e2e::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_PROJECT_PICKER_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_project_picker::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_Q04_TEST"){ assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"), "Q-04 requires background and SINGZ_MUTE=1"); ui_analysis_lyrics_races::run(window_handle,view.clone(),directory.into(),cx); }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_LYRICS_ALIGN_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_lyrics_align::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_LONG_LIBRARY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1")
                && gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref() == Some(std::ffi::OsStr::new("1")));
            ui_long_library::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_OPEN_STEPS_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_open_steps::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_BAR_EDIT_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_bar_edit::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_FIRST_RUN_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_first_run::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_SPACE_FOCUS_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_space_focus::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_PLAYED_EDGE_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_played_edge::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_VOICE_MONITOR_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_voice_monitor::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_SETTINGS_RELAUNCH_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_settings_relaunch::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_BEAT_DETECTION_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_beat_detection::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_LYRICS_SIDEBAR_TEST"){
            assert!(background&&std::env::var_os("SINGZ_MUTE").is_some());
            ui_lyrics_sidebar::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_WHATS_NEW_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_whats_new::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TITLE_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_title::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_MIGRATION_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_migration::run(window_handle, view.clone(), directory.into(), cx);
        } else if let Some(directory) = std::env::var_os("SINGZ_GPUI_SOURCE_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_source::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_MODELS_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_models::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_REVIEW") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_DRIVE_RESTORE_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref()==Some(std::ffi::OsStr::new("1")));
            ui_drive_restore::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_AUDIO_PROVIDER_TEST") {
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                &&gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref()==Some(std::ffi::OsStr::new("1")));
            ui_audio_provider::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_EMPTY_DRIVE_TEST") {
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                &&gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref()==Some(std::ffi::OsStr::new("1")));
            ui_empty_drive::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_DRIVE_RETIREMENT_TEST") {
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                &&gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref()==Some(std::ffi::OsStr::new("1")));
            ui_drive_retirement::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_PLAYBACK_GRAPH_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").as_deref()==Some(std::ffi::OsStr::new("1")));
            ui_playback_graph::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_FEEDBACK_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some());
            ui_training_feedback::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_SONG_KEYBOARD_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some());
            ui_training_song_keyboard::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_PREPARATION_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training_preparation::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_HISTORY_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training_history::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_KEYBOARD_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some());
            ui_training_keyboard::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_RUNNING_KEYBOARD_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some());
            ui_training_running_keyboard::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_RUN_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training_run::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_RECOVERY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1"));
            ui_training_recovery::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_INPUT_RECOVERY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some());
            ui_training_input_recovery::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_RECORDING_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some() && !integration::fixture_mode());
            ui_training_recording::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_RECORDING_RECOVERY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some()
                && !integration::fixture_mode());
            ui_training_recording_recovery::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_RECORDING_PUBLICATION_RECOVERY_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1")
                && std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE").is_some()
                && !integration::fixture_mode());
            ui_recording_publication_recovery::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_TRANSPORT_LEGS_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_transport_legs::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_TRANSPORT_TIMING_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_transport_timing::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_CARRY_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_carry_line::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_STEM_EXPORT_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_stem_export::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_EMPTY_PROJECT_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_empty_project::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_CUSTOM_TRACK_TEST"){
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_custom_tracks::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_PROJECT_DELETE_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1") && !integration::fixture_mode());
            ui_project_delete::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_AUDIO_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training_audio::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_TRAINING_CAPTURE_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_training_capture::run(directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_LOCALE_TEST") {
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_locale::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature="ui-tests")]
        if let Some(directory)=std::env::var_os("SINGZ_GPUI_DRIVE_TEST") {
            assert!(background&&std::env::var("SINGZ_MUTE").as_deref()==Ok("1")&&!integration::fixture_mode());
            ui_drive::run(window_handle,view.clone(),directory.into(),cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = gated_env!("SINGZ_GPUI_UI_VOICE_TAKES") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_voice_takes::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_MICROPHONE_TEST") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_microphone::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_AUDIO_RECOVERY") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref()==Ok("1") && !integration::fixture_mode());
            ui_audio_recovery::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_AUDIO_SETTINGS") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_audio_settings::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_NATIVE_LYRICS") {
            assert!(background && std::env::var_os("SINGZ_MUTE").is_some());
            ui_native_lyrics::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_INTEGRATION_TEST") {
            assert!(background, "Native integration requires background mode");
            ui_integration::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_PERF_SCENARIO") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            let directory=std::path::PathBuf::from(directory);
            if directory.join("wp1-auto-crash").is_file() {
                ui_project_lifecycle::run(window_handle,view.clone(),directory,cx);
            }else {ui_perf_scenario::run(window_handle, view.clone(), directory, cx);}
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_REMOTE") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_remote::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_FRAMES_VISIBLE") {
            assert!(!background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1"));
            ui_perf_scenario::run_visible(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_UI_SMOKE") {
            assert!(background, "UI smoke requires background mode");
            ui_smoke::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_REVIEW_CAPTURE") {
            assert!(background, "UI review requires background mode");
            ui_review::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_LOG_REVIEW") {
            assert!(background);
            ui_log_review::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_LYRICS_REVIEW") {
            assert!(background, "Lyrics review requires background mode");
            ui_lyrics_review::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_LYRICS_SCROLL_TEST") {
            assert!(background && std::env::var("SINGZ_MUTE").as_deref() == Ok("1") && integration::fixture_mode());
            ui_lyrics_scroll::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(directory) = std::env::var_os("SINGZ_GPUI_LIBRARY_REVIEW") {
            assert!(background, "Library review requires background mode");
            ui_library_review::run(window_handle, view.clone(), directory.into(), cx);
        }
        #[cfg(feature = "ui-tests")]
        if let Some(output) = gated_env!("SINGZ_GPUI_OFFSCREEN_BENCHMARK") {
            assert!(background, "Offscreen benchmark requires background mode");
            ui_benchmark::run(window_handle, view.clone(), output.into(), cx);
        }
        #[cfg(not(feature = "ui-tests"))]
        let _ = (window_handle, view);
        if !background {
            cx.activate(true);
        }
        });
    });
}
