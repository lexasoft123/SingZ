use super::*;

const VOICE: u32 = 0x5be3b0;
const DANGER: u32 = 0xff7a5c;
const CONTROLS: f32 = timeline_host::LANE_CONTROLS_WIDTH;
const LINE: u32 = 0xfff0d614;
const STRONG: u32 = 0xfff0d633;

#[derive(Default)]
pub(super) struct LiveWave {
    pub(super) started: Option<Instant>,
    pub(super) tempo: f64,
    pub(super) peaks: Arc<Vec<f32>>,
    step: f64,
}

impl LiveWave {
    pub(super) fn start(tempo: f64) -> Self {
        Self {
            started: Some(Instant::now()),
            tempo,
            step: 0.05,
            peaks: Arc::default(),
        }
    }

    pub(super) fn elapsed(&self) -> f64 {
        self.started
            .map_or(0., |started| started.elapsed().as_secs_f64())
    }

    fn visible_elapsed(&self) -> f64 {
        (self.elapsed() * 10.).floor() / 10.
    }

    pub(super) fn sample(&mut self, peak_db: Option<f64>) {
        let Some(peak_db) = peak_db else { return };
        let mut index = (self.elapsed() / self.step) as usize;
        let peaks = Arc::make_mut(&mut self.peaks);
        while index >= 100_000 {
            for i in 0..peaks.len().div_ceil(2) {
                peaks[i] = peaks[2 * i].max(peaks.get(2 * i + 1).copied().unwrap_or(0.));
            }
            peaks.truncate(peaks.len().div_ceil(2));
            self.step *= 2.;
            index /= 2;
        }
        if peaks.len() <= index {
            peaks.resize(index + 1, 0.);
        }
        peaks[index] = peaks[index].max(scale_voice_peak(10_f32.powf(peak_db as f32 / 20.)));
    }
}

pub(super) fn take_song_span(sidecar: &serde_json::Value, duration: f64) -> Option<f64> {
    let segments = sidecar["settings"].as_array()?;
    segments
        .iter()
        .enumerate()
        .try_fold(0., |span, (i, segment)| {
            let from = segment["atSec"].as_f64()?.min(duration);
            let to = segments
                .get(i + 1)
                .and_then(|next| next["atSec"].as_f64())
                .unwrap_or(duration)
                .min(duration);
            Some(span + (to - from).max(0.) * segment["tempo"].as_f64()?)
        })
}

pub(super) fn tenths(seconds: f64) -> String {
    let seconds = seconds.max(0.);
    format!("{}:{:04.1}", (seconds / 60.).floor() as u64, seconds % 60.)
}

#[derive(Clone, Copy)]
struct ClipGeometry {
    left: f32,
    width: f32,
}

impl ClipGeometry {
    fn new(start: f64, duration: f64, view_start: f64, view_span: f64) -> Option<Self> {
        if view_span <= 0. {
            return None;
        }
        let left = ((start - view_start) / view_span) as f32;
        let width = ((duration / view_span) as f32).max(0.003);
        (left < 1. && left + width > 0.).then_some(Self { left, width })
    }

    fn place<E: Styled>(self, element: E) -> E {
        element
            .absolute()
            .top(px(1.))
            .bottom(px(1.))
            .left(relative(self.left))
            .w(relative(self.width))
            .min_w(px(6.))
    }
}

pub(crate) fn hint(element: Stateful<Div>, label: String) -> Stateful<Div> {
    hint_for_focus(element, label, None)
}

pub(super) fn hint_for_focus(
    element: Stateful<Div>,
    label: String,
    focus: Option<FocusHandle>,
) -> Stateful<Div> {
    let label: SharedString = label.into();
    let bounds = Rc::new(Cell::new(Bounds::default()));
    let anchor = bounds.clone();
    let focus_label = label.clone();
    element
        .aria_description(label.clone())
        .tooltip_show_delay(Duration::from_millis(400))
        .child(
            canvas(
                move |b, w, cx| {
                    anchor.set(b);
                    if focus.as_ref().is_some_and(|focus| focus.is_focused(w))
                        && w.last_input_was_keyboard()
                        && b.intersects(&w.content_mask().bounds)
                    {
                        let mut tip = voice_tip(b, focus_label.clone(), w.viewport_size().width)
                            .into_any_element();
                        tip.layout_as_root(AvailableSpace::min_size(), w, cx);
                        w.defer_draw(tip, point(px(0.), px(0.)), usize::MAX, None);
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0(),
        )
        .tooltip(move |_, cx| {
            cx.new(|_| VoiceHint {
                label: label.clone(),
                anchor: bounds.clone(),
            })
            .into()
        })
}

struct VoiceHint {
    label: SharedString,
    anchor: Rc<Cell<Bounds<Pixels>>>,
}

impl Render for VoiceHint {
    fn render(&mut self, window: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        voice_tip(
            self.anchor.get(),
            self.label.clone(),
            window.viewport_size().width,
        )
    }
}

fn voice_tip(target: Bounds<Pixels>, label: SharedString, viewport_width: Pixels) -> Div {
    let width = px(280.).min(viewport_width - px(16.));
    let surface = rgb(0x1d1915);
    div().child(
        anchored()
            .anchor(Anchor::BottomCenter)
            .attach(target, Anchor::TopCenter)
            .offset(point(px(0.), px(-8.)))
            .snap_to_window_with_margin(px(6.))
            .child(
                div()
                    .relative()
                    .max_w(width)
                    .px(px(9.))
                    .py(px(5.))
                    .bg(surface)
                    .border_1()
                    .border_color(rgba(STRONG))
                    .rounded(px(8.))
                    .shadow(vec![
                        BoxShadow::new(px(0.), px(8.), rgba(0x00000080).into())
                            .blur_radius(px(12.)),
                    ])
                    .font_family("SingZ Display 400")
                    .text_size(px(11.5))
                    .line_height(px(16.1))
                    .text_color(rgb(TEXT))
                    .child(label)
                    .child(
                        canvas(
                            |b, _, _| b,
                            move |_, b, w, _| {
                                if b.size.width < px(20.) {
                                    return;
                                }
                                let x = target
                                    .center()
                                    .x
                                    .clamp(b.left() + px(10.), b.right() - px(10.));
                                let above = b.center().y < target.center().y;
                                let edge = if above {
                                    b.bottom() - px(1.)
                                } else {
                                    b.top() + px(1.)
                                };
                                let tip = edge + px(if above { 5. } else { -5. });
                                let mut arrow = PathBuilder::fill();
                                arrow.move_to(point(x - px(5.), edge));
                                arrow.line_to(point(x, tip));
                                arrow.line_to(point(x + px(5.), edge));
                                arrow.close();
                                if let Ok(arrow) = arrow.build() {
                                    w.paint_path(arrow, surface);
                                }
                            },
                        )
                        .absolute()
                        .inset_0(),
                    ),
            ),
    )
}

pub(crate) fn icon_button(id: impl Into<ElementId>, color: impl Into<Hsla>) -> Stateful<Div> {
    div()
        .id(id)
        .size(px(24.))
        .flex_none()
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(7.))
        .border_1()
        .border_color(rgba(0))
        .text_color(color)
        .cursor(CursorStyle::PointingHand)
}

pub(crate) fn icon(path: &'static str, color: Hsla) -> Svg {
    svg().path(path).size(px(15.)).text_color(color)
}

fn button_hover(d: StyleRefinement) -> StyleRefinement {
    d.bg(rgba(LINE)).text_color(rgb(TEXT))
}

pub(in crate::voice_takes_ui) fn glint(color: impl Into<Hsla>, radius: f32) -> Vec<BoxShadow> {
    vec![BoxShadow::new(px(0.), px(0.), color.into()).blur_radius(px(radius))]
}

pub(super) fn focus_ring(d: StyleRefinement) -> StyleRefinement {
    d.shadow(vec![
        BoxShadow::new(px(0.), px(0.), rgb(ACCENT).into()).spread_radius(px(2.)),
    ])
}

fn pulse(epoch: Option<Instant>, period: f32, enabled: bool) -> f32 {
    if !enabled {
        return 1.;
    }
    epoch.map_or(1., |since| {
        let angle = since.elapsed().as_secs_f32() / period * std::f32::consts::TAU;
        1. - 0.65 * (0.5 - 0.5 * angle.cos())
    })
}

#[derive(Clone, PartialEq)]
pub(crate) struct RecordControl {
    blocked: bool,
    label: String,
    tip: String,
    armed: Option<Instant>,
    recording: bool,
    animate: bool,
    clock: Option<String>,
}

impl RecordControl {
    pub(crate) fn enabled(&self) -> bool {
        !self.blocked
    }

    pub(crate) fn animating(&self) -> bool {
        self.animate && self.armed.is_some()
    }

    pub(crate) fn button(&self) -> Stateful<Div> {
        let border: Hsla = if self.recording || self.armed.is_some() {
            rgb(DANGER).into()
        } else {
            rgba(STRONG).into()
        };
        let core = div()
            .size(px(14.))
            .rounded(if self.recording { px(3.) } else { px(7.) })
            .opacity(pulse(
                self.armed,
                if self.recording { 1. } else { 1.2 },
                self.animate,
            ))
            .bg(rgb(if self.recording { 0x2b0f08 } else { DANGER }));
        hint(
            a11y::button(
                div()
                    .id("transport-record")
                    .size(px(36.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded_full()
                    .border_2()
                    .border_color(border)
                    .when(self.recording, |d| d.bg(rgb(DANGER)))
                    .when(!self.blocked, |d| {
                        d.cursor(CursorStyle::PointingHand)
                            .hover(|s| s.border_color(rgb(DANGER)))
                    })
                    .when(self.blocked, |d| d.opacity(0.35)),
                self.label.clone(),
            )
            .when(self.blocked, |d| {
                d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
            })
            .child(core),
            self.tip.clone(),
        )
    }

    pub(crate) fn clock(&self) -> Option<Div> {
        self.clock.clone().map(|text| {
            div()
                .min_w(px(44.))
                .flex_none()
                .font_family("SingZ Mono 400")
                .text_size(px(11.))
                .text_color(rgb(DANGER))
                .child(text)
        })
    }
}

impl Player {
    pub(in crate::voice_takes_ui) fn voice_lane_focus(
        &self,
        id: &'static str,
        button: Stateful<Div>,
        enabled: bool,
    ) -> Stateful<Div> {
        let focus = self.voice_takes.lane_focus[id].clone().tab_stop(enabled);
        button.track_focus(&focus).when(enabled, |d| {
            d.on_mouse_down(MouseButton::Left, move |_, w, cx| focus.focus(w, cx))
                .tab_index(0)
                .focus_visible(focus_ring)
        })
    }

    #[cfg(feature = "ui-tests")]
    pub(crate) fn voice_arm_focused(&self, window: &Window) -> bool {
        self.voice_takes.lane_focus["take-arm"].is_focused(window)
    }

    pub(crate) fn voice_input_focused(&self, window: &Window) -> bool {
        self.voice_takes.lane_focus["take-input"].is_focused(window)
    }

    pub(crate) fn scroll_voice_rows(
        &mut self,
        event: &ScrollEvent,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let takes = &mut self.voice_takes;
        let delta = event.delta.pixel_delta(window.line_height());
        let max = takes.clip_scroll.max_offset().y;
        if max <= px(0.)
            || event.modifiers.control
            || event.modifiers.platform
            || delta.y.abs() <= delta.x.abs()
            || !takes.clip_bounds.get().contains(&event.position)
        {
            return false;
        }
        let offset = takes.clip_scroll.offset();
        let top = (offset.y + delta.y).clamp(-max, px(0.));
        if top != offset.y {
            takes.clip_scroll.set_offset(point(offset.x, top));
            takes.clip_hint_suspended = true;
            cx.notify();
        }
        cx.stop_propagation();
        true
    }

    pub(crate) fn voice_lane_mounted(&self) -> bool {
        self.backend.is_some() && self.project.is_some() && !self.loading
    }

    pub(crate) fn voice_animating(&self, cx: &App) -> bool {
        self.voice_lane_mounted()
            && !cx.reduce_motion()
            && (self.voice_takes.armed_since.is_some()
                || self.voice_takes.live.is_some()
                || self.voice_takes.lane == LaneState::Preparing)
    }

    pub(crate) fn voice_record_control(&self, modal: bool, cx: &App) -> Option<RecordControl> {
        self.backend.as_ref()?;
        let takes = &self.voice_takes;
        let recording = takes.recording_at.is_some();
        let label = i18n::t(if recording {
            "player.voice.stop"
        } else {
            "player.voice.record"
        });
        let block = self.record_block();
        let tip = if recording {
            None
        } else {
            block.and_then(model::block_text)
        };
        Some(RecordControl {
            blocked: takes.capture.is_some()
                || (!recording
                    && (block.is_some() || takes.editing() || !self.can_start_voice_record())),
            tip: tip.map(i18n::t).unwrap_or_else(|| label.clone()),
            label,
            armed: takes
                .live
                .as_ref()
                .and_then(|live| live.started)
                .or(takes.armed_since),
            recording,
            animate: !modal && !cx.reduce_motion(),
            clock: takes
                .live
                .as_ref()
                .map(|live| tenths(live.visible_elapsed())),
        })
    }

    pub(crate) fn voice_outside_press(&mut self, position: Point<Pixels>, cx: &mut Context<Self>) {
        let takes = &mut self.voice_takes;
        if takes.focused
            && !takes
                .voice_targets
                .borrow()
                .iter()
                .any(|target| target.contains(&position))
        {
            takes.focused = false;
            cx.notify();
        }
    }

    fn voice_interactive_bounds(&self, element: Stateful<Div>, clip: bool) -> Stateful<Div> {
        let targets = self.voice_takes.voice_targets.clone();
        let clip_bounds = self.voice_takes.clip_bounds.clone();
        let lane = self.stem_scroll_handle.clone();
        element.child(
            canvas(
                move |bounds, _, _| {
                    let bounds = bounds.intersect(&lane.bounds());
                    let bounds = if clip {
                        bounds.intersect(&clip_bounds.get())
                    } else {
                        bounds
                    };
                    if bounds.size.width > px(0.) && bounds.size.height > px(0.) {
                        targets.borrow_mut().push(bounds);
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0(),
        )
    }

    pub(crate) fn voice_gutter_stripe(&self) -> impl IntoElement + use<> {
        let bounds = self.voice_takes.lane_bounds.clone();
        let scroll = self.stem_scroll_handle.clone();
        let color = if self.voice_takes.recording_at.is_some() {
            rgb(DANGER)
        } else if self.voice_takes.armed.is_some() {
            rgb(DANGER).alpha(0.7)
        } else {
            rgb(VOICE).alpha(0.35)
        };
        canvas(
            |b, _, _| b,
            move |_, b, w, _| {
                let row = bounds.get().intersect(&scroll.bounds());
                if row.size.height > px(2.) {
                    w.paint_quad(fill(
                        Bounds::new(
                            point(b.left(), row.top() + px(1.)),
                            size(px(3.), row.size.height - px(2.)),
                        ),
                        color,
                    ));
                }
            },
        )
        .absolute()
        .left_0()
        .top_0()
        .bottom_0()
        .w(px(3.))
    }

    pub(crate) fn voice_take_strip(
        &self,
        modal: bool,
        timeline_width: f32,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let takes = &self.voice_takes;
        let targets = takes.voice_targets.clone();
        let recording = takes.recording_at.is_some();
        let view = self.settings.read(cx).voice_view();
        let title = i18n::t("player.voice.name");
        let controls = div()
            .relative()
            .w(px(CONTROLS))
            .flex_none()
            .pl(px(4.))
            .pr(px(34.))
            .py(px(8.))
            .gap(px(7.))
            .flex()
            .flex_col()
            .justify_center()
            .bg(linear_gradient(
                90.,
                linear_color_stop(rgb(VOICE).alpha(0.05), 0.),
                linear_color_stop(rgb(VOICE).alpha(0.), 0.9),
            ))
            .child(
                div()
                    .h(px(24.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        a11y::heading("voice-strip-name", title.clone(), 2)
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .font_family("SingZ Display 700")
                            .text_size(px(14.5))
                            .text_color(rgb(TEXT))
                            .child(title),
                    )
                    .child(self.voice_settings_gear(cx))
                    .when_some(
                        view.badge.clone().filter(|_| view.on),
                        |d, (value, tip, delayed)| {
                            let color: Hsla = rgb(if delayed { ACCENT } else { VOICE }).into();
                            d.child(
                                self.track_probe(
                                    "take-monitor-badge".into(),
                                    hint(
                                        a11y::text_region(
                                            "take-monitor-badge",
                                            format!("{value}. {tip}"),
                                        )
                                        .flex_none()
                                        .px(px(7.))
                                        .py(px(1.))
                                        .line_height(px(11.5))
                                        .rounded_full()
                                        .border_1()
                                        .border_color(color.alpha(if delayed { 1. } else { 0.45 }))
                                        .bg(color.alpha(if delayed { 0. } else { 0.10 }))
                                        .text_color(color)
                                        .font_family("SingZ Mono 400")
                                        .text_size(px(9.5))
                                        .child(value),
                                        tip,
                                    ),
                                ),
                            )
                        },
                    ),
            )
            .child(self.voice_input_picker(cx))
            .child(self.voice_buttons(&view, modal, cx))
            .child(self.voice_meter(cx));
        let clip_bounds = takes.clip_bounds.clone();
        let lane_bounds = takes.lane_bounds.clone();
        let track_scroll = takes.clip_scroll.clone();
        let timeline = div()
            .id("voice-timeline")
            .relative()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .cursor(if self.region.resize_hover {
                CursorStyle::ResizeLeftRight
            } else {
                CursorStyle::IBeam
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, _, cx| {
                    if let Some(bounds) = this.region.bounds.get() {
                        this.begin_region(f32::from(event.position.x), bounds, cx);
                    }
                }),
            )
            .on_pinch(cx.listener(|this, event: &PinchEvent, _, cx| {
                if let Some(bounds) = this.region.bounds.get() {
                    this.timeline_pinch(event, bounds, cx);
                }
            }))
            .on_scroll(cx.listener(|this, event: &ScrollEvent, window, cx| {
                let delta = event.delta.pixel_delta(window.line_height());
                if (event.modifiers.control
                    || event.modifiers.platform
                    || delta.x.abs() > delta.y.abs())
                    && let Some(bounds) = this.region.bounds.get()
                {
                    this.timeline_scroll(event, bounds, window, cx);
                }
            }))
            .child(self.voice_timeline_header(recording, timeline_width, cx))
            .child(
                div()
                    .id("take-clips")
                    .role(gpui_kit::accesskit::Role::Group)
                    .aria_label(i18n::t("player.voice.takesLane"))
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .overflow_hidden()
                    .child(
                        canvas(move |b, _, _| clip_bounds.set(b), |_, _, _, _| {})
                            .absolute()
                            .inset_0(),
                    )
                    .child(self.voice_clip_rows(modal, cx))
                    .child(singz_uikit::production_scrollbar(&track_scroll)),
            );
        div()
            .id("voice-strip")
            .role(gpui_kit::accesskit::Role::Group)
            .aria_label(i18n::t("player.voice.stripLabel"))
            .relative()
            .flex()
            .flex_1()
            .min_h(px(104.))
            .border_t_1()
            .border_b_1()
            .border_color(rgba(LINE))
            .child(
                canvas(
                    move |b, _, _| {
                        targets.borrow_mut().clear();
                        lane_bounds.set(b);
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
            .child(controls)
            .child(timeline)
    }

    fn voice_buttons(
        &self,
        view: &crate::voice_monitor_ui::View,
        modal: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let takes = &self.voice_takes;
        let recording = takes.recording_at.is_some();
        let armed = takes.armed.is_some();
        let active = recording || armed;
        let arm_disabled = takes.capture_busy()
            || takes.editing()
            || (!arm_has_route(self.record_block()) && !armed);
        let label = i18n::t(if armed {
            "player.voice.disarm"
        } else {
            "player.voice.arm"
        });
        let tip = if armed || recording {
            None
        } else {
            self.record_block().and_then(model::block_text)
        };
        let arm = self.track_probe(
            "take-arm".into(),
            self.voice_lane_focus(
                "take-arm",
                hint(
                    a11y::button(
                        icon_button(("take-arm", usize::from(active)), rgb(DANGER).alpha(0.55))
                            .accessibility_id("take-arm")
                            .border_color(rgb(DANGER).alpha(0.4))
                            .when(active, |d| {
                                d.bg(rgb(DANGER))
                                    .border_color(rgb(DANGER))
                                    .shadow(glint(rgba(0xff5a3c8c), 10.))
                                    .opacity(pulse(
                                        takes.live.as_ref().and_then(|live| live.started),
                                        1.,
                                        !modal && !cx.reduce_motion(),
                                    ))
                            })
                            .when(arm_disabled && !active, |d| d.opacity(0.45))
                            .when(!arm_disabled && !active, |d| d.hover(button_hover))
                            .child(
                                div()
                                    .size(px(7.35))
                                    .rounded_full()
                                    .bg(rgb(DANGER).alpha(0.55))
                                    .when(active, |d| d.bg(rgb(0x2b0f08))),
                            ),
                        label.clone(),
                    )
                    .when(arm_disabled, |d| {
                        d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                    })
                    .aria_toggled(toggled(active)),
                    tip.map(i18n::t).unwrap_or(label),
                ),
                !arm_disabled,
            )
            .on_click(cx.listener(move |this, _, _, cx| {
                if arm_disabled {
                    return;
                }
                if this.voice_takes.armed.is_some() {
                    this.arm_take(false, cx);
                } else if !this.refresh_before_voice_capture(CaptureIntent::Arm) {
                    this.arm_take(true, cx);
                }
                cx.notify();
            })),
        );
        let usable = view.enabled && !view.pending;
        let speaker_tip = view
            .reason_text
            .as_ref()
            .filter(|_| !view.on)
            .cloned()
            .unwrap_or_else(|| {
                if let Some(hint) = view.hint.as_ref().filter(|_| view.on) {
                    format!("{} · {hint}", view.label)
                } else {
                    view.label.clone()
                }
            });
        let speaker_color: Hsla = rgb(if view.on { BG } else { DIM }).into();
        let speaker = self.track_probe(
            "take-monitor".into(),
            self.voice_lane_focus(
                "take-monitor",
                hint(
                    a11y::button(
                        icon_button(("take-monitor", usize::from(view.on)), speaker_color)
                            .accessibility_id("take-monitor")
                            .when(view.on, |d| d.bg(rgb(VOICE)))
                            .when(!usable, |d| d.opacity(0.35))
                            .when(usable && !view.on, |d| d.hover(button_hover))
                            .child(icon("voice-speaker", speaker_color)),
                        view.label.clone(),
                    )
                    .when(!usable, |d| {
                        d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                    })
                    .aria_toggled(toggled(view.on)),
                    speaker_tip,
                ),
                usable,
            )
            .on_click(
                cx.listener(|this, _, _, cx| this.settings.update(cx, |s, cx| s.voice_toggle(cx))),
            ),
        );
        let playable = matches!(takes.lane, LaneState::Ready(_));
        let mut buttons = div()
            .h(px(24.))
            .flex()
            .items_center()
            .gap(px(5.))
            .child(arm)
            .child(speaker);
        for (id, short, label, active, color, ink, solo) in [
            (
                "take-mute",
                "player.voice.muteShort",
                if takes.want_mix.muted {
                    "player.voice.unmute"
                } else {
                    "player.voice.mute"
                },
                takes.want_mix.muted,
                VOICE,
                0x171310,
                false,
            ),
            (
                "take-solo",
                "player.voice.soloShort",
                "player.voice.solo",
                takes.want_mix.solo,
                ACCENT,
                0x241705,
                true,
            ),
        ] {
            let disabled = !playable
                || takes.capture_busy()
                || takes.job.is_some()
                || takes.recovery.is_some();
            let label = i18n::t(if playable {
                label
            } else {
                "player.voice.noPlayableTake"
            });
            buttons = buttons.child(
                self.track_probe(
                    id.into(),
                    self.voice_lane_focus(
                        id,
                        hint(
                            a11y::button(
                                icon_button(
                                    (id, usize::from(active)),
                                    rgb(if active { ink } else { DIM }),
                                )
                                .accessibility_id(id)
                                .border_color(rgba(if active { 0 } else { STRONG }))
                                .when(active, |d| d.bg(rgb(color)))
                                .when(disabled, |d| d.opacity(0.35))
                                .when(!disabled && !active, |d| {
                                    d.hover(|s| s.text_color(rgb(TEXT)).border_color(rgb(DIM)))
                                })
                                .font_family("SingZ Display 700")
                                .text_size(px(11.))
                                .child(i18n::t(short)),
                                label.clone(),
                            )
                            .aria_toggled(toggled(active))
                            .when(disabled, |d| {
                                d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                            }),
                            label,
                        ),
                        !disabled,
                    )
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle_take_mix(solo, cx))),
                ),
            );
        }
        buttons.child(self.voice_strip_level(view, cx))
    }

    fn voice_timeline_header(
        &self,
        recording: bool,
        timeline_width: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let takes = &self.voice_takes;
        let blocked = takes.capture_busy() || takes.editing();
        let mut header = div()
            .h(px(30.))
            .flex_none()
            .flex()
            .items_center()
            .gap(px(10.))
            .pt(px(4.))
            .pl(px(12.))
            .child(
                div().min_w_0().flex_1().children(
                    self.voice_status(cx)
                        .map(|line| self.voice_status_row(line, cx)),
                ),
            );
        if recording {
            return header;
        }
        if let Some(take) = takes.audible() {
            let value = pitch_label(take, self.transpose);
            let shift = shift(take, self.transpose);
            let color: Hsla = rgb(if shift.is_some_and(|s| s != 0.) {
                ACCENT
            } else {
                DIM
            })
            .into();
            let tip = i18n::t(if shift.is_some() {
                "player.voice.pitchFollowHelp"
            } else {
                "player.voice.pitchFollowOffHelp"
            });
            header = header.child(
                self.voice_interactive_bounds(
                    self.track_probe(
                        "take-pitch".into(),
                        self.voice_lane_focus(
                            "take-pitch",
                            hint(
                                a11y::button(
                                    div()
                                        .id(("take-pitch", usize::from(shift.is_some())))
                                        .accessibility_id("take-pitch")
                                        .flex_none()
                                        .h(px(18.))
                                        .px(px(8.))
                                        .flex()
                                        .items_center()
                                        .rounded(px(9.))
                                        .border_1()
                                        .border_color(rgba(STRONG))
                                        .bg(if shift.is_some_and(|s| s != 0.) {
                                            rgba(0xffa02821)
                                        } else {
                                            rgba(0)
                                        })
                                        .text_color(color)
                                        .font_family("SingZ Display 600")
                                        .text_size(px(10.5))
                                        .cursor(CursorStyle::PointingHand)
                                        .hover(|s| s.border_color(rgb(ACCENT)))
                                        .child(value.clone()),
                                    value,
                                )
                                .when(blocked, |d| {
                                    d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                                }),
                                tip,
                            ),
                            !blocked,
                        )
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(|this, _, _, cx| this.toggle_take_pitch(cx))),
                    ),
                    false,
                ),
            );
        }
        let lane_error = match takes.lane {
            LaneState::Omitted(LaneOmission::LaneLimit | LaneOmission::NodeLimit) => {
                Some("player.voice.laneTooManyTracks")
            }
            LaneState::Omitted(_) => Some("player.voice.laneUnavailable"),
            LaneState::Error => Some("player.voice.laneFailed"),
            _ => None,
        };
        if let Some(key) = lane_error.filter(|_| timeline_width - 12. > 560.) {
            let key = takes
                .error
                .filter(|_| takes.lane == LaneState::Error && !takes.strip.record_failed)
                .unwrap_or(key);
            let label = i18n::t(key);
            header = header.child(hint(
                div()
                    .id("take-lane-warning")
                    .max_w(px(160.))
                    .min_w_0()
                    .truncate()
                    .text_size(px(10.5))
                    .text_color(rgb(DANGER))
                    .child(label.clone()),
                label,
            ));
        }
        if takes.lane == LaneState::Error && takes.selected.is_some() {
            let label = i18n::t("player.voice.retry");
            header = header.child(
                self.take_button("take-retry", label.clone(), label, blocked)
                    .on_click(cx.listener(|this, _, _, cx| {
                        if !this.voice_takes.editing() && !this.voice_takes.capture_busy() {
                            this.voice_takes.error = None;
                            this.prepare_take(cx);
                            cx.notify();
                        }
                    })),
            );
        }
        for id in &takes.library.interrupted {
            let id = id.clone();
            header = header.child(
                self.take_button(
                    "take-recover",
                    i18n::t("player.voice.retry"),
                    i18n::t("player.voice.laneFailed"),
                    blocked,
                )
                .on_click(
                    cx.listener(move |this, _, _, cx| this.recover_voice_take(id.clone(), cx)),
                ),
            );
        }
        if let Some(take) = takes.audible().filter(|_| takes.focused) {
            let actions = div()
                .id("take-actions")
                .relative()
                .role(gpui_kit::accesskit::Role::Group)
                .aria_label(i18n::t("player.voice.takeActions"))
                .flex_none()
                .flex()
                .items_center()
                .gap(px(2.))
                .when(take.user_offset_sec != 0., |d| {
                    d.child(
                        self.take_action(
                            "take-reset",
                            "voice-reset",
                            "player.voice.resetPosition",
                            false,
                            blocked,
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            let editing = this.voice_takes.editing();
                            this.edit_take(Edit::Move(0.), cx);
                            if !editing && this.voice_takes.editing() {
                                this.focus_player = true;
                            }
                        })),
                    )
                })
                .child(
                    self.take_action(
                        "take-delete",
                        "voice-trash",
                        "player.voice.deleteTake",
                        true,
                        blocked,
                    )
                    .on_click(cx.listener(|this, _, _, cx| this.edit_take(Edit::Delete, cx))),
                );
            header = header.child(self.voice_interactive_bounds(actions, false));
        }
        header
    }

    fn take_action(
        &self,
        id: &'static str,
        svg: &'static str,
        key: &'static str,
        danger: bool,
        blocked: bool,
    ) -> Stateful<Div> {
        let label = i18n::t(key);
        self.track_probe(
            id.into(),
            self.voice_lane_focus(
                id,
                hint(
                    a11y::button(
                        icon_button(id, rgb(DIM))
                            .child(icon(svg, rgb(DIM).into()))
                            .when(!blocked, |d| {
                                d.hover(move |s| {
                                    if danger {
                                        s.bg(rgb(DANGER).alpha(0.12)).text_color(rgb(DANGER))
                                    } else {
                                        button_hover(s)
                                    }
                                })
                            })
                            .when(blocked, |d| d.opacity(0.35)),
                        label.clone(),
                    )
                    .when(blocked, |d| {
                        d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                    }),
                    label,
                ),
                !blocked,
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()),
        )
    }

    pub(in crate::voice_takes_ui) fn take_button(
        &self,
        id: &'static str,
        value: String,
        tip: String,
        disabled: bool,
    ) -> Stateful<Div> {
        let button = self.track_probe(
            id.into(),
            self.voice_lane_focus(
                id,
                hint(
                    a11y::button(
                        div()
                            .id(id)
                            .h(px(20.))
                            .px(px(8.))
                            .flex_none()
                            .flex()
                            .items_center()
                            .rounded(px(8.))
                            .border_1()
                            .border_color(rgba(STRONG))
                            .bg(rgba(0xfff0d60a))
                            .font_family("SingZ Display 600")
                            .text_size(px(10.5))
                            .text_color(rgb(TEXT))
                            .when(!disabled, |d| {
                                d.cursor(CursorStyle::PointingHand)
                                    .hover(|s| s.bg(rgba(0xfff0d617)))
                            })
                            .when(disabled, |d| d.opacity(0.35))
                            .child(value.clone()),
                        value,
                    )
                    .when(disabled, |d| {
                        d.a11y_synthetic_children(|b| b.parent_node().set_disabled())
                    }),
                    tip,
                ),
                !disabled,
            )
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation()),
        );
        self.voice_interactive_bounds(button, false)
    }

    fn voice_clip_rows(&self, modal: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let takes = &self.voice_takes;
        let rows = takes.library.takes.len() + usize::from(takes.live.is_some());
        // A 72 px track fits two takes. GPUI reserves layout width only when
        // the browser would show a local scrollbar, never once per outer row.
        let scroll = rows as f32 * 30. > f32::from(takes.clip_bounds.get().size.height).max(72.);
        let mut track = div()
            .id("take-rows")
            .absolute()
            .inset_0()
            .flex()
            .flex_col()
            .track_scroll(&takes.clip_scroll)
            .overflow_y_scroll()
            .when(scroll, |d| d.scrollbar_width(px(10.)));
        if let (Some(start), Some(live)) = (takes.recording_at, &takes.live) {
            let clip = self
                .clip_geometry(start, live.visible_elapsed() * live.tempo)
                .map(|geo| {
                    geo.place(
                        self.track_probe(
                            "take-recording".into(),
                            hint(
                                clip_surface(geo, DANGER, false, false)
                                    .id("take-recording")
                                    .border_color(rgb(DANGER))
                                    .bg(rgba(0xff7a5c1a))
                                    .child(take_waveform(live.peaks.clone(), DANGER, true)),
                                i18n::t("player.voice.clipRecording"),
                            ),
                        ),
                    )
                });
            track = track.child(clip_row(false).children(clip));
        }
        for (index, take) in takes.library.takes.iter().enumerate() {
            track = track.child(self.take_clip_row(index, take, modal, cx));
        }
        track
    }

    fn clip_geometry(&self, start: f64, duration: f64) -> Option<ClipGeometry> {
        ClipGeometry::new(
            start,
            duration,
            self.view_start * self.duration,
            (self.view_end - self.view_start) * self.duration,
        )
    }

    fn clip_help(&self, take: &Summary, number: usize, audible: bool) -> String {
        let key = match take.status.as_str() {
            "partial-device-lost" | "partial-error" => "player.voice.takeInfoPartial",
            "recovered" => "player.voice.takeInfoRecovered",
            _ => "player.voice.takeInfo",
        };
        let mut tips = vec![i18n::tv(
            key,
            &[
                ("n", number.to_string()),
                ("time", tenths(take.duration_sec)),
            ],
        )];
        tips.extend(
            model::take_tags(
                take.tempo,
                take.transpose_semitones,
                audible && shifted(take, self.transpose),
                take.settings_changed,
            )
            .iter()
            .map(strip_text),
        );
        tips.push(i18n::t("player.voice.clipHint"));
        tips.join(" · ")
    }

    #[cfg(feature = "ui-tests")]
    pub(crate) fn voice_clip_help(&self) -> Option<String> {
        let take = self.voice_takes.audible()?;
        let visual = self.voice_takes.library.visuals.get(&take.take_id)?;
        Some(self.clip_help(take, visual.number, true))
    }

    fn take_clip_row(
        &self,
        index: usize,
        take: &Summary,
        modal: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let takes = &self.voice_takes;
        let below_another = index != 0 || takes.live.is_some();
        let Some(visual) = takes.library.visuals.get(&take.take_id) else {
            return clip_row(below_another);
        };
        let audible = takes.selected.as_ref() == Some(&take.take_id);
        let selected = audible && takes.focused;
        let finished_active = audible && takes.recording_at.is_none();
        let conformed = takes
            .conformed_wave
            .as_ref()
            .filter(|_| finished_active && matches!(takes.lane, LaneState::Ready(_)));
        let start = (take.start_position_sec + take.user_offset_sec).max(0.);
        let (shown_at, length, peaks) = conformed.map_or(
            (start, take.duration_sec * take.tempo, &visual.peaks),
            |(start, duration, peaks)| (*start, *duration, peaks),
        );
        let preview = self.take_drag_preview(take);
        let Some(geo) = self.clip_geometry(preview.unwrap_or(shown_at), length) else {
            return clip_row(below_another);
        };
        let color = TAKE_COLORS[(visual.number - 1) % TAKE_COLORS.len()];
        let partial = matches!(
            take.status.as_str(),
            "partial-device-lost" | "partial-error"
        );
        let tip = self.clip_help(take, visual.number, audible);
        let label = i18n::tv(
            "player.voice.clipLabel",
            &[
                ("n", visual.number.to_string()),
                ("time", tenths(preview.unwrap_or(shown_at))),
            ],
        );
        let id = take.take_id.clone();
        let blocked = takes.capture_busy() || takes.editing();
        let tag = preview
            .map(|at| {
                (
                    i18n::tv("player.voice.positionAt", &[("time", tenths(at))]),
                    ACCENT,
                )
            })
            .or_else(|| {
                visual
                    .silent
                    .then(|| (i18n::t("player.voice.takeSilent"), DANGER))
            });
        let focus = takes.clip_focus[&id].clone();
        let tip_focus = focus.clone();
        let button = clip_surface(geo, color, selected, partial || preview.is_some())
            .id(("take-clip", index))
            .role(gpui_kit::accesskit::Role::ListBoxOption)
            .aria_label(label)
            .aria_selected(selected)
            .track_focus(&focus)
            .tab_index(0)
            .focus_visible(|s| {
                s.shadow(vec![
                    BoxShadow::new(px(0.), px(0.), rgb(ACCENT).into())
                        .spread_radius(px(2.))
                        .inset(),
                ])
            })
            .opacity(if finished_active { 1. } else { 0.68 })
            .cursor(if blocked {
                CursorStyle::Arrow
            } else if preview.is_some() {
                CursorStyle::ClosedHand
            } else {
                CursorStyle::OpenHand
            })
            .child(take_waveform(peaks.clone(), color, false))
            .when(finished_active && takes.lane == LaneState::Preparing, |d| {
                d.child(preparing(
                    takes.preparing_since,
                    modal || cx.reduce_motion(),
                    // A short take wraps the message instead of drawing it
                    // over the neighbouring track, as Electron does.
                    self.track_probe(
                        format!("take-preparing-{index}"),
                        div()
                            .id(("take-preparing", index))
                            .min_w_0()
                            .child(i18n::t("player.voice.preparingTake")),
                    ),
                ))
            })
            .when_some(tag, |d, (text, color)| {
                d.child(
                    div()
                        .absolute()
                        .top(px(3.))
                        .left(px(4.))
                        .max_w_full()
                        .pr(px(4.))
                        .child(
                            div()
                                .truncate()
                                .px(px(7.))
                                .py(px(1.))
                                .line_height(px(11.5))
                                .rounded_full()
                                .border_1()
                                .border_color(rgb(color).alpha(0.65))
                                .bg(rgba(0x0f0d0ad1))
                                .font_family("SingZ Mono 400")
                                .text_size(px(9.5))
                                .text_color(rgb(color))
                                .child(text),
                        ),
                )
            })
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(move |this, event: &MouseDownEvent, w, cx| {
                    cx.stop_propagation();
                    if blocked || this.voice_takes.capture_busy() || this.voice_takes.editing() {
                        return;
                    }
                    focus.focus(w, cx);
                    this.select_take(id.clone(), cx);
                    this.voice_takes.drag_now = event.position.x;
                    this.voice_takes.drag = Some((id.clone(), event.position.x, start));
                }),
            );
        let button = if preview.is_none() {
            hint_for_focus(
                button,
                tip,
                (!takes.clip_hint_suspended).then_some(tip_focus),
            )
        } else {
            button
        };
        let button = self.voice_interactive_bounds(
            geo.place(self.track_probe(format!("take-clip-{index}"), button)),
            true,
        );
        let ghost = preview
            .and_then(|_| self.clip_geometry(shown_at, length))
            .map(|geo| {
                geo.place(div())
                    .rounded(px(8.))
                    .border_1()
                    .border_dashed()
                    .border_color(rgb(color))
                    .opacity(0.35)
            });
        clip_row(below_another).children(ghost).child(button)
    }
}

fn arm_has_route(block: Option<RecordBlock>) -> bool {
    block.is_none() || block == Some(RecordBlock::NoSong)
}

fn toggled(active: bool) -> Toggled {
    if active {
        Toggled::True
    } else {
        Toggled::False
    }
}

fn clip_row(divider: bool) -> Div {
    div()
        .relative()
        .flex_1()
        .min_h(px(30.))
        .overflow_hidden()
        .when(divider, |d| d.border_t_1().border_color(rgba(LINE)))
        .child(
            div()
                .absolute()
                .left_0()
                .right_0()
                .top(relative(0.5))
                .border_b_1()
                .border_dashed()
                .border_color(rgba(LINE)),
        )
}

fn clip_surface(geo: ClipGeometry, color: u32, selected: bool, dashed: bool) -> Div {
    let hue: Hsla = rgb(color).into();
    let mut base = rgb(0x1b1814);
    let tint = rgb(color);
    let mix = if selected { 0.20 } else { 0.12 };
    base.r += (tint.r - base.r) * mix;
    base.g += (tint.g - base.g) * mix;
    base.b += (tint.b - base.b) * mix;
    geo.place(div())
        .rounded(px(8.))
        .border_1()
        .border_color(hue.alpha(if selected { 1. } else { 0.7 }))
        .bg(base)
        .when(dashed, |d| d.border_dashed())
        .when(selected, |d| {
            d.shadow(vec![
                BoxShadow::new(px(0.), px(0.), hue.alpha(0.35))
                    .blur_radius(px(14.))
                    .inset(),
                BoxShadow::new(px(0.), px(0.), hue.alpha(if dashed { 0. } else { 1. }))
                    .spread_radius(px(1.))
                    .inset(),
            ])
        })
}

fn preparing(since: Option<Instant>, static_icon: bool, label: impl IntoElement) -> Div {
    let angle = since.filter(|_| !static_icon).map_or(0., |since| {
        (since.elapsed().as_secs_f32() / 0.9).fract() * std::f32::consts::TAU
    });
    let spinner = div()
        .relative()
        .flex_none()
        .size(px(10.))
        .rounded_full()
        .border_2()
        .border_color(rgb(DIM))
        .child(
            svg()
                .path("voice-spinner")
                .size(px(10.))
                .absolute()
                .top(px(-2.))
                .left(px(-2.))
                .text_color(rgb(ACCENT))
                .with_transformation(Transformation::rotate(radians(angle))),
        );
    div()
        .absolute()
        .inset_0()
        .bg(rgba(0x1713108c))
        .flex()
        .items_center()
        .justify_center()
        .gap(px(6.))
        .text_size(px(10.5))
        .text_color(rgb(TEXT))
        .overflow_hidden()
        .child(spinner)
        .child(label)
}

// Same max-bin and perceptual scaling as the source ClipWave. The device-column
// fill interpolates the polygon without creating a path or texture on each frame.
pub(super) fn scale_voice_peak(amplitude: f32) -> f32 {
    (amplitude.abs().powf(0.6).min(1.) * 1000.).round() / 1000.
}

fn waveform_height(peaks: &[f32], bin: usize, bins: usize) -> f32 {
    if bins == 0 {
        return 0.;
    }
    let from = bin * peaks.len() / bins;
    let to = (bin + 1) * peaks.len() / bins;
    peaks[from..to].iter().copied().fold(0_f32, f32::max)
}

fn take_waveform(peaks: Arc<Vec<f32>>, color: u32, live: bool) -> impl IntoElement {
    canvas(
        |b, _, _| b,
        move |_, bounds, window, _| {
            alloc_probe::scope(|| {
                let clip = window.content_mask().bounds.intersect(&bounds);
                let width = f32::from(bounds.size.width);
                let bins = peaks.len().min(2000);
                let ink = rgb(color).alpha(if live { 0.75 } else { 0.78 });
                let center = bounds.center().y;
                let half = f32::from(bounds.size.height) * 0.5;
                let step = 1. / window.scale_factor();
                let mut x = clip.left();
                let mut cached = (usize::MAX, 0., 0.);
                while bins > 0 && width > 0. && x < clip.right() {
                    let i = (f32::from(x - bounds.left()) * bins as f32 / width)
                        .clamp(0., (bins - 1) as f32);
                    let bin = i as usize;
                    if cached.0 != bin {
                        cached = (
                            bin,
                            waveform_height(&peaks, bin, bins),
                            waveform_height(&peaks, (bin + 1).min(bins - 1), bins),
                        );
                    }
                    let h = half * (cached.1 + (cached.2 - cached.1) * i.fract());
                    if h > 0. {
                        window.paint_quad(fill(
                            Bounds::new(point(x, center - px(h)), size(px(step), px(h * 2.))),
                            ink,
                        ));
                    }
                    x += px(step);
                }
                window.paint_quad(fill(
                    Bounds::new(
                        point(clip.left(), center - px(0.75)),
                        size(clip.size.width, px(1.5)),
                    ),
                    rgb(color).alpha(if live { 0.85 } else { 0.8 }),
                ));
            })
        },
    )
    .absolute()
    .left(px(1.))
    .right(px(1.))
    .top(px(3.))
    .bottom(px(3.))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[::core::prelude::v1::test]
    fn short_and_cropped_clips_keep_their_time_scale() {
        let short = ClipGeometry::new(12., 1., 0., 40.8).unwrap();
        assert!((short.width * 1020. - 25.).abs() < 0.001);
        let clipped = ClipGeometry::new(7., 10., 12., 20.).unwrap();
        assert_eq!((clipped.left, clipped.width), (-0.25, 0.5));
        assert!(ClipGeometry::new(0., 1., 12., 20.).is_none());
        assert_eq!(ClipGeometry::new(12., 0., 0., 40.8).unwrap().width, 0.003);
    }

    #[::core::prelude::v1::test]
    fn drag_clamp_integrates_recorded_tempo_segments() {
        let take = serde_json::json!({"settings": [
            {"atSec": 0., "tempo": 1.},
            {"atSec": 2., "tempo": 1.5},
            {"atSec": 4., "tempo": 0.75},
            {"atSec": 8., "tempo": 1.}
        ]});
        assert_eq!(take_song_span(&take, 6.), Some(6.5));
    }
}
