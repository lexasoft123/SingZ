//! The voice strip's input picker, input meter and clip light, status line, take level fader and
//! Voice track settings dialog (VoiceStrip.tsx, VoiceTrackSettings.tsx). State, scales and wording
//! are in `voice_strip_model`; the capture requests go through the same voice queue as the takes.
use super::*;
use super::lane_ui::{glint, hint, hint_for_focus, icon, icon_button};
use crate::voice_strip_model::{self as model, CaptureIntent, Failure, InputOption, Meter, Perm, RecordBlock, Text};
use gpui_kit::accesskit::Role;

actions!(singz_voice_settings, [NextFocus, PreviousFocus]);

const METER_EVERY: Duration = Duration::from_millis(50);
/// Electron waits 150 ms after the last effect change before it conforms again (scheduleLaneConform).
const EFFECTS_QUIET: Duration = Duration::from_millis(150);

pub(super) fn text(text: &Text) -> String {
    let args: Vec<(&str, String)> = text.args.iter().map(|(key, value)| (*key, value.clone())).collect();
    i18n::tv(text.key, &args)
}

/// What a record or input failure leaves on the strip.
pub(super) struct Strip {
    inputs: Option<Vec<InputOption>>,
    default_input: Option<String>,
    inputs_rx: Option<voice::Responses>,
    pub(super) refresh: model::Refresh,
    /// A delete was confirmed by the lane; the file job that follows announces it once it has listed.
    pub(super) discard_announce: bool,
    pub(super) perm: Perm,
    perm_rx: Option<voice::Responses>,
    pub(super) picker_open: bool,
    /// Where the input pill was last painted: a press on it is its own toggle, not an outside press.
    pill_bounds: Rc<Cell<Bounds<Pixels>>>,
    window_height: Rc<Cell<Pixels>>,
    picker_active: usize,
    picker_focus: FocusHandle,
    meter: Meter,
    meter_display: Meter,
    meter_rx: Option<voice::Responses>,
    meter_at: Option<Instant>,
    meter_draw_at: Option<Instant>,
    level_focus: FocusHandle,
    pub(super) settings_open: bool,
    settings_focus: FocusHandle,
    /// The dialog asked for focus; the player root serves it once, after its own focus handling.
    settings_focus_wanted: bool,
    gear_focus: FocusHandle,
    follow_focus: FocusHandle,
    offset_focus: FocusHandle,
    formants_focus: FocusHandle,
    done_focus: FocusHandle,
    dialog_speaker_focus: FocusHandle,
    empty_effects: Vec<Effect>,
    /// The dialog's own sliders: the strip's are drawn at the same time, behind the dialog.
    dialog_monitor_focus: FocusHandle,
    dialog_level_focus: FocusHandle,
    effects_due: Option<(Instant, Vec<Effect>)>,
    /// The current error came from recording or the input (it offers Retry), not from the take lane.
    pub(super) record_failed: bool,
    /// The take that was recording when the input was lost, as the seconds it kept.
    pub(super) kept_sec: f64,
    /// The monitor's input when it started, to tell when a take records another one.
    monitor_input: Option<(String, usize)>,
    monitor_was_on: bool,
    monitor_on: bool,
}

impl Strip {
    pub(super) fn new(cx: &mut App) -> Self {
        cx.bind_keys([
            KeyBinding::new("tab", NextFocus, Some("SingZVoiceSettings")),
            KeyBinding::new("shift-tab", PreviousFocus, Some("SingZVoiceSettings")),
        ]);
        Self {
            inputs: None,
            default_input: None,
            inputs_rx: None,
            refresh: model::Refresh::default(),
            discard_announce: false,
            perm: Perm::Unknown,
            perm_rx: None,
            picker_open: false,
            pill_bounds: Rc::new(Cell::new(Bounds::default())),
            window_height: Rc::new(Cell::new(px(0.))),
            picker_active: 0,
            picker_focus: cx.focus_handle().tab_stop(true),
            meter: Meter::default(),
            meter_display: Meter::default(),
            meter_rx: None,
            meter_at: None,
            meter_draw_at: None,
            level_focus: cx.focus_handle().tab_stop(true),
            settings_open: false,
            settings_focus: cx.focus_handle(),
            settings_focus_wanted: false,
            gear_focus: cx.focus_handle().tab_stop(true),
            follow_focus: cx.focus_handle().tab_stop(true),
            offset_focus: cx.focus_handle().tab_stop(true),
            formants_focus: cx.focus_handle().tab_stop(true),
            done_focus: cx.focus_handle().tab_stop(true),
            dialog_speaker_focus: cx.focus_handle().tab_stop(true),
            empty_effects: default_effects(),
            dialog_monitor_focus: cx.focus_handle().tab_stop(true),
            dialog_level_focus: cx.focus_handle().tab_stop(true),
            effects_due: None,
            record_failed: false,
            kept_sec: 0.,
            monitor_input: None,
            monitor_was_on: false,
            monitor_on: false,
        }
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn snapshot(&self) -> serde_json::Value {
        serde_json::json!({
            "inputs": self.inputs.as_ref().map(Vec::len), "perm": format!("{:?}", self.perm),
            "picker": self.picker_open, "settings": self.settings_open,
            "meterClipped": self.meter.clipped, "meterDb": self.meter.db,
        })
    }

    pub(super) fn reset_for_song(&mut self) {
        self.refresh.take_capture();
        self.picker_open = false;
        self.settings_open = false;
        self.effects_due = None;
        self.record_failed = false;
        self.discard_announce = false;
        self.empty_effects = default_effects();
    }

    fn inputs_missing(&self) -> bool {
        self.inputs.as_ref().is_some_and(Vec::is_empty)
    }

    fn move_settings_focus(&self, backwards: bool, effects_enabled: bool, follow_on: bool, speaker_enabled: bool, w: &mut Window, cx: &mut App) {
        let mut order = vec![&self.dialog_monitor_focus, &self.dialog_level_focus];
        if effects_enabled {
            order.push(&self.follow_focus);
            if follow_on {
                order.extend([&self.offset_focus, &self.formants_focus]);
            }
        }
        order.push(&self.done_focus);
        if speaker_enabled { order.push(&self.dialog_speaker_focus); }
        let current = order.iter().position(|focus| focus.is_focused(w));
        let next = match current {
            Some(i) if backwards => (i + order.len() - 1) % order.len(),
            Some(i) => (i + 1) % order.len(),
            None if backwards => order.len() - 1,
            None => 0,
        };
        order[next].focus(w, cx);
    }
}

/// The input list opens upward unless only the space below is larger, and never
/// gets taller than the space it has inside the window.
fn list_space(above: Pixels, below: Pixels) -> (bool, Pixels) {
    let upward = above >= px(280.) || above >= below;
    (upward, (if upward { above } else { below }).min(px(280.)).max(px(64.)))
}

impl Player {
    /// Ask the helper for its inputs and the microphone permission; `request` shows the system prompt.
    pub(super) fn refresh_voice_inputs(&mut self, request: bool) {
        if self.voice_takes.capture_busy() {
            return;
        }
        let strip = &self.voice_takes.strip;
        let (want_inputs, want_perm) = (strip.inputs_rx.is_none(), strip.perm_rx.is_none());
        if want_inputs {
            self.request_voice_input_list();
        }
        if want_perm {
            let command = voice::protocol::Command::Permission { request };
            if let Ok(receiver) = self.voice_command(Request::Native(command)) {
                self.voice_takes.strip.perm_rx = Some(receiver);
            }
        }
    }

    fn request_voice_input_list(&mut self) -> bool {
        self.voice_takes.strip.refresh.requested();
        let result = self.voice_command(Request::Native(voice::protocol::Command::Inputs));
        let strip = &mut self.voice_takes.strip;
        match result {
            Ok(receiver) => {
                strip.inputs_rx = Some(receiver);
                true
            }
            Err(_) => {
                strip.refresh.failed();
                false
            }
        }
    }

    pub(super) fn refresh_before_voice_capture(&mut self, intent: CaptureIntent) -> bool {
        let strip = &mut self.voice_takes.strip;
        if !strip.refresh.defer_capture(
            intent, strip.inputs.as_deref().unwrap_or(&[]), &self.mic_prefs.input, self.mic_prefs.channel,
        ) {
            return false;
        }
        // Even a list already in flight could have been read before the input was plugged in.
        if self.request_voice_input_list() {
            return true;
        }
        self.voice_takes.strip.refresh.take_capture();
        false
    }

    /// Everything the strip polls besides the takes themselves; true when it must redraw.
    pub(super) fn poll_voice_strip(&mut self, monitor_on: bool, cx: &mut Context<Self>) -> bool {
        let mut changed = false;
        self.voice_takes.strip.monitor_on = monitor_on;
        self.note_monitor_input(monitor_on);
        let busy = self.voice_takes.capture_busy();
        let in_flight = self.voice_takes.strip.inputs_rx.is_some();
        if self.voice_takes.strip.refresh.request(busy, in_flight) {
            self.refresh_voice_inputs(false);
        }
        if let Some(result) = self.voice_takes.strip.inputs_rx.as_ref().and_then(receive) {
            self.voice_takes.strip.inputs_rx = None;
            if let Ok(Response::Native(reply)) = result && reply["ok"] == true {
                let strip = &mut self.voice_takes.strip;
                strip.inputs = Some(model::parse_inputs(&reply));
                strip.default_input = reply["devices"]
                    .as_array()
                    .and_then(|devices| devices.iter().find(|device| device["isDefault"] == true))
                    .and_then(|device| device["uid"].as_str())
                    .map(str::to_owned);
            } else {
                self.voice_takes.strip.refresh.failed();
            }
            if let Some(intent) = self.voice_takes.strip.refresh.take_capture() {
                self.resume_voice_capture(intent, cx);
            }
            changed = true;
        }
        if let Some(result) = self.voice_takes.strip.perm_rx.as_ref().and_then(receive) {
            self.voice_takes.strip.perm_rx = None;
            if let Ok(Response::Native(reply)) = result {
                let was = self.voice_takes.strip.perm;
                let perm = Perm::parse(&reply);
                self.voice_takes.strip.perm = perm;
                if perm == Perm::Granted && was == Perm::Denied {
                    a11y::announce(i18n::t("player.voice.announceGranted"));
                }
            }
            changed = true;
        }
        // An input chosen (or a device that came or went) while armed: arm the one a take would use now,
        // so the meter reads it.
        let busy = self.voice_takes.capture_busy();
        let in_flight = self.voice_takes.strip.inputs_rx.is_some();
        if self.voice_takes.strip.refresh.rearm(busy, in_flight) && self.voice_takes.recording_at.is_none() {
            let wanted = self.voice_input();
            if self.voice_takes.armed.as_ref().is_some_and(|armed| *armed != wanted) {
                self.arm_take(true, cx);
                changed = true;
            }
        }
        changed |= self.poll_voice_meter(cx.reduce_motion());
        // While the strip holds the input, Settings' preview shows the strip's level instead of
        // opening the microphone a second time.
        let shared = (self.screen == Screen::Settings && self.strip_live()).then_some(self.voice_takes.strip.meter.db);
        self.settings.update(cx, |settings, cx| settings.set_voice_shared(shared, cx));
        changed |= self.pump_effects(cx);
        changed
    }

    fn poll_voice_meter(&mut self, reduce_motion: bool) -> bool {
        let live = self.strip_live();
        let strip = &mut self.voice_takes.strip;
        let mut changed = false;
        if let Some(result) = strip.meter_rx.as_ref().and_then(receive) {
            strip.meter_rx = None;
            let now = Instant::now();
            let dt = strip.meter_at.map_or(0., |at| now.duration_since(at).as_secs_f64());
            strip.meter_at = Some(now);
            let reading = match result {
                Ok(Response::Native(reply)) => reply["peakDb"].as_f64(),
                _ => None,
            };
            if let Some(wave) = &mut self.voice_takes.live {
                wave.sample(reading);
                changed = true;
            }
            strip.meter.feed(reading, dt);
        }
        if !live {
            let dark = Meter { clipped: strip.meter.clipped, ..Meter::default() };
            if strip.meter != dark {
                strip.meter.idle();
                changed = true;
            }
            strip.meter_at = None;
            if strip.meter_display != strip.meter {
                strip.meter_display = strip.meter;
                changed = true;
            }
            return changed;
        }
        let refresh_display = !reduce_motion
            || strip.meter_draw_at.is_none_or(|at| at.elapsed() >= Duration::from_millis(250));
        if refresh_display && model::meter_look(&strip.meter_display, live) != model::meter_look(&strip.meter, live) {
            strip.meter_display = strip.meter;
            strip.meter_draw_at = Some(Instant::now());
            changed = true;
        }
        let due = strip.meter_at.is_none_or(|at| at.elapsed() >= METER_EVERY);
        if strip.meter_rx.is_none() && due {
            if let Ok(receiver) = self.voice_command(Request::Native(voice::protocol::Command::CaptureStats)) {
                self.voice_takes.strip.meter_rx = Some(receiver);
                if self.voice_takes.strip.meter_at.is_none() {
                    self.voice_takes.strip.meter_at = Some(Instant::now());
                }
            }
        }
        changed
    }

    /// The input is open for something: armed, recording or monitored.
    fn strip_live(&self) -> bool {
        let takes = &self.voice_takes;
        takes.armed.is_some() || takes.recording_at.is_some() || takes.strip.monitor_on
    }

    /// A failed record or input request: the typed reason decides the text and what is blocked.
    pub(super) fn classify_take_error(&mut self, error: &str, default_key: &'static str) -> &'static str {
        if default_key == "player.voice.laneFailed" {
            self.voice_takes.strip.record_failed = false;
            return model::lane_failure_key(error);
        }
        let failure = model::classify_failure(error);
        self.voice_takes.strip.record_failed = true;
        if failure == Failure::Permission {
            self.voice_takes.strip.perm = Perm::Denied;
        }
        model::failure_key(failure)
    }

    pub(super) fn record_block(&self) -> Option<RecordBlock> {
        let takes = &self.voice_takes;
        model::record_block(&model::Gate {
            song: takes.song.is_some(),
            starting: takes.capture.is_some() || takes.waiting_for_play.is_some() || takes.strip.refresh.capture_pending(),
            error: takes.strip.record_failed && takes.error.is_some(),
            perm: takes.strip.perm,
            inputs_missing: takes.strip.inputs_missing(),
        })
    }

    /// The monitor is on while a take records another input than the monitor's own.
    fn monitor_other_input(&self) -> bool {
        let strip = &self.voice_takes.strip;
        let Some((uid, channel)) = &strip.monitor_input else {
            return false;
        };
        strip.monitor_on
            && self.voice_takes.recording_at.is_some()
            && self.voice_takes.armed.as_ref().is_some_and(|armed| (&armed.0, armed.1 as usize) != (uid, *channel))
    }

    /// The input a take records from: the one the picker shows. A saved device that is gone does not
    /// block recording; the strip uses the first input there is, as Electron does, and the saved
    /// preference stays for when the device is back.
    pub(super) fn voice_input(&self) -> (String, u32) {
        let strip = &self.voice_takes.strip;
        let options = strip.inputs.as_deref().unwrap_or(&[]);
        model::effective_input(options, &self.mic_prefs.input, self.mic_prefs.channel, strip.default_input.as_deref())
    }

    /// Devices or the saved input changed (the inventory, the preference, the picker): the strip's list
    /// is stale, and an armed input is compared again once the fresh list is in.
    pub(crate) fn voice_inputs_changed(&mut self) {
        self.voice_takes.strip.refresh.changed();
    }

    /// Remember the input the monitor started with (called from the poll when the monitor turns on).
    pub(super) fn note_monitor_input(&mut self, on: bool) {
        let input = self.voice_input();
        let strip = &mut self.voice_takes.strip;
        if on && !strip.monitor_was_on {
            strip.monitor_input = Some((input.0, input.1 as usize));
        }
        if !on {
            strip.monitor_input = None;
        }
        strip.monitor_was_on = on;
    }

    pub(super) fn choose_voice_input(&mut self, uid: String, channel: usize, cx: &mut Context<Self>) {
        self.voice_takes.strip.picker_open = false;
        if self.voice_takes.capture_busy() {
            return;
        }
        // Settings owns the saved preference (Audio section); the strip writes the same one.
        self.settings.update(cx, |settings, cx| settings.choose_input(uid, channel, cx));
        cx.notify();
    }

    /// The status line under the strip: the first thing that needs the singer's attention.
    pub(super) fn voice_status(&self, cx: &App) -> Option<StatusLine> {
        let takes = &self.voice_takes;
        let strip = &takes.strip;
        if let Some(key) = takes.error.filter(|_| strip.record_failed || takes.lane != LaneState::Error) {
            let time = super::lane_ui::tenths(strip.kept_sec);
            let action = strip.record_failed.then_some(StatusAction::Retry);
            let tone = if strip.record_failed { Tone::Error } else { Tone::Plain };
            return Some(StatusLine { id: "take-status", tone, text: i18n::tv(key, &[("time", time)]), action });
        }
        let view = self.settings.read(cx).voice_view();
        // A monitor that could not start, or lost its device: the same line Electron raises as a monitor error.
        if !view.on && !view.pending && view.reason.is_some_and(crate::voice_monitor_ui::Reason::retryable) {
            return Some(StatusLine {
                id: "take-status",
                tone: Tone::Error,
                text: i18n::t("player.voice.errMonitor"),
                action: Some(StatusAction::RetryMonitor),
            });
        }
        if strip.perm == Perm::Denied {
            return Some(StatusLine::warn("take-status", i18n::t("player.voice.permNeeded"), Some(StatusAction::Allow)));
        }
        if strip.inputs_missing() {
            return Some(StatusLine::warn("take-status", i18n::t("player.voice.inputMissing"), Some(StatusAction::CheckAgain)));
        }
        if view.on && view.feedback_risk {
            return view.warnings.first().map(|text| StatusLine::warn("take-monitor-warning", text.clone(), None));
        }
        if self.monitor_other_input() {
            return Some(StatusLine::warn("take-status", i18n::t("player.voice.monitorOtherInput"), None));
        }
        if view.on {
            return view.warnings.first().map(|text| StatusLine::warn("take-monitor-warning", text.clone(), None));
        }
        None
    }

    pub(super) fn voice_status_row(&self, line: StatusLine, cx: &mut Context<Self>) -> Div {
        let color = match line.tone {
            Tone::Error => rgb(0xff7a5c),
            Tone::Warn => rgb(ACCENT),
            Tone::Plain => rgb(DIM),
        };
        let button = line.action.map(|action| {
            let (id, key) = match action {
                StatusAction::Retry | StatusAction::RetryMonitor => ("take-error-retry", "player.voice.retry"),
                StatusAction::Allow => ("take-allow-mic", "player.voice.permBtn"),
                StatusAction::CheckAgain => ("take-check-inputs", "player.voice.inputBtn"),
            };
            let label = i18n::t(key);
            self.take_button(id, label.clone(), label, false).on_click(cx.listener(move |this, _, _, cx| {
                match action {
                    StatusAction::Retry => {
                        a11y::announce(i18n::t("player.voice.announceRetried"));
                        this.voice_takes.error = None;
                        this.voice_takes.strip.record_failed = false;
                        this.refresh_voice_inputs(false);
                    }
                    StatusAction::RetryMonitor => this.settings.update(cx, |settings, cx| settings.voice_toggle(cx)),
                    StatusAction::Allow => this.refresh_voice_inputs(true),
                    StatusAction::CheckAgain => this.refresh_voice_inputs(false),
                }
                cx.notify();
            }))
        });
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .min_w_0()
            .child(
                a11y::text_region(line.id, line.text.clone())
                    .min_w_0().truncate().text_size(px(11.))
                    .text_color(color)
                    .child(line.text),
            )
            .children(button)
    }

    fn input_label(&self) -> (String, bool) {
        let strip = &self.voice_takes.strip;
        let options = strip.inputs.as_deref().unwrap_or(&[]);
        let selected = model::selected_input(options, &self.mic_prefs.input, self.mic_prefs.channel, strip.default_input.as_deref());
        match selected {
            _ if strip.perm == Perm::Denied => (i18n::t("player.voice.inputPerm"), false),
            Some(option) => (text(&option.text), true),
            None => (i18n::t("player.voice.inputNone"), false),
        }
    }

    /// The input picker: a pill with the chosen input and a list of every device channel.
    pub(super) fn voice_input_picker(&self, cx: &mut Context<Self>) -> Div {
        let strip = &self.voice_takes.strip;
        let (label, has_input) = self.input_label();
        let locked = self.voice_takes.capture_busy() || self.voice_takes.editing();
        let usable = has_input && !locked;
        let name = format!("{}: {label}", i18n::t("player.voice.input"));
        let button = self.track_probe(
            "take-input".into(),
            self.voice_lane_focus("take-input", hint(a11y::button(
                div().id("take-input").h(px(22.)).w_full().flex().items_center()
                    .justify_between().gap(px(5.)).pl(px(8.)).pr(px(8.))
                    .bg(rgb(0x1b1814)).border_1().border_color(rgba(0xfff0d614))
                    .rounded(px(6.)).text_size(px(11.)).text_color(rgb(TEXT))
                    .when(usable, |d| d.cursor(CursorStyle::PointingHand).hover(|s| s.border_color(rgba(0xfff0d633))))
                    .child(div().min_w_0().truncate().child(label.clone()))
                    .child(div().flex_none().text_size(px(10.)).text_color(rgb(DIM)).child("▾")),
                name,
            ).aria_expanded(strip.picker_open).when(!usable, |d| d.a11y_synthetic_children(|b| b.parent_node().set_disabled()))
                .when(!usable, |d| d.opacity(0.5)), label), usable)
            .on_click(cx.listener(move |this, _, w, cx| {
                if !usable && !this.voice_takes.strip.picker_open {
                    // No input listed (or the first request failed): the click asks again.
                    if !this.voice_takes.capture_busy() && !this.voice_takes.editing() {
                        this.refresh_voice_inputs(false);
                    }
                    return;
                }
                this.refresh_voice_inputs(false);
                let strip = &mut this.voice_takes.strip;
                strip.picker_open = !strip.picker_open;
                strip.picker_active = 0;
                if strip.picker_open {
                    strip.picker_focus.focus(w, cx);
                }
                cx.notify();
            })),
        );
        let bounds = strip.pill_bounds.clone();
        let window_height = strip.window_height.clone();
        div()
            .relative()
            .child(button)
            .child(
                canvas(
                    move |b, window, _| {
                        bounds.set(b);
                        window_height.set(window.viewport_size().height);
                        b
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
            .when(strip.picker_open, |d| d.child(deferred(self.input_popup(cx)).with_priority(120)))
    }

    fn input_popup(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let strip = &self.voice_takes.strip;
        let options = strip.inputs.clone().unwrap_or_default();
        let chosen = model::selected_input(&options, &self.mic_prefs.input, self.mic_prefs.channel, strip.default_input.as_deref())
            .map(|option| (option.uid.clone(), option.channel));
        let mut rows = div().flex().flex_col();
        let mut group: Option<&str> = None;
        for (index, option) in options.iter().enumerate() {
            if option.grouped && group != Some(option.device.as_str()) {
                rows = rows.child(
                    div()
                        .px(px(8.))
                        .pt(px(6.))
                        .text_size(px(11.))
                        .text_color(rgb(FAINT))
                        .child(option.device.clone()),
                );
            }
            group = option.grouped.then_some(option.device.as_str());
            let on = chosen.as_ref().is_some_and(|(uid, channel)| *uid == option.uid && *channel == option.channel);
            let (uid, channel) = (option.uid.clone(), option.channel);
            let row = singz_uikit::select_option(("take-input-option", index), text(&option.text), on)
                .when(strip.picker_active == index, |d| d.border_1().border_color(rgb(ACCENT)))
                .on_click(cx.listener(move |this, _, _, cx| this.choose_voice_input(uid.clone(), channel, cx)));
            rows = rows.child(self.track_probe(format!("take-input-pick-{index}"), row));
        }
        let pill = strip.pill_bounds.get();
        let (upward, height) = list_space(pill.top() - px(12.), strip.window_height.get() - pill.bottom() - px(12.));
        // The uikit popup is anchored below: free its top edge.
        singz_uikit::scrolling_select_popup("take-input-list")
            .absolute()
            .top_auto()
            .when(upward, |d| d.bottom_full().mt(px(0.)).mb(px(4.)))
            .when(!upward, |d| d.top_full().mt(px(4.)))
            .max_h(height)
            .left_0()
            .w(px(280.))
            .track_focus(&strip.picker_focus)
            .on_mouse_down_out(cx.listener(|this, event: &MouseDownEvent, _, cx| {
                // A press on the pill itself is its toggle (it closes the list); closing here too would
                // let the click that follows reopen it.
                if this.voice_takes.strip.pill_bounds.get().contains(&event.position) {
                    return;
                }
                this.voice_takes.strip.picker_open = false;
                cx.notify();
            }))
            .on_key_down(cx.listener(move |this, event: &KeyDownEvent, _, cx| {
                let count = this.voice_takes.strip.inputs.as_ref().map_or(0, Vec::len);
                let strip = &mut this.voice_takes.strip;
                match event.keystroke.key.as_str() {
                    "escape" => strip.picker_open = false,
                    "down" => strip.picker_active = (strip.picker_active + 1).min(count.saturating_sub(1)),
                    "up" => strip.picker_active = strip.picker_active.saturating_sub(1),
                    "enter" | "space" => {
                        let pick = strip.inputs.as_ref().and_then(|options| options.get(strip.picker_active)).map(|o| (o.uid.clone(), o.channel));
                        if let Some((uid, channel)) = pick {
                            this.choose_voice_input(uid, channel, cx);
                        }
                    }
                    _ => return,
                }
                cx.stop_propagation();
                cx.notify();
            }))
            .child(rows)
    }

    /// The input meter, with its peak marker, and the clip light that a click resets.
    pub(super) fn voice_meter(&self, cx: &mut Context<Self>) -> Div {
        let strip = &self.voice_takes.strip;
        let live = self.strip_live();
        let (lit, peak) = strip.meter_display.segments(live);
        let tip = text(&model::meter_tip(&strip.meter_display, live));
        let value = if strip.meter_display.silent(live) { i18n::t("player.voice.meterNoSignal") } else { tip.clone() };
        let segments = (0..model::SEGMENTS).rev().map(|index| {
            let (on, off) = if index >= model::RED_FROM {
                (0xff4a2e, 0xff4a2e33)
            } else if index >= model::HOT_FROM {
                (0xffbe58, 0xffbe5829)
            } else {
                (0x4fd98a, 0x6fdc9c29)
            };
            let color: Hsla = if peak == Some(index) { rgb(TEXT).into() }
                else if index < lit { rgb(on).into() } else { rgba(off).into() };
            div().flex_1().min_h_0().w_full().rounded(px(1.)).bg(color)
        });
        let clipped = strip.meter_display.clipped;
        let clip_text = i18n::t(if clipped { "player.voice.clipOn" } else { "player.voice.clipOff" });
        let led = self.track_probe("take-clip-led".into(), self.voice_lane_focus("take-clip-led", hint(a11y::button(
            div().id("take-clip-led").relative().flex_none().w(px(8.)).h(px(6.))
                .cursor(CursorStyle::PointingHand)
                .child(div().absolute().top(px(-5.)).bottom(px(-5.)).w_full()
                    .rounded(px(2.))
                    .when(clipped, |d| d.bg(rgb(0xff4a2e)).shadow(glint(rgb(0xff4a2e), 6.)))),
            clip_text.clone(),
        ), clip_text), true).on_click(cx.listener(|this, _, _, cx| {
            let strip = &mut this.voice_takes.strip;
            strip.meter.reset_clip();
            strip.meter_display = strip.meter;
            a11y::announce(i18n::t("player.voice.announceClipReset"));
            cx.notify();
        })));
        let meter = self.track_probe("take-meter".into(), hint(
            div().id("take-meter").role(Role::Meter).aria_label(i18n::t("player.voice.meter"))
                .aria_value(value).flex_1().min_h_0().w_full().flex().flex_col().gap(px(1.))
                .children(segments),
            tip,
        ));
        div().absolute().top(px(8.)).bottom(px(8.)).right(px(15.)).w(px(11.))
            .flex().flex_col().items_center().gap(px(3.)).opacity(if live { 1. } else { 0.45 })
            .child(led).child(meter)
    }

    /// The strip uses the same level socket for the take or the live monitor.
    pub(super) fn voice_strip_level(&self, view: &crate::voice_monitor_ui::View, cx: &mut Context<Self>) -> Stateful<Div> {
        let takes = &self.voice_takes;
        let (id, value, label, value_label, focus) = if view.on {
            ("take-monitor-gain", monitor_db_to_fader(view.gain_db), view.gain_label.clone(),
                monitor_gain_text(view.gain_db), takes.monitor_focus.clone())
        } else {
            ("take-level", takes.want_mix.level as f32, i18n::t("player.voice.takeLevel"),
                format!("{}%", takes.want_mix.level), takes.strip.level_focus.clone())
        };
        let monitor = view.on;
        let weak = cx.entity().downgrade();
        let slider = singz_uikit::stem_volume_with_focus(id, value / 100., 0x5be3b0, focus, move |v, _, cx| {
            let _ = weak.update(cx, |player, cx| {
                let position = (v * 100.).round();
                if monitor {
                    player.settings.update(cx, |s, cx| s.voice_set_gain(monitor_fader_to_db(position), cx));
                } else {
                    player.set_take_level(position as u32, cx);
                }
            });
        }).aria_label(label.clone()).aria_value(value_label.clone()).min_w(px(28.));
        self.track_probe(id.into(), hint(slider, format!("{label} · {value_label}")))
    }

    pub(in crate) fn voice_level_focused(&self, w: &Window) -> bool {
        self.voice_takes.monitor_focus.is_focused(w) || self.voice_takes.strip.level_focus.is_focused(w)
    }

    /// The Level fader moved: remembered for the session and sent to the take lane as its gain.
    pub(super) fn set_take_level(&mut self, level: u32, cx: &mut Context<Self>) {
        let level = level.min(100);
        if self.voice_takes.want_mix.level != level {
            self.voice_takes.want_mix.level = level;
            self.pump_take_mix();
            cx.notify();
        }
    }

    /// Send the wanted mix when the lane is idle: a fader drag sends the latest value after the
    /// request in flight, not one request per step.
    pub(super) fn pump_take_mix(&mut self) -> bool {
        let takes = &self.voice_takes;
        if takes.want_mix == takes.mix
            || takes.lane_reply.is_some()
            || takes.job.is_some()
            || takes.recovery.is_some()
            || takes.capture_busy()
            || !matches!(takes.lane, LaneState::Ready(_))
        {
            return false;
        }
        let want = takes.want_mix;
        self.request_take_lane(LaneReply::Mix(want), Request::TakeMix(want));
        true
    }

    /// A pending effect edit is saved and conformed once the sliders have been still.
    fn pump_effects(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((at, _)) = &self.voice_takes.strip.effects_due else {
            return false;
        };
        if at.elapsed() < EFFECTS_QUIET || self.voice_takes.capture_busy() || self.voice_takes.editing() {
            return false;
        }
        let (_, effects) = self.voice_takes.strip.effects_due.take().unwrap();
        self.edit_take(Edit::Effects(effects), cx);
        true
    }

    /// The effects as shown: the pending edit if there is one, else the take's own.
    fn shown_effects(&self) -> Vec<Effect> {
        self.voice_takes
            .strip
            .effects_due
            .as_ref()
            .map(|(_, effects)| effects.clone())
            .or_else(|| self.voice_takes.audible().map(|take| take.effects.clone()))
            .unwrap_or_else(|| self.voice_takes.strip.empty_effects.clone())
    }

    fn change_effects(&mut self, edit: model::EffectEdit, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() {
            return;
        }
        let mut effects = self.shown_effects();
        if effects.is_empty() {
            effects = default_effects();
        }
        if model::edit_effects(&mut effects, edit) {
            if self.voice_takes.audible().is_some() {
                self.voice_takes.strip.effects_due = Some((Instant::now(), effects));
            } else {
                self.voice_takes.strip.empty_effects = effects;
            }
            cx.notify();
        }
    }

    pub(crate) fn voice_picker_open(&self) -> bool {
        self.voice_takes.strip.picker_open
    }

    pub(crate) fn voice_settings_open(&self) -> bool {
        self.voice_takes.strip.settings_open
    }

    /// (the dialog holds focus, the gear holds focus), for the journey.
    #[cfg(feature = "ui-tests")]
    pub(crate) fn voice_focus(&self, w: &Window, cx: &App) -> (bool, bool) {
        let strip = &self.voice_takes.strip;
        (strip.settings_focus.contains_focused(w, cx), strip.gear_focus.is_focused(w))
    }

    #[cfg(feature = "ui-tests")]
    pub(crate) fn voice_dialog_focus_order(&self) -> [FocusHandle; 7] {
        let strip = &self.voice_takes.strip;
        [&strip.dialog_monitor_focus, &strip.dialog_level_focus, &strip.follow_focus,
            &strip.offset_focus, &strip.formants_focus, &strip.done_focus, &strip.dialog_speaker_focus].map(Clone::clone)
    }

    pub(crate) fn voice_settings_focus_inside(&self, window: &Window, cx: &App) -> bool {
        self.voice_takes.strip.settings_focus.contains_focused(window, cx)
    }

    pub(super) fn open_voice_settings(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        // The gear keeps focus while the dialog opens, so the root saves it as the control to return
        // to; the dialog takes focus afterwards through `serve_voice_settings_focus`.
        let strip = &mut self.voice_takes.strip;
        strip.settings_open = true;
        strip.settings_focus_wanted = true;
        strip.gear_focus.focus(w, cx);
        cx.notify();
    }

    #[cfg(feature = "ui-tests")]
    pub(crate) fn open_voice_settings_for_test(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open_voice_settings(window, cx);
    }

    /// Called by the player root after it has moved focus for an overlay: hands focus to the dialog once.
    pub(crate) fn serve_voice_settings_focus(&mut self, topmost_is_dialog: bool, w: &mut Window, cx: &mut Context<Self>) {
        let strip = &mut self.voice_takes.strip;
        if strip.settings_focus_wanted && topmost_is_dialog && strip.settings_open {
            strip.settings_focus_wanted = false;
            strip.dialog_monitor_focus.focus(w, cx);
        }
    }

    /// The overlay walk asks for the dialog's default focus when what held focus is gone.
    pub(crate) fn request_voice_settings_focus(&mut self, cx: &mut Context<Self>) {
        self.voice_takes.strip.settings_focus_wanted = true;
        cx.notify();
    }

    pub(crate) fn close_voice_settings(&mut self, w: &mut Window, cx: &mut Context<Self>) {
        // A pending slider edit is applied now when it can be; otherwise it stays pending and
        // `pump_effects` applies it once the running job is done. It is never dropped.
        if !self.voice_takes.capture_busy() && !self.voice_takes.editing() {
            if let Some((_, effects)) = self.voice_takes.strip.effects_due.take() {
                self.edit_take(Edit::Effects(effects), cx);
            }
        }
        self.voice_takes.strip.settings_open = false;
        self.voice_takes.strip.settings_focus_wanted = false;
        // Focus returns to the gear that opened the dialog.
        self.voice_takes.strip.gear_focus.focus(w, cx);
        cx.notify();
    }

    pub(super) fn voice_settings_gear(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = i18n::t("player.voice.settings");
        let weak = cx.entity().downgrade();
        self.track_probe("take-settings".into(), singz_uikit::settings_control_with_focus(
            hint(a11y::button(icon_button("take-settings", rgb(DIM))
                .hover(|s| s.bg(rgba(0xfff0d614)).text_color(rgb(TEXT)))
                .child(icon("voice-settings", rgb(DIM).into())), label.clone())
                .aria_expanded(self.voice_takes.strip.settings_open), label),
            self.voice_takes.strip.gear_focus.clone(), true,
            move |w, cx| { let _ = weak.update(cx, |this, cx| this.open_voice_settings(w, cx)); },
        ))
    }

    pub(crate) fn voice_settings_warnings(view: &crate::voice_monitor_ui::View) -> Vec<String> {
        let mut warnings = view.warnings.clone();
        if let Some(reason) = view.reason_text.as_ref().filter(|reason| !view.route.contains(reason.as_str())) {
            warnings.push(reason.clone());
        }
        let mut seen = std::collections::HashSet::new();
        warnings.retain(|warning| seen.insert(warning.clone()));
        warnings
    }

    pub(crate) fn voice_track_dialog(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let takes = &self.voice_takes;
        let view = self.settings.read(cx).voice_view();
        let locked = takes.capture_busy();
        let effects = self.shown_effects();
        let effect = effects.iter().find(|effect| effect.id == "pitch-follow").cloned();
        let take = takes.audible();
        let shift = effect.as_ref().filter(|effect| effect.enabled).map(|effect| {
            take.map_or(0., |take| f64::from(self.transpose) - take.transpose_semitones + effect.params.manual_offset_semitones)
        });
        let title = i18n::t("player.voice.settingsTitle");
        let weak = cx.entity().downgrade();
        let monitor_weak = weak.clone();
        let field = |id: &'static str, label: String, value: String, slider: Stateful<Div>, focus: FocusHandle, unity: bool| {
            div().flex().flex_col().mb(px(4.))
                .child(div().h(px(22.)).flex().items_center().justify_between().gap(px(12.))
                    .text_size(px(12.)).text_color(rgb(DIM))
                    .child(self.track_probe(format!("{id}-label"), div().id(format!("{id}-label")).child(label.clone())))
                    .child(self.track_probe(format!("{id}-value"), div().id(format!("{id}-value"))
                        .font_family("SingZ Mono 600").text_color(rgb(ACCENT)).child(value.clone()))))
                .child(self.track_probe(id.into(), div().id(id).w_full().child(hint_for_focus(slider, label, Some(focus)))))
                .when(unity, |d| d.child(div().h(px(14.)).relative()
                    .child(div().absolute().left(relative(0.5)).top(px(-3.)).w(px(1.)).h(px(4.)).bg(rgb(DIM).alpha(0.7)))
                    .child(div().absolute().left(relative(0.5)).ml(px(-15.)).w(px(30.)).text_center().text_color(rgb(DIM))
                        .text_size(px(10.)).line_height(px(14.)).child("0 dB"))))
        };
        let monitor_slider = singz_uikit::settings_range_slider_with_focus(
            "voice-settings-monitor-slider",
            monitor_db_to_fader(view.gain_db),
            0.,
            100.,
            1.,
            takes.strip.dialog_monitor_focus.clone(),
            true,
            move |value, _, cx| {
                let _ = monitor_weak.update(cx, |player, cx| {
                    player.settings.update(cx, |s, cx| s.voice_set_gain(monitor_fader_to_db(value), cx));
                });
            },
        );
        let level_weak = weak.clone();
        let level_slider = singz_uikit::settings_range_slider_with_focus(
            "voice-settings-level-slider",
            takes.want_mix.level as f32,
            0.,
            100.,
            1.,
            takes.strip.dialog_level_focus.clone(),
            true,
            move |value, _, cx| {
                let _ = level_weak.update(cx, |player, cx| player.set_take_level(value.round() as u32, cx));
            },
        );
        let offset = effect.as_ref().map_or(0., |effect| effect.params.manual_offset_semitones);
        let offset_slider = singz_uikit::settings_range_slider_with_focus(
            "voice-settings-offset-slider",
            offset as f32,
            -12.,
            12.,
            1.,
            takes.strip.offset_focus.clone(),
            !locked && effect.as_ref().is_some_and(|effect| effect.enabled),
            move |value, _, cx| {
                let _ = weak.update(cx, |player, cx| {
                    player.change_effects(model::EffectEdit::Offset(f64::from(value)), cx)
                });
            },
        );
        let toggle = |id: &'static str, label: String, help: String, on: bool, enabled: bool, focus, edit| {
            let tip = help.clone();
            let weak = cx.entity().downgrade();
            self.track_probe(
                id.into(),
                singz_uikit::settings_control_with_focus(hint(a11y::button(
                    div()
                        .id((id, usize::from(on)))
                        .accessibility_id(id)
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .text_size(px(12.))
                        .text_color(rgb(TEXT))
                        .when(!enabled, |d| d.opacity(0.45))
                        .child(if on {
                            singz_uikit::checkbox((id, 1usize), true).into_any_element()
                        } else {
                            div().size(px(16.)).flex_none().rounded(px(2.)).bg(rgb(0xffffff))
                                .border_1().border_color(rgb(0x989898)).into_any_element()
                        })
                        .child(label.clone()),
                    format!("{label}. {help}"),
                )
                .aria_toggled(if on { Toggled::True } else { Toggled::False }), tip),
                focus, enabled, move |_, cx| {
                    let _ = weak.update(cx, |player, cx| player.change_effects(edit, cx));
                }),
            )
        };
        let enabled = !locked;
        let speaker_enabled = view.enabled && !view.pending;
        let follow_label = match shift {
            Some(shift) => i18n::tv("player.voice.pitchFollowChip", &[("shift", model::signed(shift))]),
            None => i18n::t("player.voice.pitchFollowOff"),
        };
        let follow_help = i18n::t(if effect.as_ref().is_some_and(|effect| effect.enabled) {
            "player.voice.pitchFollowHelp"
        } else {
            "player.voice.pitchFollowOffHelp"
        });
        let follow_on = effect.as_ref().is_some_and(|effect| effect.enabled);
        let formants_on = effect.as_ref().is_some_and(|effect| effect.params.preserve_formants);
        let follow = toggle(
            "voice-settings-follow", follow_label, follow_help, follow_on, enabled,
            takes.strip.follow_focus.clone(), model::EffectEdit::Toggle,
        );
        let formants = toggle(
            "voice-settings-formants",
            i18n::t("player.voice.preserveFormants"),
            i18n::t("player.voice.preserveFormantsHelp"),
            formants_on,
            enabled && follow_on,
            takes.strip.formants_focus.clone(),
            model::EffectEdit::PreserveFormants,
        );
        let warnings = Self::voice_settings_warnings(&view);
        let note = |id: String, text: String| {
            self.track_probe(id.clone(), a11y::text_region(id, text.clone())
                .text_size(px(11.)).text_color(rgb(0xd9822b)).mb(px(4.)).child(text))
        };
        let route = self.track_probe("voice-settings-route".into(), a11y::text_region("voice-settings-route", view.route.clone())
            .font_family("SingZ Mono 400").text_size(px(13.5)).line_height(px(22.275))
            .mt(px(4.)).mb(px(14.)).text_color(rgb(DIM)).child(view.route.clone()));
        let route = match view.badge.as_ref() {
            Some((_, tip, false)) => hint(route.aria_label(format!("{}. {tip}", view.route)), tip.clone()),
            _ => route,
        };
        let speaker = {
            let weak = cx.entity().downgrade();
            let color: Hsla = rgb(if view.on { BG } else { DIM }).into();
            let tip = view.reason_text.clone().unwrap_or_else(|| view.label.clone());
            self.track_probe("voice-settings-speaker".into(), singz_uikit::settings_control_with_focus(
                hint(a11y::button(icon_button(("voice-settings-speaker", usize::from(view.on)), color)
                    .accessibility_id("voice-settings-speaker")
                    .when(view.on, |d| d.bg(rgb(0x5be3b0)))
                    .when(!speaker_enabled, |d| d.opacity(0.35))
                    .child(icon("voice-speaker", color)), view.label.clone())
                    .aria_toggled(if view.on { Toggled::True } else { Toggled::False }), tip),
                takes.strip.dialog_speaker_focus.clone(), speaker_enabled,
                move |_, cx| { let _ = weak.update(cx, |this, cx| this.settings.update(cx, |s, cx| s.voice_toggle(cx))); },
            ))
        };
        let offset_label = i18n::t("player.voice.manualOffset");
        let offset_value = format!("{} st", model::signed(offset));
        let monitor_slider = voice_settings_rail(monitor_slider.aria_label(view.gain_label.clone())
            .aria_value(monitor_gain_text(view.gain_db)), monitor_db_to_fader(view.gain_db) / 100., takes.strip.dialog_monitor_focus.clone());
        let level_slider = voice_settings_rail(level_slider.aria_label(i18n::t("player.voice.takeLevel"))
            .aria_value(format!("{}%", takes.want_mix.level)), takes.want_mix.level as f32 / 100., takes.strip.dialog_level_focus.clone());
        let offset_slider = voice_settings_rail(offset_slider.aria_label(offset_label.clone())
            .aria_value(offset_value.clone()), (offset as f32 + 12.) / 24., takes.strip.offset_focus.clone());
        let offset = self.track_probe("voice-settings-offset".into(), hint(div().id("voice-settings-offset")
            .h(px(16.)).flex().items_center().gap(px(6.)).text_size(px(12.))
            .child(div().min_w_0().truncate().child(offset_label.clone()))
            .child(offset_slider.w(px(129.)).flex_none()
                .when(!enabled || !follow_on, |d| d.opacity(0.4)))
            .child(div().font_family("SingZ Mono 400").min_w(px(42.)).text_right().child(offset_value)),
            i18n::t("player.voice.manualOffsetHelp")));
        let card = singz_uikit::modal_card()
            .id("voice-settings-card")
            .w(px(440.))
            .max_w(relative(0.92))
            .max_h(relative(0.96))
            .overflow_y_scroll()
            .p(px(28.))
            .key_context("SingZVoiceSettings")
            .track_focus(&takes.strip.settings_focus)
            .on_action(cx.listener(move |this, _: &NextFocus, w, cx| {
                this.voice_takes.strip.move_settings_focus(false, enabled, follow_on, speaker_enabled, w, cx);
                cx.stop_propagation();
            }))
            .on_action(cx.listener(move |this, _: &PreviousFocus, w, cx| {
                this.voice_takes.strip.move_settings_focus(true, enabled, follow_on, speaker_enabled, w, cx);
                cx.stop_propagation();
            }))
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, w, cx| {
                if event.keystroke.key == "escape" {
                    this.close_voice_settings(w, cx);
                }
                // Nothing typed here reaches the song's shortcuts behind the dialog.
                cx.stop_propagation();
            }))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(div().flex().items_center().justify_between().gap(px(8.)).mb(px(12.))
                .child(a11y::heading("voice-settings-title", title.clone(), 2)
                    .font_family("SingZ Display 800").text_size(px(21.)).line_height(px(25.)).child(title.clone()))
                .child(speaker))
            .child(field(
                "voice-settings-monitor",
                i18n::t("player.voice.monitorLevel"),
                monitor_gain_text(view.gain_db),
                monitor_slider,
                takes.strip.dialog_monitor_focus.clone(),
                true,
            ))
            .children(view.high_gain.clone().map(|warning| {
                note("voice-settings-high-gain".into(), warning)
            }))
            .child(field(
                "voice-settings-level",
                i18n::t("player.voice.takeLevel"),
                format!("{}%", takes.want_mix.level),
                level_slider,
                takes.strip.dialog_level_focus.clone(),
                false,
            ))
            .child(route)
            .children(warnings.into_iter().enumerate().map(|(index, warning)| note(format!("voice-settings-warning-{index}"), warning)))
            .children(view.badge.as_ref().filter(|badge| badge.2).map(|badge| note("voice-settings-latency".into(), badge.1.clone())))
            .children(view.hint.clone().map(|hint| note("voice-settings-hint".into(), hint)))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .child(a11y::heading("voice-settings-effects", i18n::t("player.voice.effects"), 3)
                        .font_family("SingZ Display 700").text_size(px(16.38)).line_height(px(19.5)).child(i18n::t("player.voice.effects")))
                    .child(div().mt(px(10.)).mb(px(14.)).text_size(px(13.5)).line_height(px(22.275)).text_color(rgb(DIM))
                        .child(i18n::t("player.voice.pitchFollowBypassNote")))
                    .child(div().flex().flex_col().gap(px(8.)).mt(px(8.)).p_0()
                        .px(px(10.)).py(px(8.)).border_1().border_color(rgba(0xfff0d633)).rounded(px(8.))
                        .child(follow.h(px(16.))).child(offset).child(formants.h(px(16.)))),
            )
            .child(div().flex().mt(px(20.)).child({
                let done = i18n::t("player.voice.settingsDone");
                let weak = cx.entity().downgrade();
                self.track_probe(
                    "voice-settings-done".into(),
                    singz_uikit::settings_control_with_focus(
                        hint(a11y::button(pill("voice-settings-done", done.clone(), false)
                            .h(px(35.5)).px(px(16.)).font_family("SingZ Display 600").text_size(px(13.)).text_color(rgb(TEXT)), done.clone()), done),
                        takes.strip.done_focus.clone(),
                        true,
                        move |w, cx| {
                            let _ = weak.update(cx, |player, cx| player.close_voice_settings(w, cx));
                        },
                    ),
                )
            }));
        singz_uikit::modal_scrim()
            .bg(rgba(0x0806039e))
            .id("voice-settings-scrim")
            .a11y_dialog(title)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, w, cx| {
                    this.close_voice_settings(w, cx);
                    cx.stop_propagation();
                }),
            )
            .child(self.track_probe("voice-settings-card".into(), card).with_animation(
                "voice-settings-rise",
                Animation::new(Duration::from_millis(250)).with_easing(|t| 1. - (1. - t).powi(3)),
                |d, t| d.mt(px(32. * (1. - t))).opacity(t),
            ))
            .with_animation(
                "voice-settings-fade",
                Animation::new(Duration::from_millis(180)).with_easing(|t| 1. - (1. - t).powi(2)),
                |d, t| d.bg(rgb(0x080603).alpha(0.62 * t)),
            )
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Tone {
    Plain,
    Warn,
    Error,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum StatusAction {
    Retry,
    RetryMonitor,
    Allow,
    CheckAgain,
}

pub(super) struct StatusLine {
    pub id: &'static str,
    pub tone: Tone,
    pub text: String,
    pub action: Option<StatusAction>,
}

impl StatusLine {
    fn warn(id: &'static str, text: String, action: Option<StatusAction>) -> Self {
        Self { id, tone: Tone::Warn, text, action }
    }
}

#[cfg(test)]
mod tests {
    use super::{list_space, px};

    #[test]
    fn the_input_list_stays_inside_the_window() {
        assert_eq!(list_space(px(560.), px(180.)), (true, px(280.)));
        assert_eq!(list_space(px(200.), px(180.)), (true, px(200.)));
        assert_eq!(list_space(px(150.), px(600.)), (false, px(280.)));
        assert_eq!(list_space(px(150.), px(240.)), (false, px(240.)));
    }
}

// These fields use the source's full-width rail and its 14 px thumb. The
// shared range remains the interaction surface and supplies the AX slider.
fn voice_settings_rail(slider: Stateful<Div>, fraction: f32, focus: FocusHandle) -> Stateful<Div> {
    div().id("voice-settings-rail").relative().h(px(18.)).w_full()
        .child(slider.absolute().inset_0().size_full().opacity(0.))
        .child(canvas(|b, _, _| b, move |_, b, w, _| {
            let y = b.center().y;
            let track = Bounds::new(point(b.left(), y - px(2.)), size(b.size.width, px(4.)));
            let center = b.left() + px(7.) + (b.size.width - px(14.)).max(px(0.)) * fraction;
            let thumb = Bounds::new(point(center - px(7.), y - px(7.)), size(px(14.), px(14.)));
            w.paint_quad(quad(track, px(2.), rgb(0x5f411a), px(0.), rgba(0), BorderStyle::Solid));
            if focus.is_focused(w) && w.last_input_was_keyboard() {
                w.paint_quad(quad(track.dilate(px(5.)), px(6.), rgba(0), px(2.), rgb(ACCENT), BorderStyle::Solid));
            }
            w.paint_drop_shadows(thumb, px(7.).into(), &[BoxShadow::new(px(0.), px(0.), rgb(ACCENT).alpha(0.6).into()).blur_radius(px(6.))]);
            w.paint_quad(quad(thumb, px(7.), rgb(ACCENT), px(2.), rgb(BG), BorderStyle::Solid));
        }).absolute().inset_0())
}

const MONITOR_FADER_KNOTS: [(f32, f64); 4] = [(0., -60.), (20., -24.), (80., 24.), (100., 36.)];

fn monitor_fader_to_db(position: f32) -> f64 {
    let position = position.clamp(0., 100.);
    for pair in MONITOR_FADER_KNOTS.windows(2) {
        let [(x0, db0), (x1, db1)] = [pair[0], pair[1]];
        if position <= x1 {
            let db = db0 + f64::from((position - x0) / (x1 - x0)) * (db1 - db0);
            return (db * 2. + 0.5).floor() / 2.;
        }
    }
    MONITOR_FADER_KNOTS[3].1
}

fn monitor_db_to_fader(db: f64) -> f32 {
    let db = db.clamp(-60., 36.);
    for pair in MONITOR_FADER_KNOTS.windows(2) {
        let [(x0, db0), (x1, db1)] = [pair[0], pair[1]];
        if db <= db1 {
            return (x0 + ((db - db0) / (db1 - db0)) as f32 * (x1 - x0)).round();
        }
    }
    100.
}

fn monitor_gain_text(db: f64) -> String {
    format!("{db} dB")
}

#[cfg(test)]
mod taper_tests {
    use super::*;

    #[::core::prelude::v1::test]
    fn monitor_taper_matches_the_unity_mark_and_half_db_steps() {
        assert_eq!(monitor_db_to_fader(-6.), 43.);
        assert_eq!(monitor_db_to_fader(0.), 50.);
        assert_eq!(monitor_fader_to_db(50.), 0.);
        for position in 0..=100 {
            let position = position as f32;
            assert_eq!(monitor_db_to_fader(monitor_fader_to_db(position)), position);
        }
    }
}
