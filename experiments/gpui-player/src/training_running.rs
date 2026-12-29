//! Native composition of VocalTraining's session and summary surfaces.
use super::*;
use crate::{
    training_domain::{Direction, Kind, MelodyGrid, Quality, Role, Task},
    training_run::{Phase, Snapshot},
    training_session::Answer,
};
use std::time::{Duration, Instant};
#[path = "training_running_melody.rs"]
mod melody;

fn answer_label(label: String) -> Div {
    let accidentals: Vec<_> = label
        .char_indices()
        .filter(|&(_, ch)| matches!(ch, '♯' | '♭'))
        .map(|(start, ch)| start..start + ch.len_utf8())
        .collect();
    let mut text = StyledText::new(label);
    if !accidentals.is_empty() {
        // The source's display font falls back to system-ui for accidentals.
        text = text.with_highlights(accidentals.iter().cloned().map(|range| {
            (range, HighlightStyle { font_weight: Some(FontWeight::BOLD), ..Default::default() })
        })).with_font_family_overrides(accidentals.into_iter().map(|range| {
            (range, SharedString::from(".SystemUIFont"))
        }));
    }
    div()
        .font_family(DISPLAY_700)
        .text_size(px(14.))
        .line_height(px(17.5))
        .text_color(rgb(TEXT))
        .child(text)
}

const DOCK_TRANSITION: std::time::Duration = std::time::Duration::from_millis(150);

const LISTENING_PERIOD: Duration = Duration::from_millis(1800);

pub(super) fn shows_listening_dock(run: &Snapshot) -> bool {
    matches!(run.phase, Phase::Respond | Phase::Completing) && run.prompt.task != Task::Identify
}

#[derive(Default)]
pub(super) struct ListeningRing {
    started_at: Option<Instant>,
}

impl ListeningRing {
    pub(super) fn reset(&mut self) {
        self.started_at = None;
    }
}

impl Render for ListeningRing {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let ring = div().absolute().rounded_full().border_1()
            .border_color(rgb(ACCENT).alpha(0.42));
        if cx.reduce_motion() {
            self.reset();
            return ring.top(px(-4.)).bottom(px(-4.)).left(px(-4.)).right(px(-4.));
        }
        let now = cx.background_executor().now();
        let elapsed = now - *self.started_at.get_or_insert(now);
        let phase = (elapsed.as_secs_f32() / LISTENING_PERIOD.as_secs_f32()).fract();
        let progress = cubic_bezier(1. - (2. * phase - 1.).abs(), 0.42, 0., 0.58, 1.);
        // Use the ordinary GPUI border layout to preserve its subpixel radius
        // and clipping. The ring's own view can apply the pose without an animator.
        let diameter = if window.viewport_size().height <= px(680.) { 42. } else { 46. };
        let edge = (diameter + 8.) * (0.96 + 0.08 * progress);
        let offset = px((diameter - edge) / 2.);
        window.request_animation_frame();
        ring.size(px(edge)).left(offset).top(offset).opacity(0.45 + 0.45 * progress)
    }
}

// Pitch, prompt, and stage changes notify TrainingScreen. A frame requested
// by the decorative ring dirties the ancestors without notifying that entity.
// The stage can replay its layout and paint on those frames.
pub(super) struct ListeningStage {
    training: WeakEntity<TrainingScreen>,
    _subscription: Subscription,
    #[cfg(test)]
    renders: usize,
}

impl ListeningStage {
    pub(super) fn new(training: &Entity<TrainingScreen>, cx: &mut Context<Self>) -> Self {
        Self {
            training: training.downgrade(),
            _subscription: cx.observe(training, |_, _, cx| cx.notify()),
            #[cfg(test)]
            renders: 0,
        }
    }
}

impl Render for ListeningStage {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(test)]
        { self.renders += 1; }
        self.training
            .update(cx, |training, cx| {
                training.run.as_ref()
                    .filter(|run| shows_listening_dock(run))
                    .map(|run| training.running_stage(run, window, cx).size_full().mx_0().into_any_element())
                    .unwrap_or_else(|| div().into_any_element())
            })
            .unwrap_or_else(|_| div().into_any_element())
    }
}

#[derive(Default)]
pub(super) struct DockMotion {
    hover: DockTransition,
    press: DockTransition,
}

#[derive(Default)]
struct DockTransition {
    start: Option<std::time::Instant>,
    from: f32,
    target: bool,
}

impl DockTransition {
    fn sample(&self, now: std::time::Instant, reduced_motion: bool) -> (f32, bool) {
        let target = if self.target { 1. } else { 0. };
        if let Some(start) = self.start.filter(|_| !reduced_motion) {
            let time = now.saturating_duration_since(start).as_secs_f32() / DOCK_TRANSITION.as_secs_f32();
            if time < 1. {
                return (self.from + (target - self.from) * cubic_bezier(time, 0.25, 0.1, 0.25, 1.), true);
            }
        }
        (target, false)
    }

    fn set(&mut self, target: bool) {
        if self.target != target {
            let now = std::time::Instant::now();
            (self.from, _) = self.sample(now, false);
            self.target = target;
            self.start = Some(now);
        }
    }
}

impl TrainingScreen {
    fn result_acknowledgement(&self, run:&Snapshot, compact:bool) -> Option<Stateful<Div>> {
        let acknowledgement=run.acknowledgement.as_ref()?;
        let copy=labels::feedback_copy(&acknowledgement.response);
        let answer=labels::identify_answer_reveal(&acknowledgement.prompt).map(SharedString::from);
        Some(self.probe("training-result-ack",training_result_acknowledgement(copy.mark,copy.heading,copy.detail,answer,compact).id("training-result-ack")))
    }
    /// Read-only projection of the same presentation helpers used below. It is
    /// intentionally derived from completed receipts rather than current answers.
    #[cfg(feature="ui-tests")]
    pub fn feedback_ui_state(&self)->serde_json::Value {
        let Some(run)=&self.run else { return serde_json::Value::Null; };
        let reveal=run.prompt.task!=Task::Identify || run.phase==Phase::Feedback;
        let acknowledgement=run.acknowledgement.as_ref().map(|ack|{
            let copy=labels::feedback_copy(&ack.response);
            serde_json::json!({"promptIndex":ack.prompt.index,"kind":ack.prompt.kind,"heading":copy.heading,"detail":copy.detail,"answer":labels::identify_answer_reveal(&ack.prompt),"mark":copy.mark,"good":copy.good,"announce":run.phase==Phase::Feedback})
        });
        serde_json::json!({"phase":format!("{:?}",run.phase),"currentPromptIndex":run.prompt.index,"currentAnswerHidden":run.phase!=Phase::Summary && !reveal,"currentTargetText":(run.phase!=Phase::Summary).then(||if reveal{run.prompt.targets[run.target.min(run.prompt.targets.len()-1)].note_name.clone()}else{"?".into()}),"currentSequenceText":(run.phase!=Phase::Summary && run.prompt.targets.len()>1).then(||run.prompt.targets.iter().map(|target|if reveal{target.note_name.clone()}else{"?".into()}).collect::<Vec<_>>()),"acknowledgement":acknowledgement,"summary":(run.phase==Phase::Summary).then(||{let copy=labels::summary_copy(run);serde_json::json!({"heading":copy.heading,"description":copy.description,"pitchCopy":copy.pitch_copy,"averageSignedCents":run.average_signed_cents})})})
    }
    fn run_control_enabled(&self, id: &str) -> bool {
        let Some(run) = &self.run else { return false; };
        match id {
            "training-run-exit" => run.phase != Phase::Summary,
            "training-run-replay" | "training-run-skip" => run.phase == Phase::Respond && run.prompt.task != Task::Identify,
            "training-run-continue" => run.phase == Phase::Paused && self.audio_available,
            "training-run-restart" | "training-run-back" => run.phase == Phase::Summary,
            "training-run-song" => run.phase == Phase::Summary && self.preparation_matches(self.song.as_ref().map(|song|song.source)),
            "training-recording-record" => self.recording_visible() && self.recording_enabled(),
            "training-recording-save" => self.recording_visible() && self.recording.has_take,
            _ => id.starts_with("training-answer-") && run.phase == Phase::Respond && run.prompt.task == Task::Identify,
        }
    }
    fn run_control(&self, id: impl Into<String>, element: Stateful<Div>, action: TrainingEvent, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = id.into();
        let enabled = self.run_control_enabled(&id);
        let focus = self.register_keyboard(&id, enabled, cx);
        let weak = cx.entity().downgrade();
        let action_id = id.clone();
        let answer_focus = focus.clone();
        let control = settings_control_with_focus(element, focus, enabled, move |_,cx| {
            let _ = weak.update(cx, |s,cx| {
                // Admission is rechecked against the current phase. A queued
                // click/key from an unmounted or newly disabled control cannot
                // replay, cancel a cue, or answer after the phase advanced.
                if !s.keyboard_order.borrow().contains(&action_id) || !s.run_control_enabled(&action_id) { return; }
                match action_id.as_str() {
                    "training-recording-record" => s.recording_action(false,cx),
                    "training-recording-save" => s.recording_action(true,cx),
                    _ => cx.emit(action.clone()),
                }
            });
        });
        self.keyboard_probe(&id, control.when(id.starts_with("training-answer-"), |button| {
            button.when(!enabled, |button| button.cursor(CursorStyle::wait())).child(canvas(
                |bounds, _, _| bounds,
                move |bounds, _, window, _| {
                    if answer_focus.is_focused(window) && window.last_input_was_keyboard() {
                        // The canvas spans the padding box. Include the 1px
                        // border, 2px outline gap, and 2px outline itself.
                        window.paint_quad(quad(
                            bounds.inset(px(-5.)),
                            px(12.),
                            transparent_black(),
                            px(2.),
                            rgb(ACCENT),
                            BorderStyle::Solid,
                        ));
                    }
                },
            ).absolute().inset_0())
        }))
    }
    pub(super) fn order_running_controls(&self) {
        let mut order = self.keyboard_order.borrow_mut();
        order.sort_by_key(|id| (id != "training-save-retry", match id.as_str() {
            "training-recording-record" => 0,
            "training-recording-save" => 1,
            "training-run-exit" => 2,
            "training-run-continue" => 3,
            "training-run-replay" => 30,
            "training-run-skip" => 31,
            "training-run-restart" => 32,
            "training-run-back" => 33,
            "training-run-song" => 34,
            _ => id.strip_prefix("training-answer-").and_then(|index|index.parse::<usize>().ok()).map_or(100,|index|4+index),
        }));
    }
    pub(super) fn keyboard_scroll(&self) -> &ScrollHandle {
        if self.run.as_ref().is_some_and(|run|run.phase == Phase::Summary) { &self.summary_scroll } else { &self.scroll }
    }
    pub(super) fn keyboard_viewport(&self) -> Bounds<Pixels> {
        if self.run.as_ref().is_some_and(|run|run.phase != Phase::Summary) {
            self.keyboard_bounds.borrow().get("training-run-view").copied().unwrap_or_else(||self.scroll.bounds())
        } else { self.keyboard_scroll().bounds() }
    }
    pub(super) fn recover_running_focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(id) = self.focused_control(window) else { return; };
        if !self.keyboard_order.borrow().contains(&id) {
            self.keyboard_scope.focus(window,cx);
            cx.notify();
        } else if self.run.as_ref().is_some_and(|run|run.phase == Phase::Summary) {
            if let Some(bounds) = self.keyboard_bounds.borrow().get(&id) {
                let viewport = self.summary_scroll.bounds();
                let correction = if bounds.top() < viewport.top()+px(4.) { viewport.top()+px(4.)-bounds.top() }
                    else if bounds.bottom() > viewport.bottom()-px(4.) { viewport.bottom()-px(4.)-bounds.bottom() } else { px(0.) };
                if viewport.size.height > px(0.) && correction != px(0.) {
                    let offset = self.summary_scroll.offset();
                    self.summary_scroll.set_offset(point(offset.x,offset.y+correction));
                    cx.notify();
                }
            }
        }
    }
    pub(super) fn progress_scroll_key(&self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if event.keystroke.modifiers.modified() || !(self.run.as_ref().is_some_and(|run|run.phase == Phase::Summary) || self.run.is_none() && self.route == Route::Progress) { return; }
        let scroll = self.keyboard_scroll();
        let y = match event.keystroke.key.as_str() {
            "pageup" => scroll.offset().y + scroll.bounds().size.height * 0.85,
            "pagedown" => scroll.offset().y - scroll.bounds().size.height * 0.85,
            "home" => px(0.),
            "end" => -scroll.max_offset().y,
            _ => return,
        };
        // Passive history/result rows are read by scrolling, not invented
        // buttons. Move within the existing app-local scope so autoscroll does
        // not immediately pull a focused action back into view.
        self.keyboard_scope.focus(window,cx);
        scroll.set_offset(point(scroll.offset().x,y.clamp(-scroll.max_offset().y,px(0.))));
        window.prevent_default();
        cx.stop_propagation();
        cx.notify();
    }
    fn recording_controls(&self, window: &Window, cx: &mut Context<Self>) -> Div {
        let mut bar = training_recording_bar().child(self.recording_button(
            "training-recording-record",
            if self.recording.recording {
                "Stop recording"
            } else {
                "Record training sample (30 seconds)"
            },
            false,
            window,
            cx,
        ));
        if self.recording.has_take {
            bar = bar.child(self.recording_button(
                "training-recording-save",
                "Save training WAV",
                true,
                window,
                cx,
            ));
        }
        if let Some(message) = self.recording.message.as_ref().filter(|m| !m.is_empty()) {
            bar = bar.child(self.probe(
                "training-recording-status",
                training_recording_status(message.clone(), window),
            ));
        }
        bar
    }
    fn recording_button(
        &self,
        id: &str,
        label: &str,
        save: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.probe(
            id,
            self.run_control(
                id,
                training_recording_button(id.to_owned(),label.to_owned(),None,window),
                if save { TrainingEvent::SaveRecording } else { TrainingEvent::RecordSample },
                cx,
            ),
        )
    }

    fn listening_orb(&self, compact: bool) -> Div {
        let diameter = if compact { 42. } else { 46. };
        div()
            .relative().size(px(diameter)).rounded_full().bg(rgb(ACCENT))
            .shadow(vec![BoxShadow {
                color: rgb(ACCENT_DEEP).alpha(0.28).into(),
                offset: point(px(0.), px(7.)), blur_radius: px(18.),
                spread_radius: px(0.), inset: false,
            }])
            .flex().items_center().justify_center()
            .child(colored_icon(TransportIcon::Mic, PANEL_DEEP).with_size(23))
            .child(self.listening_ring.clone())
    }

    fn dock_action(
        &self,
        id: &'static str,
        icon: TransportIcon,
        label: &'static str,
        aria: &'static str,
        action: TrainingEvent,
        compact: bool,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let index = usize::from(id == "training-run-skip");
        let motion = &self.dock_motion[index];
        let now = std::time::Instant::now();
        let (hover, hovering) = motion.hover.sample(now, cx.reduce_motion());
        let (press, pressing) = motion.press.sample(now, cx.reduce_motion());
        if hovering || pressing {
            window.request_animation_frame();
        }
        let height = if compact { 62. } else { 68. };
        let scale = 1. - 0.04 * press;
        let icon_size = (25. * scale).round() as u32;
        let icon_layer = |color, opacity| {
            div().absolute().inset_0().flex().items_center().justify_center()
                .opacity(opacity).child(colored_icon(icon, color).with_size(icon_size))
        };
        let dim = rgb(DIM);
        let text = rgb(TEXT);
        let label_color = Rgba {
            r: dim.r + (text.r - dim.r) * hover,
            g: dim.g + (text.g - dim.g) * hover,
            b: dim.b + (text.b - dim.b) * hover,
            a: 1.,
        };
        let button = div().id(id)
            .w(px(82.)).h(px(height)).flex_none()
            .flex().items_center().justify_center()
            .rounded(px(20.)).cursor_pointer()
            .aria_label(t(aria))
            .role(gpui_kit::accesskit::Role::Button)
            .on_hover(cx.listener(move |s, hovered: &bool, _, cx| {
                let motion = &mut s.dock_motion[index];
                // GPUI suppresses hover on mouse moves with a pending press.
                // Keep the pressed surface lit until release or cancellation.
                if *hovered || !motion.press.target {
                    motion.hover.set(*hovered);
                    cx.notify();
                }
            }))
            .on_mouse_down(MouseButton::Left, cx.listener(move |s, _, _, cx| {
                let motion = &mut s.dock_motion[index];
                motion.hover.set(true);
                motion.press.set(true);
                cx.notify();
            }))
            .on_mouse_up(MouseButton::Left, cx.listener(move |s, _, _, cx| {
                s.dock_motion[index].press.set(false);
                cx.notify();
            }))
            .on_mouse_up_out(MouseButton::Left, cx.listener(move |s, _, _, cx| {
                let motion = &mut s.dock_motion[index];
                motion.press.set(false);
                motion.hover.set(false);
                cx.notify();
            }))
            .child(div().w(px(82. * scale)).h(px(height * scale)).rounded(px(20. * scale))
                .bg(rgb(ACCENT).alpha(rgba(ACCENT_SOFT).a * hover))
                .flex().flex_col().items_center().justify_center().gap(px(4. * scale))
                .child(div().relative().size(px(34. * scale))
                    .child(icon_layer(DIM, 1. - hover))
                    .child(icon_layer(TEXT, hover)))
                .child(training_session_transport_label(t(label), DIM)
                    .text_color(label_color).text_size(px(12. * scale))));
        self.probe(id, self.run_control(id, button, action, cx))
    }

    fn running_dock(&self, compact: bool, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        self.probe(
            "training-run-dock",
            crate::dialog_scrim::panel_glass(
                training_session_responsive_dock(compact), 24., 1.18,
                rgb(0x171411).into(), rgb(PANEL).alpha(0.76).into(),
            )
                .id("training-run-dock")
                .role(gpui_kit::accesskit::Role::Group)
                .aria_label(t("training.transport.ariaControls"))
                .child(self.dock_action("training-run-replay", TransportIcon::TrainingReplay,
                    "training.transport.label.replay", "training.transport.aria.replay",
                    TrainingEvent::Replay, compact, window, cx))
                .child(training_session_transport_status(compact)
                    .id("training-run-listening")
                    .role(gpui_kit::accesskit::Role::Status)
                    .aria_label(t("training.transport.aria.listeningStatus"))
                    .child(self.listening_orb(compact))
                    .child(training_session_transport_label(t("training.transport.listening"), ACCENT)))
                .child(self.dock_action("training-run-skip", TransportIcon::TrainingSkip,
                    "training.transport.label.skip", "training.transport.aria.skip",
                    TrainingEvent::Skip, compact, window, cx)),
        )
    }
    pub(super) fn running(&self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let run = self.run.as_ref().unwrap();
        let height = f32::from(window.viewport_size().height);
        let compact = height <= 680.;
        let session_gap = if compact {
            4.
        } else {
            (height * 0.013).clamp(6., 12.)
        };
        if run.phase == Phase::Summary {
            let width = window.viewport_size().width.min(px(1040.));
            return div().relative().flex_1().min_h_0().flex().flex_col()
                .child(self.summary(run, compact, cx))
                .child(div().absolute().top_0().bottom_0()
                    .left((window.viewport_size().width - width) / 2.).w(width)
                    .child(production_scrollbar(&self.summary_scroll)))
                .into_any_element();
        }
        let interval_sets = run.prompt.kind == Kind::Interval && run.prompt.task == Task::Imitate;
        let (current, total) = if interval_sets {
            ((run.current - 1) / 3 + 1, run.total.div_ceil(3))
        } else {
            (run.current, run.total)
        };
        let progress = if interval_sets {
            format!(
                "{current} / {total} · {}",
                tv(
                    "training.program.repetition",
                    &[("attempt", ((run.current - 1) % 3 + 1).to_string())]
                )
            )
        } else {
            format!("{current} / {total}")
        };
        let heading = crate::dialog_scrim::panel_glass(
            training_session_responsive_head(window.viewport_size()), 24., 1.18,
            rgb(0x171411).into(), rgb(PANEL).alpha(0.72).into(),
        )
            .child(
                self.probe(
                    "training-run-exit",
                    div().id("training-run-exit")
                        .role(gpui_kit::accesskit::Role::Button)
                        .aria_label(t("training.session.aria.endSession"))
                        .size(px(44.)).rounded_full().cursor_pointer()
                        .flex().items_center().justify_center()
                        .hover(|style| style.bg(rgba(ACCENT_SOFT)))
                        .child(svg().path("training-session-back").size(px(22.)).text_color(rgb(ACCENT)))
                        .when(true,|d|self.run_control("training-run-exit",d,TrainingEvent::End,cx)),
                ),
            )
            .child(Self::text(uppercase(progress), 12., DIM).font_family(MONO_400)
                .id("training-run-exercise-progress")
                .role(gpui_kit::accesskit::Role::Label)
                .aria_label(tv("training.session.aria.exerciseProgress", &[
                    ("current", current.to_string()), ("total", total.to_string()),
                ])));
        let listens = shows_listening_dock(run);
        let stage = if listens && !window.is_a11y_active() {
            let mut style = StyleRefinement::default();
            style.size.width = Some(relative(1.).into());
            style.size.height = Some(relative(1.).into());
            div().flex_1().min_h_0().w_full().max_w(px(1040.)).mx_auto()
                .child(self.listening_stage.clone().cached(style))
                .into_any_element()
        } else {
            self.running_stage(run, window, cx).into_any_element()
        };
        div()
            .flex_1()
            .min_h_0()
            .w_full()
            .flex()
            .flex_col()
            .gap(px(session_gap))
            .py(px(session_gap))
            .when(self.recording_visible(), |d| {
                d.child(
                    self.probe(
                        "training-recording-bar",
                        self.recording_controls(window, cx)
                            .id("training-recording-bar"),
                    ),
                )
            })
            .child(heading)
            .child(stage)
            .when(listens, |d| d.child(self.running_dock(compact, window, cx)))
            .into_any_element()
    }
    fn running_stage(&self, run: &Snapshot, window: &Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let height = f32::from(window.viewport_size().height);
        let compact = height <= 680.;
        let reveal = run.prompt.task != Task::Identify || run.phase == Phase::Feedback;
        let target = &run.prompt.targets[run.target.min(run.prompt.targets.len() - 1)];
        let is_melody = run.melody_grid.is_some();
        let size = if is_melody {
            30.
        } else if compact {
            (height * 0.12).clamp(68., 86.)
        } else {
            (height * 0.13).clamp(80., 144.)
        };
        let sequence = (!is_melody).then(|| div()
            .id("training-run-sequence")
            .when(run.prompt.targets.len() > 1, |sequence| sequence
                .role(gpui_kit::accesskit::Role::Group)
                .aria_label(t("training.session.aria.targetNotes")))
            .h(px(if compact { 26. } else { 34. }))
            .flex()
            .justify_center()
            .gap(px(8.))
            .children(
                run.prompt
                    .targets
                    .iter()
                    .enumerate()
                    .filter(|_| run.prompt.targets.len() > 1)
                    .map(|(i, target)| {
                        let label = if reveal { target.note_name.clone() } else { "?".into() };
                        crate::a11y::text_region(("training-run-sequence-note", i), label.clone())
                            .min_w(px(36.))
                            .px(px(8.))
                            .py(px(4.))
                            .rounded_full()
                            .font_family("SingZ Mono 600")
                            .text_size(px(12.))
                            .line_height(px(18.))
                            .text_color(rgb(if i == run.target { ACCENT } else { DIM }))
                            .when(i == run.target, |d| d.bg(rgba(ACCENT_SOFT)))
                            .child(label)
                    }),
            ));
        let label = if run.prompt.task == Task::Identify && !reveal {
            match run.prompt.kind {
                Kind::Note => t("training.kindLabel.identifyNote"),
                Kind::Degree => t("training.kindLabel.identifyNumber"),
                Kind::Interval => t("training.kindLabel.identifyInterval"),
                Kind::Chord => t("training.kindLabel.identifyChordNote"),
                _ => t("training.kindLabel.identifyChord"),
            }
            .to_owned()
        } else {
            match run.prompt.kind {
                Kind::Note => t("training.exercise.note.label"),
                Kind::Degree | Kind::Scale => t("training.exercise.scaleDegree.label"),
                Kind::Interval => t("training.exercise.interval.label"),
                Kind::Chord | Kind::Arpeggio => {
                    let chord = run.prompt.chord.as_ref().unwrap();
                    let name = format!("{} {}", chord.root_name, quality(chord.quality));
                    if run.prompt.kind == Kind::Arpeggio {
                        tv("training.label.arpeggioOf", &[("chord", name)])
                    } else {
                        name
                    }
                }
                Kind::Melody => t("training.exercise.melody.label"),
                Kind::Mixed => unreachable!(),
            }
        };
        let grid = run.melody_grid.as_ref().map(|grid| {
            let width = f32::from(window.viewport_size().width) - 48.;
            let max_width = ((height - 640.) * (190. / 160.) + 290.).clamp(245., 480.);
            self.melody_grid(grid, run, width.clamp(1., max_width))
        });
        let current_note = if reveal { target.note_name.clone() } else { "?".into() };
        let target_stage = self.probe("training-run-target-stage",
            div().id("training-run-target-stage")
                .flex_none()
                .h(px(if compact {
                    138.
                } else {
                    (height * 0.28).clamp(176., 226.)
                }))
                .when(is_melody, |stage| stage.h(Length::Auto).min_h_0().flex_none().gap(px(6.)))
                .flex()
                .flex_col()
                .items_center()
                .child(
                    div().flex().items_center().justify_center()
                        .h(px(if is_melody { 14.5 } else if compact { 18. } else { 24. }))
                        .child(training_eyebrow(uppercase(format!("{} · {label}", key_label(&run.key))))),
                )
                .children(sequence)
                .children(grid)
                .child(
                    self.probe("training-run-current-target", div().id("training-run-current-target")
                      .when(is_melody, |target| target.role(gpui_kit::accesskit::Role::Label)
                          .aria_label(current_note.clone()))
                      .when(!is_melody, |target| target.flex_1())
                      .flex().items_center().child(
                        tracked_text(
                            current_note,
                            DISPLAY_800,
                            size,
                            -size * if is_melody { 0.02 } else { 0.07 },
                            TEXT,
                        )
                        .line_height(size * 0.86),
                    )),
                ));
        let stage = self.probe("training-run-stage",div().id("training-run-stage"))
            .flex_1()
            .min_h_0()
            .when(is_melody, |stage| stage.overflow_y_scroll().restrict_scroll_to_axis())
            .w_full()
            .max_w(px(1040.))
            .mx_auto()
            .px(px(if compact { 18. } else { 24. }))
            .pt(px(if compact {
                0.
            } else {
                (height * 0.012).clamp(4., 10.)
            }))
            .pb(px(if compact { 0. } else { 2. }))
            .text_center()
            .flex()
            .flex_col()
            .child(target_stage)
            .children(self.result_acknowledgement(run,compact));
        match run.phase {
            Phase::Preparing | Phase::Paused => stage.child(
                div()
                    .flex_1()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(18.))
                    .child(self.probe("training-run-paused-error", Self::text(
                        run.error.clone().unwrap_or_else(|| {
                            if run.phase == Phase::Paused {
                                t("training.session.ready.paused")
                            } else {
                                t("training.session.ready.preparing")
                            }
                        }),
                        16.,
                        DIM,
                    ).id("training-run-paused-error")))
                    .when(run.phase == Phase::Paused, |d| {
                        d.child(
                            self.probe(
                                "training-run-continue",
                                training_primary_enabled(
                                    "training-run-continue",
                                    t("training.session.readyAction.continue"),
                                    self.audio_available,
                                )
                                .when(true,|d|self.run_control("training-run-continue",d,TrainingEvent::Continue,cx)),
                            ),
                        )
                    }),
            ),
            Phase::Cue => stage.child(
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .items_center()
                    .justify_center()
                    .gap(px(12.))
                    .child(
                        Self::text(run.countdown.unwrap_or(1).to_string(), 76., ACCENT)
                            .font_family("SingZ Mono 760")
                            .line_height(px(76.)),
                    )
                    .child(Self::text(
                        match run.prompt.task {
                            Task::Identify => t("training.cue.identify"),
                            Task::Imitate => t("training.cue.imitate"),
                            Task::Find => t("training.cue.find"),
                        },
                        12.,
                        DIM,
                    )),
            ),
            Phase::Respond if run.prompt.task == Task::Identify => {
                stage.child(self.answers(run, f32::from(window.viewport_size().width) - if compact { 36. } else { 48. }, cx))
            }
            Phase::Respond | Phase::Completing => {
                let cents = run
                    .display_midi
                    .map(|m| ((m - target.midi as f64) * 100.) as f32);
                let spoken = match cents {
                    None => tv("training.session.accessible.listeningFor", &[("target", target.note_name.clone())]),
                    Some(_) if !run.pitch_steady => tv("training.session.accessible.voiceDetected", &[("target", target.note_name.clone())]),
                    Some(cents) => tv("training.session.accessible.pitchSteady", &[
                        ("target", target.note_name.clone()),
                        ("guidance", t(if cents.abs() <= run.tolerance as f32 {
                            "training.session.pitch.onTarget"
                        } else if cents > 0. {
                            "training.session.pitch.sharp"
                        } else {
                            "training.session.pitch.flat"
                        })),
                    ]),
                };
                let detected = run
                    .display_midi
                    .map(|m| {
                        crate::training_music::note_name(m.round() as i32, self.tonic, self.minor)
                    })
                    .unwrap_or_else(|| "—".into());
                let guidance = match cents {
                    None => tv(
                        "training.session.runway.holdInstruction",
                        &[
                            ("cents", run.tolerance.to_string()),
                            ("seconds", labels::hold_seconds(run.prompt.kind)),
                        ],
                    ),
                    Some(c) if c.abs() <= run.tolerance as f32 => {
                        t("training.session.runway.inTune")
                    }
                    Some(c) if c > 0. => t("training.session.runway.lower"),
                    _ => t("training.session.runway.higher"),
                };
                let guidance_size = if compact { 17. } else { 20. };
                let runway_label = |text, color| {
                    div().font_family("SingZ Mono 650").font_weight(FontWeight::NORMAL)
                        .text_size(px(12.))
                        .line_height(singz_uikit::css_normal_line_metrics(window, "SingZ Mono 650", 12.).0)
                        .text_color(rgb(color)).child(singz_uikit::tracked_label(text, 0.08))
                };
                stage.child(
                    div()
                        .w_full()
                        .max_w(px(880.))
                        .mx_auto()
                        .flex_none()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .mb(px(if compact { 4. } else { 8. }))
                                .child(div().flex_1().min_w_0().flex().justify_center().child(runway_label(
                                    uppercase(t("training.session.pitch.flat")), DIM,
                                )))
                                .child(runway_label(format!("±{}¢", run.tolerance), ACCENT))
                                .child(div().flex_1().min_w_0().flex().justify_end().child(runway_label(
                                    uppercase(t("training.session.pitch.sharp")), DIM,
                                ))),
                        )
                        .child(self.probe("training-run-runway",
                            training_runway(
                                cents,
                                run.tolerance as f32,
                                if compact {
                                    72.
                                } else {
                                    (height * 0.14).clamp(88., 112.)
                                },
                            )
                            .when(compact, |d| d.rounded(px(20.))).id("training-run-runway"),
                        ))
                        .child(
                            div()
                                .min_h(px(if compact {
                                    40.
                                } else {
                                    (height * 0.08).clamp(48., 62.)
                                }))
                                .mt(px(4.))
                                .flex()
                                .justify_between()
                                .items_center()
                                .child(
                                    div()
                                        .px(px(if compact { 10. } else { 12. }))
                                        .py(px(if compact { 3. } else { 8. }))
                                        .flex()
                                        .flex_col()
                                        .gap(px(5.))
                                        .text_left()
                                        .child(training_session_text(
                                            uppercase(t("training.session.runway.youAreSinging")),
                                            MONO_400,
                                            12.,
                                            DIM,
                                            window,
                                        ))
                                        .child(training_session_text(
                                            detected,
                                            "SingZ Mono 760",
                                            if compact { 26. } else { 32. },
                                            TEXT,
                                            window,
                                        )),
                                )
                                .child(
                                    training_session_text(
                                        cents
                                            .map(|c| {
                                                format!(
                                                    "{}¢ {}",
                                                    c.abs().round(),
                                                    if c.abs() <= run.tolerance as f32 {
                                                        t("training.session.pitch.onTarget")
                                                            .to_lowercase()
                                                    } else if c > 0. {
                                                        t("training.word.sharp")
                                                    } else {
                                                        t("training.word.flat")
                                                    }
                                                )
                                            })
                                            .unwrap_or_else(|| t("training.session.pitch.listening")),
                                        DISPLAY_650,
                                        22.,
                                        TEXT,
                                        window,
                                    )
                                    .px(px(if compact {
                                        10.
                                    } else {
                                        12.
                                    })),
                                ),
                        )
                        .child(crate::a11y::progress(
                            training_hold_meter(run.progress).id("training-run-hold-progress"),
                            t("training.session.runway.ariaHoldProgress"),
                            run.progress,
                        ))
                        .child(crate::a11y::live_region("training-run-pitch-status", Some(spoken.into()), false))
                        .child(
                            self.probe(
                                "training-run-guidance",
                                training_session_text(
                                    guidance,
                                    DISPLAY_400,
                                    guidance_size,
                                    TEXT,
                                    window,
                                )
                                .mt(px(if compact { 6. } else { 12. }))
                                .id("training-run-guidance"),
                            ),
                        ),
                )
            }
            Phase::Feedback => stage,
            Phase::Summary => unreachable!(),
        }
    }

    fn answers(&self, run: &Snapshot, available_width: f32, cx: &mut Context<Self>) -> Div {
        let mut answers: Vec<(String, String, Answer)> = vec![];
        match run.prompt.kind {
            Kind::Note => {
                for pc in 0..12 {
                    let name =
                        crate::training_music::note_name(60 + pc as i32, self.tonic, self.minor);
                    answers.push((
                        name.trim_end_matches(|c: char| c.is_ascii_digit()).into(),
                        "".into(),
                        Answer::Note(pc),
                    ));
                }
            }
            Kind::Degree => {
                for degree in 1..=7 {
                    answers.push((
                        degree.to_string(),
                        tv(
                            "training.identify.scaleDegreeDetail",
                            &[("n", degree.to_string())],
                        ),
                        Answer::Degree(degree),
                    ));
                }
            }
            Kind::Interval => {
                for number in 2..=8 {
                    for direction in [Direction::Ascending, Direction::Descending] {
                        answers.push((
                            [
                                capitalize(t("training.word.second")),
                                capitalize(t("training.word.third")),
                                capitalize(t("training.word.fourth")),
                                capitalize(t("training.word.fifth")),
                                capitalize(t("training.word.sixth")),
                                capitalize(t("training.word.seventh")),
                                capitalize(t("training.word.octave")),
                            ][number as usize - 2]
                                .clone(),
                            t(if direction == Direction::Ascending {
                                "training.word.ascending"
                            } else {
                                "training.word.descending"
                            }),
                            Answer::Interval(number, direction),
                        ));
                    }
                }
            }
            Kind::Chord => {
                for role in [Role::Root, Role::Third, Role::Fifth] {
                    answers.push((
                        match role {
                            Role::Root => capitalize(t("training.word.root")),
                            Role::Third => capitalize(t("training.word.third")),
                            Role::Fifth => capitalize(t("training.word.fifth")),
                        }
                        .into(),
                        "".into(),
                        Answer::Chord(role),
                    ));
                }
            }
            Kind::Arpeggio => {
                for degree in 1..=7 {
                    let quality = if self.minor {
                        [
                            Quality::Minor,
                            Quality::Diminished,
                            Quality::Major,
                            Quality::Minor,
                            Quality::Major,
                            Quality::Major,
                            Quality::Major,
                        ][degree - 1]
                    } else {
                        [
                            Quality::Major,
                            Quality::Minor,
                            Quality::Minor,
                            Quality::Major,
                            Quality::Major,
                            Quality::Minor,
                            Quality::Diminished,
                        ][degree - 1]
                    };
                    answers.push((
                        tv(
                            "training.identify.degreeLabel",
                            &[("n", degree.to_string())],
                        ),
                        self::quality(quality).into(),
                        Answer::Arpeggio(degree as u8, quality),
                    ));
                }
            }
            _ => {}
        }
        let columns = (((available_width.min(720.) - 38. + 7.) / (100. + 7.)) as usize)
            .clamp(1, answers.len().max(1));
        let buttons = answers
            .into_iter()
            .enumerate()
            .map(|(index, (label, detail, answer))| {
                let button = training_answer(("training-answer", index))
                    .aria_label(if detail.is_empty() {label.clone()} else {format!("{label} · {detail}")})
                    .min_w_0().border_color(rgba(LINE))
                    .child(answer_label(label))
                    .when(!detail.is_empty(), |d| {
                        d.child(Self::text(labels::capitalize_words(&detail), 12., DIM).line_height(px(15.)))
                    })
                    .when(true,|d|self.run_control(format!("training-answer-{index}"),d,TrainingEvent::Answer(answer),cx));
                self.probe(format!("training-answer-{index}"), button)
            });
        div()
            .relative()
            .w_full()
            .max_w(px(720.))
            .mx_auto()
            .mt(px(7.))
            .p(px(18.))
            .pt(px(26.))
            .border_1()
            .border_color(rgba(LINE_STRONG))
            .rounded(px(12.))
            .bg(rgba(0x1b1814b8))
            .child(div().absolute().top(px(-9.)).left_0().right_0().flex().justify_center()
                .child(Self::text(t("training.session.identify.legend"), 13., TEXT)
                    .font_family("SingZ Display 720").line_height(px(18.)).px(px(7.)).bg(rgb(BG))))
            .child(div().grid().grid_cols(columns as u16).gap(px(7.)).children(buttons))
    }
    fn summary(&self, run: &Snapshot, compact:bool, cx: &mut Context<Self>) -> AnyElement {
        let copy=labels::summary_copy(run);
        div()
            .id("training-summary-scroll")
            .track_scroll(&self.summary_scroll)
            .overflow_y_scroll()
            .flex_1()
            .min_h_0()
            .w_full()
            .child(
                div()
                    .max_w(px(1040.))
                    .mx_auto()
                    .px(px(42.))
                    .pt(px(30.))
                    .pb(px(42.))
                    .child(
                        div().mb(px(26.))
                            .child(training_eyebrow(uppercase(t("training.summary.eyebrow"))))
                            .child(Self::heading(copy.heading,34.).mt(px(5.)).mb(px(6.)))
                            .child(Self::text(copy.description,15.,DIM).line_height(px(23.25))),
                    )
                    .children(self.result_acknowledgement(run,compact))
                    .child(
                        training_summary_strip().id("training-summary-metrics")
                            .role(gpui_kit::accesskit::Role::Group)
                            .aria_label(t("training.summary.ariaMetrics"))
                            .children(
                            [
                                (
                                    t("training.session.pitch.onTarget"),
                                    run.correct.to_string(),
                                ),
                                (t("training.metric.close"), run.close.to_string()),
                                (
                                    t("training.metric.averageError"),
                                    run.average_absolute_cents
                                        .map(|v| format!("{v:.0}¢"))
                                        .unwrap_or_else(|| "—".into()),
                                ),
                                (
                                    t("training.metric.voiceDetected"),
                                    run.voiced_ratio
                                        .map(|v| format!("{:.0}%", v * 100.))
                                        .unwrap_or_else(|| "—".into()),
                                ),
                                (
                                    t("training.metric.pitchHeldSteady"),
                                    run.stable_ratio
                                        .map(|v| format!("{:.0}%", v * 100.))
                                        .unwrap_or_else(|| "—".into()),
                                ),
                            ]
                            .into_iter()
                            .enumerate()
                            .map(|(index, (label, value))| {
                                Self::metric(uppercase(&label), value.clone(), index == 0)
                                    .id(("training-summary-metric", index))
                                    .role(gpui_kit::accesskit::Role::Label)
                                    .aria_label(label)
                                    .aria_value(value)
                            }),
                        ),
                    )
                    .child(
                        div()
                            .my(px(22.))
                            .border_t_1()
                            .border_color(rgba(LINE))
                            .children(run.outcomes.iter().enumerate().map(|(i, outcome)| {
                                div()
                                    .flex()
                                    .gap(px(12.))
                                    .min_h(px(48.))
                                    .items_center()
                                    .border_b_1()
                                    .border_color(rgba(LINE))
                                    .child(Self::text((i + 1).to_string(), 12., DIM).font_family(MONO_400).w(px(34.)).flex_none())
                                    .child(
                                        Self::text(
                                            run.outcome_prompts
                                                .get(i)
                                                .map(instruction)
                                                .unwrap_or_else(|| {
                                                    tv(
                                                        "training.outcome.exerciseFallback",
                                                        &[("n", (i + 1).to_string())],
                                                    )
                                                }),
                                            12.,
                                            DIM,
                                        )
                                        .flex_1(),
                                    )
                                    .child(Self::text(super::outcome(outcome), 12., TEXT).font_family(DISPLAY_650))
                            })),
                    )
                    .child(
                        div()
                            .flex()
                            .gap(px(9.))
                            .child(
                                self.probe(
                                    "training-run-restart",
                                    training_primary(
                                        "training-run-restart",
                                        t("training.summary.restart"),
                                    )
                                    .when(true,|d|self.run_control("training-run-restart",d,TrainingEvent::Restart,cx)),
                                ),
                            )
                            .child(
                                self.probe(
                                    "training-run-back",
                                    ghost_pill(
                                        "training-run-back",
                                        t("training.summary.backToTraining"),
                                    )
                                    .when(true,|d|self.run_control("training-run-back",d,TrainingEvent::End,cx)),
                                ),
                            )
                            .when(
                                self.preparation_matches(self.song.as_ref().map(|s| s.source)),
                                |d| {
                                    d.child(
                                        self.probe(
                                            "training-run-song",
                                            ghost_pill(
                                                "training-run-song",
                                                t("training.summary.backToSong"),
                                            )
                                            .when(true,|d|self.run_control("training-run-song",d,TrainingEvent::BackToSong,cx)),
                                        ),
                                    )
                                },
                            ),
                    ),
            )
            .into_any_element()
    }
}
// CSS easing times are x coordinates of the Bézier, not its parameter.
fn cubic_bezier(progress: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    let (mut lower, mut upper) = (0., 1.);
    for _ in 0..12 {
        let t = (lower + upper) * 0.5;
        let x = 3. * (1. - t) * t * (x1 * (1. - t) + x2 * t) + t * t * t;
        if x < progress {
            lower = t;
        } else {
            upper = t;
        }
    }
    let t = (lower + upper) * 0.5;
    3. * (1. - t) * t * (y1 * (1. - t) + y2 * t) + t * t * t
}
fn quality(quality: Quality) -> String {
    match quality {
        Quality::Major => t("training.word.major"),
        Quality::Minor => t("training.word.minor"),
        Quality::Diminished => t("training.word.diminished"),
        Quality::Augmented => t("training.word.augmented"),
    }
}

#[cfg(test)]
mod tests {
    use super::{ACCENT, Duration, Kind, ListeningRing, Phase, TrainingScreen, cubic_bezier};
    use gpui_kit::{
        Animation, AnimationExt, AppContext, Context, Entity, IntoElement, ParentElement, Render,
        Styled, TestAppContext, Window, div, px, rgb, size,
    };

    struct RingComparison {
        ring: Entity<ListeningRing>,
        diameter: f32,
    }

    impl Render for RingComparison {
        fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
            let diameter = self.diameter;
            let reference = div().absolute().rounded_full().border_1()
                .border_color(rgb(ACCENT).alpha(0.42));
            let reference = if cx.reduce_motion() {
                reference.top(px(-4.)).bottom(px(-4.)).left(px(-4.)).right(px(-4.)).into_any_element()
            } else {
                reference.with_animation(
                    "listening-reference",
                    Animation::new(Duration::from_millis(1800)).repeat(),
                    move |ring, phase| {
                        let progress = cubic_bezier(1. - (2. * phase - 1.).abs(), 0.42, 0., 0.58, 1.);
                        let edge = (diameter + 8.) * (0.96 + 0.08 * progress);
                        let offset = px((diameter - edge) / 2.);
                        ring.size(px(edge)).left(offset).top(offset).opacity(0.45 + 0.45 * progress)
                    },
                ).into_any_element()
            };
            div().size_full().child(
                div().relative().left(px(19.25)).top(px(7.25)).size(px(diameter))
                    .child(reference).child(self.ring.clone()),
            )
        }
    }

    #[test]
    fn listening_ring_preserves_the_layout_animation_paint() {
        for (diameter, scale) in [(42., 1.), (46., 2.)] {
            let mut cx = TestAppContext::single();
            let clock = cx.executor();
            let (_, cx) = cx.add_window_view(|_, cx| RingComparison {
                ring: cx.new(|_| ListeningRing::default()),
                diameter,
            });
            let height = if diameter == 42. { 640. } else { 800. };
            cx.simulate_resize(size(px(1060.), px(height)));
            cx.update(|window, _| window.set_scale_factor(scale));
            for step in [0, 450, 450, 450, 450] {
                clock.advance_clock(Duration::from_millis(step));
                cx.update(|window, app| {
                    window.simulate_next_frame(app);
                    window.draw(app).clear(app);
                    assert_matching_ring_quads(window);
                });
            }
            cx.update(|window, app| {
                app.set_reduce_motion(true);
                window.simulate_next_frame(app);
                window.draw(app).clear(app);
                assert_matching_ring_quads(window);
                assert_eq!(window.simulate_next_frame(app), 0);
            });
        }
    }

    #[test]
    fn listening_ticks_reuse_the_stage_and_pitch_changes_redraw_it() {
        let mut cx = TestAppContext::single();
        let clock = cx.executor();
        let mut run = crate::training_run::Run::new(
            crate::training_domain::Config { kind: Kind::Melody, ..Default::default() },
            0, 0., 10.,
        ).unwrap();
        run.phase = Phase::Respond;
        let snapshot = run.snapshot();
        let (training, cx) = cx.add_window_view(|window, cx| {
            let mut training = TrainingScreen::new(window, cx);
            training.set_history(std::sync::Arc::new(crate::training_store::Snapshot {
                loaded: true,
                ..Default::default()
            }), cx);
            training.set_run(Some(snapshot.clone()), cx);
            training
        });
        let first = cx.update(|window, app| {
            window.draw(app).clear(app);
            training.read(app).listening_stage.read(app).renders
        });
        assert!(first > 0);

        clock.advance_clock(Duration::from_millis(450));
        cx.update(|window, app| {
            assert!(window.simulate_next_frame(app) > 0);
            window.draw(app).clear(app);
            assert_eq!(training.read(app).listening_stage.read(app).renders, first);
        });

        cx.update(|window, app| {
            window.refresh();
            window.draw(app).clear(app);
            assert_eq!(training.read(app).listening_stage.read(app).renders, first + 1);
        });

        cx.update(|_, app| {
            let mut snapshot = snapshot;
            snapshot.display_midi = Some(61.);
            training.update(app, |training, cx| training.set_run(Some(snapshot), cx));
        });
        cx.update(|window, app| {
            window.draw(app).clear(app);
            assert_eq!(training.read(app).listening_stage.read(app).renders, first + 2);
            assert!(training.read(app).listening_ring.read(app).started_at.is_some());
            training.update(app, |training, cx| training.end_run(cx));
            assert!(training.read(app).listening_ring.read(app).started_at.is_none());
        });
    }

    fn assert_matching_ring_quads(window: &Window) {
        let quads = window.painted_quads();
        assert_eq!(quads.len(), 8);
        let (reference, ring) = quads.split_at(4);
        for (reference, ring) in reference.iter().zip(ring) {
            assert_eq!(reference.bounds, ring.bounds);
            assert_eq!(reference.content_mask, ring.content_mask);
            assert_eq!(reference.corner_radii, ring.corner_radii);
            assert_eq!(reference.border_widths, ring.border_widths);
            assert_eq!(reference.border_color, ring.border_color);
        }
    }
}
