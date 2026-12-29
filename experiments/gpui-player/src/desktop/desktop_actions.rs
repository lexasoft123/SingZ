//! Shared native desktop actions for window controls, menus and application exit.
use super::*;

const SAVE_EXIT_WAIT: Duration = Duration::from_secs(3);
const SAVE_EXIT_CLEANUP_WAIT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy)]
pub(super) struct SaveExit {
    requested: DesktopExit,
    deadline: Instant,
    cancelled_job: Option<u64>,
    waiting_for_export: bool,
}

#[derive(Clone, Copy)]
pub(super) enum DesktopExit {
    Quit,
    Close(AnyWindowHandle),
}

impl DesktopExit {
    pub(super) fn apply(self, cx: &mut App) {
        match self {
            Self::Quit => {
                desktop_lifecycle::cancel_open(cx);
                cx.quit();
            }
            Self::Close(window) => { let _ = window.update(cx, |_, window, _| window.remove_window()); }
        }
    }
}

impl Player {
    pub(super) fn request_desktop_exit(&mut self, exit: DesktopExit, cx: &mut Context<Self>) {
        if let Some(queued) = &mut self.exit_after_save {
            if matches!(exit, DesktopExit::Quit) { queued.requested = exit; }
            return;
        }
        let waiting_for_export = self.stem_export_save_conflicts() && self.has_queued_project_save();
        if self.save_in_flight() || waiting_for_export {
            self.exit_after_save = Some(SaveExit {
                requested: exit,
                deadline: Instant::now() + SAVE_EXIT_WAIT,
                cancelled_job: None,
                waiting_for_export,
            });
            if waiting_for_export {
                self.detach_stem_export(cx);
            }
            cx.notify();
            return;
        }
        self.finish_desktop_exit(exit, cx);
    }

    pub(super) fn can_dispatch_save_on_exit(&self) -> bool {
        self.exit_after_save.is_none_or(|pending| {
            pending.waiting_for_export && Instant::now() < pending.deadline
        })
    }

    pub(super) fn finishing_export_save_on_exit(&self) -> bool {
        self.exit_after_save.is_some_and(|pending| pending.waiting_for_export)
    }

    pub(super) fn has_queued_project_save(&self) -> bool {
        self.metronome_flight.metronome_save_requested
            || self.transport_flight.native_rate_save_requested
            || self.carry_flight.carry_save_requested
            || self.region.save_requested
    }

    pub(super) fn poll_exit_after_save(&mut self, cx: &mut Context<Self>) {
        let Some(mut pending) = self.exit_after_save else { return; };
        let now = Instant::now();
        if pending.waiting_for_export {
            if self.save_in_flight() {
                // Once the queued Save is admitted, give it the normal exit budget.
                pending.waiting_for_export = false;
                pending.deadline = now + SAVE_EXIT_WAIT;
                self.exit_after_save = Some(pending);
            } else if self.has_queued_project_save() && now < pending.deadline {
                return;
            }
        }
        if let Some(job) = pending.cancelled_job {
            let retired = self.source_service.as_ref().is_none_or(|source| source.retired(job));
            if !retired && now < pending.deadline { return; }
            if !retired {
                diagnostics::event("projects", "Save cleanup exceeded the exit deadline; staging will be checked on startup",
                    diagnostics::Level::Warn);
                if let Some(source) = self.source_service.take() {
                    cx.background_spawn(async move { drop(source) }).detach();
                }
            }
        } else if self.save_in_flight() {
            if now < pending.deadline { return; }
            if self.source_saving && let (Some(job), Some(source)) = (self.source_job, &self.source_service) {
                let recovery = self.project.as_ref().filter(|_| self.source_working)
                    .map(|project| (project.dir.as_path(), self.source_target.as_ref()));
                if let Err(error) = source.interrupt_save(job, recovery) {
                    diagnostics::failure("projects", diagnostics::Level::Warn, "Could not mark working copy for reopening", &error);
                }
                pending.cancelled_job = Some(job);
                pending.deadline = now + SAVE_EXIT_CLEANUP_WAIT;
                self.exit_after_save = Some(pending);
                return;
            }
        }
        self.exit_after_save = None;
        self.finish_desktop_exit(pending.requested, cx);
    }

    fn finish_desktop_exit(&mut self, exit: DesktopExit, cx: &mut Context<Self>) {
        if self.desktop_exit.is_some() {
            // A quit requested while the window is closing still quits the app.
            if matches!(exit, DesktopExit::Quit) { self.desktop_exit = Some(exit); }
            return;
        }
        if self.save_edits.epoch == self.native_epoch && !self.save_edits.tracks.is_empty() {
            self.save_edits.tracks.clear();
            diagnostics::event("projects", i18n::t("app.tracks.queuedNotApplied"), diagnostics::Level::Warn);
        }
        self.retain_source_edits();
        let Some(backend) = self.backend.take() else {
            cx.defer(move |cx| exit.apply(cx));
            return;
        };
        self.desktop_exit = Some(exit);
        // GPUI's app-quit observer has a shorter deadline than a native
        // retirement. Finish and publish pending takes before asking GPUI to
        // quit or destroy the window, while the foreground can still run.
        let stopped = cx.background_spawn(async move { drop(backend) });
        cx.spawn(async move |player, cx| {
            stopped.await;
            if let Ok(Some(exit)) = player.update(cx, |this, _| this.desktop_exit.take()) {
                let _ = cx.update(|cx| exit.apply(cx));
            }
        }).detach();
    }

    pub(super) fn enter_desktop_catalog(&mut self, cx:&mut Context<Self>) {
        self.cancel_pending_voice_capture();
        self.restart_cycle.observe_component(false);
        self.transport.update(cx,|transport,cx|transport.set_output_mounted(false,self.master_volume,cx));
        if self.project.is_some() {self.native_command("pause".into(),cx);}
        if self.backend.is_none() {self.playing=false;}
        self.songs_catalog=true;
        self.screen=Screen::Library;
        // Retain the current rows until the authoritative worker scan arrives.
        if let Some(backend)=&self.backend {backend.catalog();}
        cx.notify();
    }
    pub(super) fn desktop_woke(&mut self, _cx: &mut Context<Self>) {
        if self.desktop_shutdown_done {
            return;
        }
        if let Some(service) = &self.drive_service {
            if let Err(error) = service.notify_wake() {
                diagnostics::event(
                    "drive",
                    format!("Could not queue wake recovery: {error}"),
                    diagnostics::Level::Warn,
                );
            }
        }
    }

    pub(super) fn open_desktop_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.screen != Screen::Settings {
            self.toggle_desktop_settings(window, cx);
        }
    }

    /// Use the same route for the header gear and the desktop Settings command.
    /// A menu command must not navigate behind an overlay that owns user input.
    pub(super) fn toggle_desktop_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.desktop_shutdown_done
            || self.notice.is_some()
            || self.project_delete.read(cx).is_open()
            || self.lyrics_editor_open
            || self.project_picker_open
            || self.drive_projects_open
            || self.library_import_open
            || self.stem_export_open
            || self.voice_settings_open()
            || self.engine_setup.read(cx).is_open()
            || self.whats_new.read(cx).is_open()
            || self.quick_start.read(cx).is_open()
            || self.track_rename.is_some()
            || self.header.read(cx).is_editing()
            || matches!(self.screen, Screen::Log | Screen::Models)
        {
            return;
        }

        self.cancel_delete_inspection();
        self.language_menu
            .update(cx, |menu, cx| menu.close(window, cx));
        if let Some(backend) = &self.backend {
            backend.inventory();
        }
        if self.screen == Screen::Settings {
            self.screen = self.previous_screen;
            diagnostics::info("app", "Settings closed");
        } else {
            self.cancel_pending_voice_capture();
            self.settings
                .update(cx, |settings, cx| settings.on_open(cx));
            self.previous_screen = self.screen;
            self.screen = Screen::Settings;
            diagnostics::info("app", "Settings opened");
        }
        if self.screen != Screen::Training {
            self.pause_practice(cx);
        }
        self.last = Instant::now();
        cx.notify();
    }

    /// Application Quit and final window release share one graceful teardown.
    /// Each owned worker drains through its existing Drop implementation.
    pub(super) fn shutdown_desktop(&mut self, cx: &mut App) {
        if self.desktop_shutdown_done {
            return;
        }
        self.desktop_shutdown_done = true;
        waveform::shutdown_measurements();
        self.downloads.update(cx, |downloads, _| downloads.shutdown());
        if let Some(store) = &mut self.desktop_window_state {
            store.flush();
        }

        self.record_completed_practice();
        if self.training_profile_sent.is_some() {
            if let Some(store) = &self.training_store {
                let screen = self.training.read(cx);
                let (preferences, controls) = screen.profile();
                let controls = (!screen.controls_need_recovery() && store.snapshot().controls_error.is_none()).then_some(controls);
                store.preferences(preferences, controls);
            }
        }
        self.microphone.take();
        self.training_recording_store.take();
        self.stem_export_service.take();
        self.backend.take();
        self.training_store.take();
        self.model_service.take();
        self.source_service.take();
        self.engine_setup_checker.take();
        self.drive_restore_service.take();
        self.drive_service.take();
        self.project_library_service.take();
        self.release_service.take();
        crate::analyze_provenance::shutdown();
        diagnostics::event("app", "Native desktop stopped.", diagnostics::Level::Info);
        self.diagnostics.take();
    }
}
