//! The voice strip's input picker, input meter and clip light, status line, take level fader and
//! Voice track settings dialog (VoiceStrip.tsx, VoiceTrackSettings.tsx). State, scales and wording
//! are in `voice_strip_model`; the capture requests go through the same voice queue as the takes.
use super::*;
use crate::voice_strip_model::{self as model, CaptureIntent, Failure, InputOption, Meter, Perm, RecordBlock, Text};
use gpui_kit::accesskit::Role;

actions!(singz_voice_settings, [NextFocus, PreviousFocus]);

const METER_EVERY: Duration = Duration::from_millis(100);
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
    meter_rx: Option<voice::Responses>,
    meter_at: Option<Instant>,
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
            meter_rx: None,
            meter_at: None,
            level_focus: cx.focus_handle().tab_stop(true),
            settings_open: false,
            settings_focus: cx.focus_handle(),
            settings_focus_wanted: false,
            gear_focus: cx.focus_handle().tab_stop(true),
            follow_focus: cx.focus_handle().tab_stop(true),
            offset_focus: cx.focus_handle().tab_stop(true),
            formants_focus: cx.focus_handle().tab_stop(true),
            done_focus: cx.focus_handle().tab_stop(true),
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
    }

    fn inputs_missing(&self) -> bool {
        self.inputs.as_ref().is_some_and(Vec::is_empty)
    }

    fn move_settings_focus(&self, backwards: bool, effects_enabled: bool, follow_on: bool, w: &mut Window, cx: &mut App) {
        let mut order = vec![&self.dialog_monitor_focus, &self.dialog_level_focus];
        if effects_enabled {
            order.push(&self.follow_focus);
            if follow_on {
                order.extend([&self.offset_focus, &self.formants_focus]);
            }
        }
        order.push(&self.done_focus);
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
        changed |= self.poll_voice_meter();
        // While the strip holds the input, Settings' preview shows the strip's level instead of
        // opening the microphone a second time.
        let shared = (self.screen == Screen::Settings && self.strip_live()).then_some(self.voice_takes.strip.meter.db);
        self.settings.update(cx, |settings, cx| settings.set_voice_shared(shared, cx));
        changed |= self.pump_effects(cx);
        changed
    }

    fn poll_voice_meter(&mut self) -> bool {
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
            // Redraw only when something the meter shows changed, not 10 times a second on silence.
            let before = model::meter_look(&strip.meter, live);
            strip.meter.feed(reading, dt);
            changed = before != model::meter_look(&strip.meter, live);
        }
        if !live {
            let dark = Meter { clipped: strip.meter.clipped, ..Meter::default() };
            if strip.meter != dark {
                strip.meter.idle();
                changed = true;
            }
            strip.meter_at = None;
            return changed;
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
        if let Some(key) = takes.error {
            let time = clock(strip.kept_sec);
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
            Tone::Error => rgb(0xef695a),
            Tone::Warn => rgb(TAKE_COLORS[4]),
            Tone::Plain => rgb(DIM),
        };
        let button = line.action.map(|action| {
            let (id, key) = match action {
                StatusAction::Retry | StatusAction::RetryMonitor => ("take-error-retry", "player.voice.retry"),
                StatusAction::Allow => ("take-allow-mic", "player.voice.permBtn"),
                StatusAction::CheckAgain => ("take-check-inputs", "player.voice.inputBtn"),
            };
            let label = i18n::t(key);
            self.take_button(id, label.clone(), label, false, false).on_click(cx.listener(move |this, _, _, cx| {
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
            .px(px(12.))
            .child(
                a11y::text_region(line.id, line.text.clone())
                    .text_size(px(11.))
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
            Some(option) => (text(&option.text), true),
            None if strip.perm == Perm::Denied => (i18n::t("player.voice.inputPerm"), false),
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
            a11y::button(
                // A long device name ends in an ellipsis; centred text lost its start.
                pill("take-input", "", strip.picker_open)
                    .min_h(px(24.))
                    .h_auto()
                    .px(px(7.))
                    .py(px(2.))
                    .max_w(px(230.))
                    .text_size(px(11.))
                    .child(div().min_w_0().truncate().child(label.clone())),
                name,
            )
            .aria_expanded(strip.picker_open)
            .when(!usable, |d| d.opacity(0.45))
            .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(label.clone()).build(w, cx))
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
        let (lit, peak) = strip.meter.segments(live);
        let tip = text(&model::meter_tip(&strip.meter, live));
        let value = if strip.meter.silent(live) { i18n::t("player.voice.meterNoSignal") } else { tip.clone() };
        let segments = (0..model::SEGMENTS).map(|index| {
            let zone = if index >= model::RED_FROM {
                0xef695a
            } else if index >= model::HOT_FROM {
                0xffd75e
            } else {
                0x5be3b0
            };
            let on = index < lit || peak == Some(index);
            div().w(px(3.)).h(px(10.)).rounded(px(1.)).bg(rgb(zone).alpha(if on { 1. } else { 0.16 }))
        });
        let clipped = strip.meter.clipped;
        let clip_text = i18n::t(if clipped { "player.voice.clipOn" } else { "player.voice.clipOff" });
        let clip_tip = clip_text.clone();
        let led = self.track_probe(
            "take-clip-led".into(),
            a11y::button(
                div()
                    .id("take-clip-led")
                    .flex_none()
                    .w(px(10.))
                    .h(px(10.))
                    .rounded_full()
                    .cursor(CursorStyle::PointingHand)
                    .bg(if clipped { rgb(0xef695a) } else { rgba(0xffffff26) }),
                clip_text,
            )
            .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(clip_tip.clone()).build(w, cx))
            .on_click(cx.listener(|this, _, _, cx| {
                this.voice_takes.strip.meter.reset_clip();
                a11y::announce(i18n::t("player.voice.announceClipReset"));
                cx.notify();
            })),
        );
        let meter = self.track_probe(
            "take-meter".into(),
            div()
                .id("take-meter")
                .role(Role::Meter)
                .aria_label(i18n::t("player.voice.meter"))
                .aria_value(value)
                .flex()
                .items_center()
                .gap(px(1.))
                .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx))
                .children(segments),
        );
        div().flex().items_center().gap(px(5.)).child(led).child(meter)
    }

    /// The Level fader: the take lane's playback level, shown while the monitor is off.
    pub(super) fn voice_take_level(&self, cx: &mut Context<Self>) -> Div {
        let level = self.voice_takes.want_mix.level;
        let weak = cx.entity().downgrade();
        let slider = singz_uikit::settings_range_slider_with_focus(
            "take-level",
            level as f32,
            0.,
            100.,
            1.,
            self.voice_takes.strip.level_focus.clone(),
            true,
            move |value, _, cx| {
                let _ = weak.update(cx, |player, cx| player.set_take_level(value.round() as u32, cx));
            },
        )
        .aria_label(i18n::t("player.voice.takeLevel"))
        .aria_value(format!("{level}%"))
        .w(px(110.));
        div()
            .flex()
            .items_center()
            .gap(px(5.))
            .child(self.track_probe("take-level".into(), div().id("take-level-host").w(px(110.)).child(slider)))
            .child(
                div().flex_none().min_w(px(34.)).ml(px(8.)).font_family("SingZ Mono 400").text_size(px(11.)).text_color(rgb(DIM)).child(format!("{level}%")),
            )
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
            .or_else(|| self.voice_takes.selected().map(|take| take.effects.clone()))
            .unwrap_or_default()
    }

    fn change_effects(&mut self, edit: model::EffectEdit, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() || self.voice_takes.selected().is_none() {
            return;
        }
        let mut effects = self.shown_effects();
        if effects.is_empty() {
            effects = default_effects();
        }
        if model::edit_effects(&mut effects, edit) {
            self.voice_takes.strip.effects_due = Some((Instant::now(), effects));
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
            strip.settings_focus.focus(w, cx);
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
        let tip = label.clone();
        self.track_probe(
            "take-settings".into(),
            a11y::button(
                pill("take-settings", "\u{2699}", self.voice_takes.strip.settings_open)
                    .min_h(px(24.))
                    .h_auto()
                    .px(px(7.))
                    .py(px(2.))
                    .text_size(px(12.))
                    .track_focus(&self.voice_takes.strip.gear_focus),
                label,
            )
            .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx))
            .on_click(cx.listener(|this, _, w, cx| this.open_voice_settings(w, cx))),
        )
    }

    pub(crate) fn voice_track_dialog(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let takes = &self.voice_takes;
        let view = self.settings.read(cx).voice_view();
        let locked = takes.capture_busy();
        let effects = self.shown_effects();
        let effect = effects.iter().find(|effect| effect.id == "pitch-follow").cloned();
        let take = takes.selected();
        let shift = take.zip(effect.as_ref()).filter(|(_, effect)| effect.enabled).map(|(take, effect)| {
            f64::from(self.transpose) - take.transpose_semitones + effect.params.manual_offset_semitones
        });
        let title = i18n::t("player.voice.settingsTitle");
        let weak = cx.entity().downgrade();
        let monitor_weak = weak.clone();
        let field = |id: &'static str, label: String, value: String, slider: Stateful<Div>| {
            div()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(
                    div()
                        .flex()
                        .justify_between()
                        .text_size(px(12.))
                        .text_color(rgb(TEXT))
                        .child(label.clone())
                        .child(div().font_family("SingZ Mono 400").text_color(rgb(DIM)).child(value.clone())),
                )
                .child(self.track_probe(id.into(), div().id(id).w_full().child(slider.aria_label(label).aria_value(value))))
        };
        let monitor_slider = singz_uikit::settings_range_slider_with_focus(
            "voice-settings-monitor-slider",
            view.gain_db as f32,
            crate::voice_monitor_ui::GAIN_MIN_DB as f32,
            crate::voice_monitor_ui::GAIN_MAX_DB as f32,
            1.,
            takes.strip.dialog_monitor_focus.clone(),
            true,
            move |value, _, cx| {
                let _ = monitor_weak.update(cx, |player, cx| {
                    player.settings.update(cx, |s, cx| s.voice_set_gain(f64::from(value.round()), cx));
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
            take.is_some() && !locked && effect.as_ref().is_some_and(|effect| effect.enabled),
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
                singz_uikit::settings_control_with_focus(a11y::button(
                    div()
                        .id(id)
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .text_size(px(12.))
                        .text_color(rgb(TEXT))
                        .when(!enabled, |d| d.opacity(0.45))
                        .child(singz_uikit::checkbox((id, 1usize), on))
                        .child(label.clone()),
                    format!("{label}. {help}"),
                )
                .aria_toggled(if on { Toggled::True } else { Toggled::False })
                .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx)),
                focus, enabled, move |_, cx| {
                    let _ = weak.update(cx, |player, cx| player.change_effects(edit, cx));
                }),
            )
        };
        let enabled = take.is_some() && !locked;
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
        let warnings = view.warnings.clone();
        let card = singz_uikit::modal_card()
            .id("voice-settings-card")
            .w(px(440.))
            .max_w_full()
            .gap(px(14.))
            .p(px(22.))
            .key_context("SingZVoiceSettings")
            .track_focus(&takes.strip.settings_focus)
            .on_action(cx.listener(move |this, _: &NextFocus, w, cx| {
                this.voice_takes.strip.move_settings_focus(false, enabled, follow_on, w, cx);
                cx.stop_propagation();
            }))
            .on_action(cx.listener(move |this, _: &PreviousFocus, w, cx| {
                this.voice_takes.strip.move_settings_focus(true, enabled, follow_on, w, cx);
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
            .child(a11y::heading("voice-settings-title", title.clone(), 2).text_size(px(16.)).child(title.clone()))
            .child(field(
                "voice-settings-monitor",
                i18n::t("player.voice.monitorLevel"),
                view.gain_text.clone(),
                monitor_slider,
            ))
            .children(view.high_gain.clone().map(|warning| {
                a11y::text_region("voice-settings-high-gain", warning.clone()).text_size(px(11.)).text_color(rgb(TAKE_COLORS[4])).child(warning)
            }))
            .child(field(
                "voice-settings-level",
                i18n::t("player.voice.takeLevel"),
                format!("{}%", takes.want_mix.level),
                level_slider,
            ))
            .child(
                a11y::text_region("voice-settings-route", view.route.clone())
                    .text_size(px(11.))
                    .text_color(rgb(DIM))
                    .child(view.route.clone()),
            )
            .children(warnings.into_iter().map(|warning| {
                div().text_size(px(11.)).text_color(rgb(TAKE_COLORS[4])).child(warning)
            }))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .child(a11y::heading("voice-settings-effects", i18n::t("player.voice.effects"), 3).text_size(px(13.)).child(i18n::t("player.voice.effects")))
                    .child(div().text_size(px(11.)).text_color(rgb(DIM)).child(i18n::t("player.voice.pitchFollowBypassNote")))
                    .child(follow)
                    .child(field(
                        "voice-settings-offset",
                        i18n::t("player.voice.manualOffset"),
                        format!("{} st", model::signed(offset)),
                        offset_slider,
                    ))
                    .child(div().text_size(px(11.)).text_color(rgb(DIM)).child(i18n::t("player.voice.manualOffsetHelp")))
                    .child(formants),
            )
            .child(div().flex().justify_end().child({
                let done = i18n::t("player.voice.settingsDone");
                let weak = cx.entity().downgrade();
                self.track_probe(
                    "voice-settings-done".into(),
                    singz_uikit::settings_control_with_focus(
                        a11y::button(pill("voice-settings-done", done.clone(), false), done),
                        takes.strip.done_focus.clone(),
                        true,
                        move |w, cx| {
                            let _ = weak.update(cx, |player, cx| player.close_voice_settings(w, cx));
                        },
                    ),
                )
            }));
        singz_uikit::modal_scrim()
            .id("voice-settings-scrim")
            .a11y_dialog(title)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _, w, cx| {
                    this.close_voice_settings(w, cx);
                    cx.stop_propagation();
                }),
            )
            .child(card)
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
