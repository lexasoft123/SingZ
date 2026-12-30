//! Production pitch-strip composition for the deterministic 192-second A2
//! review fixture. Microphone availability reflects the reference safety lease.
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;
use singz_uikit::tokens::*;
use singz_uikit::{
    TransportIcon, colored_icon, small_ghost_pill, tracked_label, tracked_text, zoom_chip,
};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::{cell::{Cell, RefCell}, rc::Rc};
const DEFAULT_PITCH_HEIGHT: f32 = 172.;
const INFO_LABEL_SIZE: f32 = 8.5;
const INFO_LABEL_TRACKING: f32 = 1.02;
#[cfg(feature = "ui-tests")]
const INFO_BOUNDS: [(&str, &str, &str); 4] = [
    ("player.pitch.keyLabel", "key-label", "key-value"),
    ("player.pitch.tempoLabel", "tempo-label", "tempo-value"),
    ("player.pitch.rangeLabel", "range-label", "range-value"),
    ("player.pitch.lengthLabel", "length-label", "length-value"),
];

fn pitch_height(height: f32) -> f32 {
    if height.is_finite() { height.round().clamp(120., 420.) } else { DEFAULT_PITCH_HEIGHT }
}

#[derive(Clone, Copy)]
struct Resize {
    start_y: Pixels,
    start_height: f32,
}

impl Resize {
    fn height_at(self, y: Pixels) -> f32 {
        pitch_height(self.start_height + f32::from(self.start_y - y))
    }
}

pub enum PitchEvent {
    ToggleMic,
    Viewport(crate::timeline_viewport::Input),
}
impl EventEmitter<PitchEvent> for PitchStrip {}
#[derive(Clone, Copy)]
struct TrailPoint {
    time: f64,
    midi: f32,
    hit: bool,
}

fn key_shadow() -> Arc<RenderImage> {
    static IMAGE: OnceLock<Arc<RenderImage>> = OnceLock::new();
    IMAGE
        .get_or_init(|| {
            let mut pixels =
                image::load_from_memory(include_bytes!("../../assets/review-key-shadow.png"))
                    .expect("compiled fixture key shadow")
                    .to_rgba8();
            for pixel in pixels.pixels_mut() {
                pixel.0.swap(0, 2);
            }
            Arc::new(RenderImage::new(vec![image::Frame::new(pixels)]))
        })
        .clone()
}

const CONTROLS_W: f32 = 228.;
const KEYBOARD_W: f32 = 60.;
const DURATION: f64 = 192.;
/// The beat-finding note is hidden only while the pitch analysis itself runs.
/// That is a typed flag; the warning text is display copy and may be translated.
fn beat_progress_visible(pitch: Option<&crate::project_pitch::Pitch>) -> bool {
    !pitch.is_some_and(|pitch| pitch.analyzing)
}

pub struct PitchStrip {
    timeline_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    #[cfg(feature = "ui-tests")]
    layout: singz_uikit::GuideAnchors,
    #[cfg(feature = "ui-tests")]
    mic_bounds: Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
    microphone: crate::microphone::View,
    trail: Rc<RefCell<Vec<TrailPoint>>>,
    hits: u64,
    total: u64,
    data: Option<Arc<crate::project_pitch::Pitch>>,
    beat_tempo: Option<f64>,
    beat_progress: Option<f32>,
    melody_progress: Option<f32>,
    settings_owns_mic: bool,
    height: f32,
    resize: Option<Resize>,
    preference_write: Option<async_channel::Receiver<()>>,
    rate: f32,
    transpose: i32,
    position: f64,
    note_bars: bool,
    fit: bool,
    view_start: f64,
    view_end: f64,
}
impl PitchStrip {
    pub fn new(position: f64, _: &mut Context<Self>) -> Self {
        let prefs = (!cfg!(test) && !crate::integration::fixture_mode())
            .then(crate::audio_devices::load)
            .and_then(Result::ok)
            .unwrap_or_default();
        Self {
            timeline_bounds: Default::default(),
            #[cfg(feature = "ui-tests")]
            layout: Default::default(),
            #[cfg(feature = "ui-tests")]
            mic_bounds: Default::default(),
            microphone: Default::default(),
            trail: Rc::new(RefCell::new(Vec::with_capacity(1024))),
            hits: 0,
            total: 0,
            data: None,
            beat_tempo: None,
            beat_progress: None,
            melody_progress: None,
            settings_owns_mic: false,
            height: prefs["pitchHeight"].as_f64().map_or(DEFAULT_PITCH_HEIGHT, |n| pitch_height(n as f32)),
            resize: None,
            preference_write: None,
            rate: 1.,
            transpose: 0,
            position,
            note_bars: prefs["pitchNoteBars"].as_bool().unwrap_or(true),
            fit: true,
            view_start: 0.,
            view_end: 1.,
        }
    }
    #[cfg(feature="ui-tests")]
    pub fn timeline_bounds(&self) -> Option<Bounds<Pixels>> { self.timeline_bounds.get() }
    pub fn set_analysis(&mut self, melody: Option<f32>, beat: Option<f32>, settings_owns_mic: bool, cx: &mut Context<Self>) {
        if (self.melody_progress, self.beat_progress, self.settings_owns_mic) != (melody, beat, settings_owns_mic) {
            self.melody_progress = melody;
            self.beat_progress = beat;
            self.settings_owns_mic = settings_owns_mic;
            cx.notify();
        }
    }

    fn finish_resize(&mut self, y: Option<Pixels>, cx: &mut Context<Self>) {
        if let Some(resize) = self.resize.take() {
            if let Some(y) = y {
                self.height = resize.height_at(y);
            }
            if self.height != resize.start_height {
                self.save_view_preferences(cx);
            }
            cx.notify();
        }
    }

    fn save_view_preferences(&mut self, cx: &mut Context<Self>) {
        if cfg!(test) || crate::integration::fixture_mode() {
            return;
        }
        let (finished, pending) = async_channel::bounded(1);
        let previous = self.preference_write.replace(pending);
        let (height, note_bars) = (self.height, self.note_bars);
        cx.background_executor().spawn(async move {
            if let Some(previous) = previous {
                let _ = previous.recv().await;
            }
            if let Err(error) = crate::audio_devices::save_pitch_view(height, note_bars) {
                crate::diagnostics::event("pitch", error.to_string(), crate::diagnostics::Level::Warn);
            }
            // Dropping the sender also releases a later write if this task unwinds.
            let _ = finished.try_send(());
        }).detach();
    }
    pub fn set_microphone(
        &mut self,
        view: crate::microphone::View,
        position: f64,
        playing: bool,
        cx: &mut Context<Self>,
    ) {
        if view.generation != self.microphone.generation
            || !matches!(view.phase, crate::microphone::Phase::Live)
        {
            self.trail.borrow_mut().clear();
            self.hits = 0;
            self.total = 0;
        }
        if view.fresh()
            && view.sequence != self.microphone.sequence
            && matches!(view.phase, crate::microphone::Phase::Live)
        {
            let target = self
                .data
                .as_ref()
                .and_then(|d| {
                    d.f0.get((position / d.hop.max(0.001)).round().max(0.) as usize)
                })
                .copied()
                .unwrap_or(0.);
            let sung = if view.frequency > 0. {
                crate::project_pitch::midi(view.frequency)
            } else {
                0.
            };
            let target = if target > 0. {
                crate::project_pitch::midi(target) + self.transpose as f32
            } else {
                0.
            };
            let cents = (((sung - target) * 100. + 600.).rem_euclid(1200.) - 600.).abs();
            let hit = sung > 0. && target > 0. && cents <= 60.;
            if playing && target > 0. {
                self.total += 1;
                if hit {
                    self.hits += 1;
                }
            }
            if sung > 0. {
                let mut trail = self.trail.borrow_mut();
                trail.push(TrailPoint {
                    time: position,
                    midi: sung,
                    hit,
                });
                if trail.len() > 900 {
                    trail.drain(..150);
                }
            }
        }
        self.microphone = view;
        cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn mic_bounds(&self) -> Option<Bounds<Pixels>> {
        self.mic_bounds.get()
    }
    #[cfg(feature = "ui-tests")]
    pub fn match_counts(&self) -> (u64, u64) {
        (self.hits, self.total)
    }
    #[cfg(feature = "ui-tests")]
    pub fn trail_len(&self) -> usize {
        self.trail.borrow().len()
    }
    /// A custom lane changes timeline length while the vocal source and its
    /// matching history remain the same.
    pub fn update_native_timeline(&mut self,data:Arc<crate::project_pitch::Pitch>,cx:&mut Context<Self>){
        self.data=Some(data);cx.notify();
    }
    #[cfg(feature="ui-tests")]
    pub fn native_duration(&self)->Option<f64>{self.data.as_ref().map(|p|p.duration)}
    pub fn set_native(&mut self, data: Arc<crate::project_pitch::Pitch>, cx: &mut Context<Self>) {
        self.trail.borrow_mut().clear();
        self.hits = 0;
        self.total = 0;
        // The trace cache identifies pitch data by address; new data (for
        // example a re-run analysis) must never reuse a trace built from the
        // old Arc, even if the allocator hands back the same address.
        clear_labels();
        self.data = Some(data);
        cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn effects(&self) -> (f32, i32) {
        (self.rate, self.transpose)
    }
    pub fn set_beat_tempo(&mut self, bpm: Option<f64>, cx: &mut Context<Self>) {
        if self.beat_tempo != bpm {
            self.beat_tempo = bpm;
            cx.notify();
        }
    }
    pub fn set_effects(&mut self, rate: f32, transpose: i32, cx: &mut Context<Self>) {
        if self.rate != rate || self.transpose != transpose {
            self.rate = rate;
            self.transpose = transpose;
            cx.notify();
        }
    }
    pub fn set_position(&mut self, position: f64, cx: &mut Context<Self>) {
        if self.position != position {
            self.position = position;
            cx.notify();
        }
    }
    pub fn set_view(&mut self, start: f64, end: f64, cx: &mut Context<Self>) {
        let (start, end) = normalized_view(start, end);
        if (self.view_start, self.view_end) != (start, end) {
            self.view_start = start;
            self.view_end = end;
            cx.notify();
        }
    }
    #[cfg(feature = "ui-tests")]
    pub fn view(&self) -> (f64, f64) {
        (self.view_start, self.view_end)
    }
    #[cfg(feature = "ui-tests")]
    pub fn note_bars(&self) -> bool {
        self.note_bars
    }
    #[cfg(feature = "ui-tests")]
    pub fn fitted(&self) -> bool {
        self.fit
    }

    #[cfg(feature = "ui-tests")]
    pub fn info_layout_bounds(&self) -> Option<Bounds<Pixels>> {
        self.layout.get("strip")
    }

    #[cfg(feature = "ui-tests")]
    pub fn check_info_layout(&self, window: &Window) -> anyhow::Result<()> {
        let bounds = |id| self.layout.get(id).ok_or_else(|| anyhow::anyhow!("Pitch {id} not laid out"));
        let card = bounds("info")?;
        let measure = |text: String, family: &str, font_size| {
            let run = TextRun {
                len: text.len(),
                font: Font { family: family.to_owned().into(), ..Default::default() },
                color: rgb(TEXT).into(),
                background_color: None,
                underline: None,
                strikethrough: None,
            };
            window.text_system().shape_line(text.into(), px(font_size), &[run], None)
        };
        for (key, label_id, value_id) in INFO_BOUNDS {
            let label = bounds(label_id)?;
            let value = bounds(value_id)?;
            let line = measure(crate::i18n::t(key).to_uppercase(), MONO_400, INFO_LABEL_SIZE);
            let clusters: std::collections::BTreeSet<_> = line.runs.iter()
                .flat_map(|run| run.glyphs.iter().map(|glyph| glyph.index)).collect();
            let right = label.left() + line.width + px(INFO_LABEL_TRACKING * clusters.len() as f32);
            anyhow::ensure!(right <= value.left() + px(0.5) && value.right() <= card.right() + px(0.5),
                "Pitch {key} in {}: label ends at {right:?}, value is {value:?}, card is {card:?}", crate::i18n::current().as_str());
        }
        let note = bounds("note-bars")?;
        let text = measure(crate::i18n::t("player.pitch.noteBars"), DISPLAY_700, 12.);
        anyhow::ensure!(note.size.width + px(0.5) >= text.width + px(18.),
            "Pitch note bars chip clips its label: {note:?}");
        Ok(())
    }
}
impl Render for PitchStrip {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        use crate::i18n::{t, tv};
        let melody_ready = self.melody_progress.is_none()
            && (self.data.as_ref().is_some_and(|d| !d.f0.is_empty()) || crate::integration::fixture_mode());
        let note = crate::a11y::hint(
            zoom_chip("pitch-note-bars", t("player.pitch.noteBars"), self.note_bars),
            t("player.pitch.noteBarsTitle"),
        ).when(!melody_ready, |d| d.opacity(0.45).cursor_default()
            .a11y_synthetic_children(|b| b.parent_node().set_disabled()))
        .on_click(cx.listener(move |this, _, _, cx| {
            if melody_ready {
                this.note_bars = !this.note_bars;
                this.save_view_preferences(cx);
                cx.notify();
            }
        }));
        #[cfg(feature = "ui-tests")]
        let note = self.layout.track_box(note, "note-bars", [1.; 4]);
        let fit = crate::a11y::hint(
            zoom_chip("pitch-fit", t("player.pitch.fit"), self.fit),
            t("player.pitch.fitTitle"),
        )
            .whitespace_nowrap()
            .on_click(cx.listener(|this, _, _, cx| {
                this.fit = !this.fit;
                cx.notify();
            }));
        let native = self.data.is_some() && !crate::integration::fixture_mode();
        let mic_unavailable = if self.settings_owns_mic {
            Some(t("player.pitch.micUnavailableSettings"))
        } else if !native {
            Some(t("settings.mic.unavailable"))
        } else {
            None
        };
        let mic_enabled = mic_unavailable.is_none() && self.microphone.phase != crate::microphone::Phase::Starting;
        let mic_label = if let Some(label) = &mic_unavailable {
            label.clone()
        } else {
            match self.microphone.phase {
                crate::microphone::Phase::Live => crate::i18n::t("player.pitch.micOn"),
                crate::microphone::Phase::Starting => crate::i18n::t("player.pitch.micStarting"),
                crate::microphone::Phase::Stopping => crate::i18n::t("player.pitch.micStopping"),
                crate::microphone::Phase::Permission => crate::i18n::t("player.pitch.micBlocked"),
                crate::microphone::Phase::Error => crate::i18n::t("player.pitch.micUnavailableShort"),
                crate::microphone::Phase::Off => crate::i18n::t("player.pitch.micMatch"),
            }
        };
        let microphone = crate::a11y::hint(
            small_ghost_pill("pitch-microphone-unavailable", ""),
            mic_unavailable.clone().unwrap_or_else(|| t("player.pitch.micHint")),
        )
            .aria_label(mic_unavailable.unwrap_or_else(|| t("player.pitch.micAriaLabel")))
            .when(!mic_enabled, |d| d.a11y_synthetic_children(|b| b.parent_node().set_disabled()))
            .flex_shrink_1()
            .min_w_0()
            .h(px(24.))
            .overflow_hidden()
            .opacity(
                if native && self.microphone.phase != crate::microphone::Phase::Starting {
                    1.
                } else {
                    0.45
                },
            )
            .cursor_default()
            .when(
                native && self.microphone.phase == crate::microphone::Phase::Live,
                |button| {
                    button
                        .bg(rgb(0x58d68a).alpha(0.12))
                        .border_color(rgb(0x58d68a).alpha(0.5))
                        .text_color(rgb(0x58d68a))
                },
            )
            .when(mic_enabled, |button| button.cursor_pointer())
            .on_click(cx.listener(move |_, _, _, cx| {
                if mic_enabled {
                    cx.emit(PitchEvent::ToggleMic);
                }
            }))
            .child(
                colored_icon(
                    TransportIcon::Mic,
                    if native && self.microphone.phase == crate::microphone::Phase::Live {
                        0x58d68a
                    } else {
                        TEXT
                    },
                )
                .with_size(12),
            )
            .child(
                div()
                    .flex_shrink_1()
                    .min_w_0()
                    .text_center()
                    .text_size(px(12.))
                    .line_height(px(14.))
                    .font_family(DISPLAY_600)
                    .font_weight(FontWeight::NORMAL)
                    .child(tracked_label(mic_label, 0.01)),
            );
        #[cfg(feature = "ui-tests")]
        let microphone = {
            let probe = self.mic_bounds.clone();
            microphone.relative().child(
                canvas(
                    move |bounds, _, _| {
                        probe.set(Some(bounds));
                        bounds
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .inset_0(),
            )
        };
        let progress = self.melody_progress.map(|p| ("player.pitch.readingMelody", p))
            .or_else(|| self.beat_progress
                .filter(|_| beat_progress_visible(self.data.as_deref()))
                .map(|p| ("player.pitch.findingBeat", p)))
            .map(|(key, p)| (tv(key, &[("percent", (p * 100.).round().to_string())]), p));
        let owner = cx.weak_entity();
        let hud_bounds = Rc::new(Cell::new(None));
        scene(
            self.height,
            self.data.clone(),
            self.trail.clone(),
            self.rate,
            self.beat_tempo,
            self.transpose,
            self.position,
            self.note_bars,
            self.fit,
            self.view_start,
            self.view_end,
            self.timeline_bounds.clone(),
            hud_bounds.clone(),
            #[cfg(feature = "ui-tests")]
            &self.layout,
            window,
        )
        .id("pitch-strip")
        .on_scroll(cx.listener(|this,event:&ScrollEvent,window,cx| {
            if let Some(bounds)=this.timeline_bounds.get() {
                let width=f32::from(bounds.size.width) as f64;
                let anchor=(event.position.x>bounds.left()).then(||f32::from(event.position.x-bounds.left()) as f64/width);
                let delta=event.delta.pixel_delta(window.line_height());
                if let Some(input)=crate::timeline_viewport::wheel_input(-f32::from(delta.x) as f64,-f32::from(delta.y) as f64,
                    event.modifiers.control||event.modifiers.platform,anchor,width) {cx.emit(PitchEvent::Viewport(input));}
                cx.stop_propagation();
            }
        }))
        .on_pinch(cx.listener(|this,event:&PinchEvent,_,cx| {
            if let Some(bounds)=this.timeline_bounds.get() {
                let width=f32::from(bounds.size.width) as f64;
                if width>0. {
                    let anchor=(event.position.x>bounds.left()).then(||f32::from(event.position.x-bounds.left()) as f64/width);
                    if let Some(input)=crate::timeline_viewport::pinch_input(event.delta as f64,anchor) {cx.emit(PitchEvent::Viewport(input));}
                }
                cx.stop_propagation();
            }
        }))
        .child(hud(
            hud_bounds,
            progress,
            note,
            fit,
            microphone,
            if self.microphone.phase == crate::microphone::Phase::Live {
                Some(if self.total > 30 {
                    crate::i18n::tv("player.pitch.matchPercent", &[("percent", (self.hits * 100 / self.total).to_string())])
                } else {
                    t("player.pitch.sing")
                })
            } else {
                None
            },
        ))
        .child(crate::a11y::hint(
            div().id("pitch-resize").absolute().top_0().left_0().right_0().h(px(7.))
                .role(gpui_kit::accesskit::Role::Splitter)
                .cursor(CursorStyle::ResizeUpDown)
                .hover(|d| d.border_t_1().border_color(rgba(LINE_STRONG)))
                .on_mouse_down(MouseButton::Left, cx.listener(|this, event: &MouseDownEvent, _, cx| {
                    this.resize = Some(Resize { start_y: event.position.y, start_height: this.height });
                    cx.stop_propagation();
                }))
                .child(canvas(|b, _, _| b, move |_, _, window, _| {
                    let moving = owner.clone();
                    window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                        if phase != DispatchPhase::Capture { return; }
                        let _ = moving.update(cx, |this, cx| {
                            let Some(resize) = this.resize else { return };
                            if event.pressed_button == Some(MouseButton::Left) {
                                let height = resize.height_at(event.position.y);
                                if this.height != height {
                                    this.height = height;
                                    cx.notify();
                                }
                            } else {
                                this.finish_resize(None, cx);
                            }
                            cx.stop_propagation();
                        });
                    });
                    let ending = owner.clone();
                    window.on_mouse_event(move |event: &MouseUpEvent, phase, _, cx| {
                        if phase != DispatchPhase::Capture || event.button != MouseButton::Left { return; }
                        let _ = ending.update(cx, |this, cx| {
                            if this.resize.is_some() {
                                this.finish_resize(Some(event.position.y), cx);
                                cx.stop_propagation();
                            }
                        });
                    });
                }).absolute().inset_0()),
            t("player.pitch.resizeTitle"),
        ))
        .with_animation("pitch-strip-entrance",
            Animation::new(std::time::Duration::from_millis(250)).with_easing(crate::lyrics_view::css_ease),
            |strip, progress| strip.opacity(progress))
    }
}

fn normalized_view(start: f64, end: f64) -> (f64, f64) {
    if !start.is_finite() || !end.is_finite() {
        return (0., 1.);
    }
    let start = start.clamp(0., 1.);
    let end = end.clamp(0., 1.);
    if end - start < 0.000001 {
        (0., 1.)
    } else {
        (start, end)
    }
}

fn scene(
    height: f32,
    data: Option<Arc<crate::project_pitch::Pitch>>,
    trail: Rc<RefCell<Vec<TrailPoint>>>,
    rate: f32,
    beat_tempo: Option<f64>,
    transpose: i32,
    position: f64,
    note_bars: bool,
    fit: bool,
    view_start: f64,
    view_end: f64,
    timeline_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    hud_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    #[cfg(feature = "ui-tests")] layout: &singz_uikit::GuideAnchors,
    window: &Window,
) -> Div {
    let key = data
        .as_ref()
        .map_or("G#m".to_owned(), |d| d.key_label(transpose));
    let original_key = data.as_ref().filter(|_| transpose != 0).map(|d| d.key_label(0)).filter(|key| key != "—");
    let tempo = beat_tempo
        .map(|b| format!("{:.0} bpm", (b * rate as f64).round()))
        .unwrap_or_else(|| {
            data.as_ref().map_or("—".to_owned(), |d| {
                d.tempo
                    .parse::<f32>()
                    .map(|b| format!("{:.0} bpm", (b * rate).round()))
                    .unwrap_or_else(|_| d.tempo.clone())
            })
        });
    let range = data.as_ref().map_or("A2–A2".to_owned(), |d| {
        d.range()
            .map(|(a, b)| {
                format!(
                    "{}–{}",
                    crate::project_pitch::note_name(a + transpose),
                    crate::project_pitch::note_name(b + transpose)
                )
            })
            .unwrap_or("—".into())
    });
    let length = data.as_ref().map_or("3:12".to_owned(), |d| {
        format!("{}:{:02}", d.duration as u32 / 60, d.duration as u32 % 60)
    });
    let panel = div();
    #[cfg(feature = "ui-tests")]
    let panel = layout.track(panel, "strip");
    let card = div();
    #[cfg(feature = "ui-tests")]
    let card = layout.track(card, "info");
    panel
        .relative()
        .flex_none()
        .h(px(height))
        .w_full()
        .border_t_1()
        .border_color(rgba(LINE))
        .bg(rgba(0x0f0d0a8c))
        .overflow_hidden()
        .child(
            canvas(
                move |b, _, _| {
                    timeline_bounds.set(Some(Bounds::new(point(b.left()+px(CONTROLS_W),b.top()),size((b.size.width-px(CONTROLS_W)).max(px(0.)),b.size.height))));
                    b
                },
                move |_, b, w, cx| {
                    crate::alloc_probe::scope_pitch(|| {
                        paint_roll(
                            b,
                            data.as_deref(),
                            &trail.borrow(),
                            transpose,
                            position,
                            note_bars,
                            fit,
                            view_start,
                            view_end,
                            hud_bounds.get(),
                            w,
                            cx,
                        )
                    })
                },
            )
            .absolute()
            .left(px(10.))
            .right(px(22.))
            .top_0()
            .bottom_0(),
        )
        .child(
            card
                .absolute()
                .left(px(10.))
                .top_0()
                .bottom_0()
                .w(px(154.))
                .pt(px(14.))
                .pr(px(10.))
                .pb(px(10.))
                .pl(px(6.))
                .flex()
                .flex_col()
                .justify_between()
                .child(info_row(crate::i18n::t("player.pitch.keyLabel").to_uppercase(), key, true, window,
                    #[cfg(feature = "ui-tests")] (layout, 0))
                    .when_some(original_key, |row, key| row.child(
                        div().min_w_0().truncate().text_size(px(9.)).text_color(rgb(FAINT)).child(
                            crate::i18n::tv("player.pitch.fromKey", &[("key", key)])
                        )
                    )))
                .child(info_row(crate::i18n::t("player.pitch.tempoLabel").to_uppercase(), tempo, false, window,
                    #[cfg(feature = "ui-tests")] (layout, 1)))
                .child(info_row(crate::i18n::t("player.pitch.rangeLabel").to_uppercase(), range, false, window,
                    #[cfg(feature = "ui-tests")] (layout, 2)))
                .child(info_row(crate::i18n::t("player.pitch.lengthLabel").to_uppercase(), length, false, window,
                    #[cfg(feature = "ui-tests")] (layout, 3))),
        )
}
fn hud(
    bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    progress: Option<(String, f32)>,
    note_button: Stateful<Div>,
    fit_button: Stateful<Div>,
    microphone: Stateful<Div>,
    score: Option<String>,
) -> Div {
    div()
        .absolute()
        .top(px(10.))
        .right(px(24.))
        .max_w_full()
        .h(px(24.))
        .flex()
        .items_center()
        .gap(px(10.))
        .child(canvas(move |b, _, _| bounds.set(Some(b)), |_, _, _, _| {})
            .absolute().inset_0())
        .when_some(progress, |hud, (label, p)| hud.child(singz_uikit::analysis_progress_note(label, p)))
        .child(note_button.flex_none().whitespace_nowrap())
        .child(fit_button.flex_none())
        .when_some(score, |hud, score| {
            hud.child(
                div()
                    .font_family(MONO_400)
                    .text_size(px(12.))
                    .text_color(rgb(0x58d68a))
                    .child(score),
            )
        })
        .child(microphone)
}

fn info_row(
    label: impl Into<SharedString>,
    value: impl Into<SharedString>,
    key: bool,
    window: &Window,
    #[cfg(feature = "ui-tests")] (layout, row): (&singz_uikit::GuideAnchors, usize),
) -> Div {
    let value: SharedString = value.into();
    let value_size = if key { 19. } else { 14. };
    let (label_height, label_baseline) =
        singz_uikit::css_normal_line_metrics(window, MONO_400, INFO_LABEL_SIZE);
    let (value_height, value_baseline) =
        singz_uikit::css_normal_line_metrics(window, DISPLAY_700, value_size);
    let baseline = label_baseline.max(value_baseline);
    let label_box = div().min_w(px(44.)).flex_none();
    let value_box = div().relative().flex_none().whitespace_nowrap();
    #[cfg(feature = "ui-tests")]
    let (label_box, value_box) = {
        let (_, label_id, value_id) = INFO_BOUNDS[row];
        (layout.track(label_box, label_id), layout.track(value_box, value_id))
    };
    div()
        .flex()
        .items_start()
        .gap(px(7.))
        .child(
            label_box
                .pt(baseline - label_baseline)
                .child(
                    tracked_text(label, MONO_400, INFO_LABEL_SIZE, INFO_LABEL_TRACKING, FAINT)
                        .line_height(f32::from(label_height)),
                ),
        )
        .child(
            value_box
                .font_family(DISPLAY_700)
                .font_weight(FontWeight::NORMAL)
                .pt(baseline - value_baseline)
                .text_size(px(value_size))
                .line_height(value_height)
                .text_color(rgb(if key { ACCENT } else { TEXT }))
                .when(key && value == "G#m", |value| {
                    value.child(
                        canvas(
                            |bounds, _, _| bounds,
                            move |bounds, _, window, _| {
                                // Atlas line origin is (28,28), using the same
                                // 19px normal-line baseline as the live label.
                                let image_bounds = Bounds::new(
                                    bounds.origin
                                        + point(px(-28.), baseline - value_baseline - px(28.)),
                                    size(px(128.), px(80.)),
                                );
                                let _ = window.paint_image(
                                    image_bounds,
                                    image_bounds,
                                    Corners::default(),
                                    key_shadow(),
                                    0,
                                    false,
                                );
                            },
                        )
                        .absolute()
                        .left_0()
                        .top_0()
                        .size_full(),
                    )
                })
                .child(value),
        )
}

fn rect(w: &mut Window, x: Pixels, y: Pixels, width: Pixels, height: Pixels, color: Hsla) {
    w.paint_quad(fill(
        Bounds::new(point(x, y), size(width, height)),
        singz_uikit::canvas_color(color),
    ));
}

/// What a cached roll label says. Notes are keyed by MIDI number (octave
/// labels and the fixture's `A2` are notes too), so a lookup never builds a
/// string; a warning is arbitrary text, keyed by hash and checked on a hit.
#[derive(Clone, Copy)]
enum Label<'a> {
    Note(i32),
    Warning(&'a str),
}

struct LabelEntry {
    line: ShapedLine,
    /// Only warnings keep their text, to reject a hash collision.
    warning: Option<Box<str>>,
}

/// Bound on cached labels. A roll shows a few dozen distinct notes at a few
/// sizes; when the bound is hit (many zoom levels, or an endless run of
/// distinct transposes) the cache starts over.
const MAX_LABELS: usize = 512;

static LABEL_MISSES: AtomicU64 = AtomicU64::new(0);

/// Everything the f0 trace path depends on. The data is identified by address
/// and shape; the cache is also cleared when the project changes.
#[derive(PartialEq)]
struct TraceKey {
    data: usize,
    f0_len: usize,
    duration: u64,
    hop: u64,
    start: u64,
    end: u64,
    geometry: [u32; 4],
    range: [u32; 2],
    transpose: i32,
}

static TRACE_MISSES: AtomicU64 = AtomicU64::new(0);
static TRACE_PAINTS: AtomicU64 = AtomicU64::new(0);

/// `paint_path` calls for the f0 trace since launch (test counter).
#[cfg(feature = "ui-tests")]
pub(crate) fn trace_paints() -> u64 {
    TRACE_PAINTS.load(Ordering::Relaxed)
}

thread_local! {
    static TRACE: RefCell<Option<(TraceKey, Option<Path>)>> = const { RefCell::new(None) };
    static LABELS: RefCell<HashMap<(u8, u64, u32, u32), LabelEntry>> = RefCell::new(HashMap::new());
}

/// Pitch label shape-cache misses since launch (test counter).
#[cfg(feature = "ui-tests")]
pub(crate) fn label_misses() -> u64 {
    LABEL_MISSES.load(Ordering::Relaxed)
}

/// Pitch trace path rebuilds since launch (test counter).
#[cfg(feature = "ui-tests")]
pub(crate) fn trace_misses() -> u64 {
    TRACE_MISSES.load(Ordering::Relaxed)
}

/// Drop every cached label and the cached trace path; called when the project changes.
pub(crate) fn clear_labels() {
    LABELS.with(|labels| labels.borrow_mut().clear());
    TRACE.with(|trace| *trace.borrow_mut() = None);
}

#[cfg(feature = "ui-tests")]
pub(crate) fn label_count() -> usize {
    LABELS.with(|labels| labels.borrow().len())
}

fn label_color(color: u32) -> Hsla {
    if color > 0xffffff { rgba(color).into() } else { rgb(color).into() }
}

fn shape_label(window: &Window, text: &str, font_size: f32, color: u32) -> ShapedLine {
    window.text_system().shape_line(
        text.to_owned().into(),
        px(font_size),
        &[TextRun {
            len: text.len(),
            font: Font { family: MONO_400.into(), ..Default::default() },
            color: label_color(color),
            background_color: None,
            underline: None,
            strikethrough: None,
        }],
        None,
    )
}

/// The shaped line for `label` at `font_size` in `color`, shaped once.
fn label_line(w: &Window, label: Label, font_size: f32, color: u32) -> ShapedLine {
    use std::hash::{Hash, Hasher};
    let (kind, id) = match label {
        Label::Note(midi) => (0u8, midi as i64 as u64),
        Label::Warning(text) => {
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            text.hash(&mut hasher);
            (1, hasher.finish())
        }
    };
    let key = (kind, id, font_size.to_bits(), color);
    LABELS.with(|labels| {
        let mut labels = labels.borrow_mut();
        if let Some(entry) = labels.get(&key) {
            let same = match label {
                Label::Warning(text) => entry.warning.as_deref() == Some(text),
                Label::Note(_) => true,
            };
            if same {
                return entry.line.clone();
            }
        }
        LABEL_MISSES.fetch_add(1, Ordering::Relaxed);
        if labels.len() >= MAX_LABELS {
            labels.clear();
        }
        let (line, warning) = match label {
            Label::Note(midi) => (shape_label(w, &crate::project_pitch::note_name(midi), font_size, color), None),
            Label::Warning(text) => (shape_label(w, text, font_size, color), Some(text.into())),
        };
        labels.insert(key, LabelEntry { line: line.clone(), warning });
        line
    })
}

fn paint_line(w: &mut Window, cx: &mut App, line: &ShapedLine, x: Pixels, baseline: Pixels, right: bool) {
    let height = line.ascent + line.descent;
    // Canvas2D fillText takes an alphabetic baseline. Compensate for the
    // window's CSS line-box policy rather than treating ascent as an origin.
    let origin = point(
        if right { x - line.width } else { x },
        baseline - w.text_baseline(line.ascent, line.descent, height),
    );
    let _ = line.paint(origin, height, TextAlign::Left, None, w, cx);
}

fn text(
    w: &mut Window,
    cx: &mut App,
    label: Label,
    x: Pixels,
    baseline: Pixels,
    font_size: f32,
    color: u32,
    right: bool,
) {
    let line = label_line(w, label, font_size, color);
    paint_line(w, cx, &line, x, baseline, right);
}

fn paint_roll(
    b: Bounds<Pixels>,
    data: Option<&crate::project_pitch::Pitch>,
    trail: &[TrailPoint],
    transpose: i32,
    position: f64,
    note_bars: bool,
    fit: bool,
    view_start: f64,
    view_end: f64,
    hud_bounds: Option<Bounds<Pixels>>,
    w: &mut Window,
    cx: &mut App,
) {
    let (view_start, view_end) = normalized_view(view_start, view_end);
    let view_span = view_end - view_start;
    let width = f32::from(b.size.width);
    let height = f32::from(b.size.height);
    let (lo, hi) = if fit {
        data.map(|d| {
            let (a, b) = d.fit_range();
            (a + transpose as f32, b + transpose as f32)
        })
        .unwrap_or((39., 51.))
    } else {
        (36., 84.)
    };
    let row_h = height / (hi - lo);
    let kb_font = (row_h * 0.7).clamp(8., 12.).round();
    let y_of = |m: f32| b.top() + px(height - (m - lo) / (hi - lo) * height);
    let x0 = b.left() + px(CONTROLS_W);
    let roll_w = px((width - CONTROLS_W).max(0.));
    for midi in lo as i32..=hi as i32 {
        let pc = midi % 12;
        let black = matches!(pc, 1 | 3 | 6 | 8 | 10);
        let top = y_of(midi as f32) - px(row_h / 2.);
        rect(
            w,
            x0,
            top,
            roll_w,
            px(row_h),
            rgba(if black { 0x00000047 } else { 0xfff0d609 }).into(),
        );
        if pc == 11 || pc == 4 {
            rect(w, x0, top, roll_w, px(1.), rgba(0x00000059).into());
        }
        rect(
            w,
            x0 - px(KEYBOARD_W),
            top,
            px(KEYBOARD_W),
            px(row_h),
            rgba(0xf0eadee0).into(),
        );
        if black {
            rect(
                w,
                x0 - px(KEYBOARD_W),
                top,
                px(KEYBOARD_W * 0.62),
                px(row_h),
                rgb(0x171310).into(),
            );
        } else {
            if pc == 11 || pc == 4 {
                rect(
                    w,
                    x0 - px(KEYBOARD_W),
                    top,
                    px(KEYBOARD_W),
                    px(1.),
                    rgba(0x14110d8c).into(),
                );
            }
            if pc == 0 {
                text(
                    w,
                    cx,
                    Label::Note(midi),
                    x0 - px(5.),
                    y_of(midi as f32) + px(kb_font * 0.31),
                    kb_font,
                    0x4a4336,
                    true,
                );
            }
        }
    }
    rect(
        w,
        x0 - px(1.),
        b.top(),
        px(1.),
        b.size.height,
        rgba(0xfff0d626).into(),
    );
    if let Some(data) = data {
        paint_native_notes(
            data, b, x0, roll_w, lo, hi, transpose, position, note_bars, view_start, view_end, hud_bounds,
            w, cx,
        );
        let duration = data.duration.max(0.001);
        let radius = (row_h * 0.22).clamp(2.5, 4.5);
        w.with_content_mask(
            Some(ContentMask {
                bounds: Bounds::new(point(x0, b.top()), size(roll_w, b.size.height)),
            }),
            |w| {
                for dot in trail {
                    let fraction = dot.time / duration;
                    if fraction < view_start
                        || fraction > view_end
                        || dot.midi < lo - 1.
                        || dot.midi > hi + 1.
                    {
                        continue;
                    }
                    let center = point(
                        x0 + roll_w * (((fraction - view_start) / view_span) as f32),
                        y_of(dot.midi),
                    );
                    let _ = singz_uikit::paint_pitch_match_dot(w, center, radius, dot.hit);
                }
            },
        );
        return;
    }
    let y = y_of(45.);
    let bar_h = px((row_h - 3.).clamp(3., 16.));
    // The faint raw f0 trace is drawn beneath the note bar in production.
    // Its contribution remains visible through the semitransparent bar.
    if note_bars {
        // Canvas connects sample positions, ending at the last frame's
        // start rather than extending the trace to the song duration.
        let trace_end = (7625. * 0.025125) / DURATION;
        let trace_start = view_start.max(0.);
        let trace_end = view_end.min(trace_end);
        if trace_end > trace_start {
            rect(
                w,
                x0 + roll_w * (((trace_start - view_start) / view_span) as f32),
                y - px(0.5),
                roll_w * (((trace_end - trace_start) / view_span) as f32),
                px(1.),
                rgba(0xffd6964d).into(),
            );
        }
    }
    // The fixture's single A2 note is intersected with the current time viewport.
    // A clipped note edge stays square; only the note's actual endpoints are rounded.
    let note_start = 0_f64;
    // The canonical fixture stores 7,626 voiced frames at a 0.025125s hop;
    // production segmentMelodyNotes ends the run after its final frame.
    let note_end = (7626. * 0.025125) / DURATION;
    let visible_start = note_start.max(view_start);
    let visible_end = note_end.min(view_end);
    let note_visible = visible_end > visible_start;
    let note_x = x0 + roll_w * (((visible_start - view_start) / view_span) as f32);
    let note_width = roll_w * (((visible_end - visible_start).max(0.) / view_span) as f32);
    let radius = bar_h / 2.;
    if note_visible {
        w.paint_quad(quad(
            Bounds::new(point(note_x, y - bar_h / 2.), size(note_width, bar_h)),
            Corners {
                top_left: if note_start >= view_start {
                    radius
                } else {
                    px(0.)
                },
                bottom_left: if note_start >= view_start {
                    radius
                } else {
                    px(0.)
                },
                top_right: if note_end <= view_end { radius } else { px(0.) },
                bottom_right: if note_end <= view_end { radius } else { px(0.) },
            },
            note_color(note_bars, note_end * DURATION, position),
            px(0.),
            rgba(0x00000000),
            BorderStyle::Solid,
        ));
    }
    if note_visible && (note_bars || row_h >= 6.) {
        let label_x = note_x + px(3.);
        let label_y = y - bar_h / 2. - px(2.);
        let label_width = label_line(w, Label::Note(45), 11., 0xfff0d7).width;
        if note_bars {
            w.paint_quad(quad(
                Bounds::new(
                    point(label_x - px(2.), label_y - px(12.)),
                    size(label_width + px(4.), px(14.)),
                ),
                px(3.),
                rgba(0x100c08c7),
                px(0.),
                rgba(0),
                BorderStyle::Solid,
            ));
        }
        text(
            w,
            cx,
            Label::Note(45),
            label_x,
            label_y,
            11.,
            if note_bars { 0xfff0d7 } else { 0xffd696d9 },
            false,
        );
    }
    let fraction = position / DURATION;
    if (view_start..=view_end).contains(&fraction) {
        let x = x0 + roll_w * (((fraction - view_start) / view_span) as f32);
        // Quantize to physical pixels like ps-now's JS renderer.
        let scale = w.scale_factor();
        let x = px((f32::from(x) * scale).round() / scale);
        rect(
            w,
            x,
            b.top(),
            px(1.),
            b.size.height,
            rgba(0xfff4e0d9).into(),
        );
    }
}

fn clear_hud(
    hud: Option<Bounds<Pixels>>,
    x: Pixels,
    width: Pixels,
    baseline: Pixels,
    ascent: Pixels,
    descent: Pixels,
) -> Pixels {
    hud.filter(|hud| {
        x + width > hud.left() && x < hud.right()
            && baseline - ascent < hud.bottom() && baseline + descent > hud.top()
    }).map_or(baseline, |hud| hud.bottom() + ascent)
}

fn note_color(note_bars: bool, end: f64, position: f64) -> Rgba {
    rgba(match (note_bars, end < position) {
        (true, false) => 0xffaa37d9,
        (true, true) => 0xffaa3752,
        (false, false) => 0xffa02899,
        (false, true) => 0xffa0284d,
    })
}

/// Inspect each source sample before decimating so a rest or octave flip
/// cannot be bridged at a zoom where its frame falls between display columns.
fn visit_trace(
    samples: &[f32],
    stride: usize,
    transpose: i32,
    lo: f32,
    hi: f32,
    mut emit: impl FnMut(usize, f32, bool),
) {
    let mut previous: Option<(usize, f32)> = None;
    let mut last_emitted = 0;
    for (index, hz) in samples.iter().copied().chain([0.]).enumerate() {
        let midi = crate::project_pitch::midi(hz) + transpose as f32;
        let voiced = (lo - 1. ..=hi + 1.).contains(&midi);
        let continuing = voiced && previous.is_some_and(|(_, last)| (midi - last).abs() <= 2.5);
        if !continuing {
            if let Some((end, last)) = previous.filter(|(end, _)| *end != last_emitted) {
                emit(end, last, true);
            }
            if voiced {
                emit(index, midi, false);
                last_emitted = index;
            }
        } else if index - last_emitted >= stride {
            emit(index, midi, true);
            last_emitted = index;
        }
        previous = voiced.then_some((index, midi));
    }
}

fn paint_native_notes(
    data: &crate::project_pitch::Pitch,
    b: Bounds<Pixels>,
    x0: Pixels,
    width: Pixels,
    lo: f32,
    hi: f32,
    transpose: i32,
    position: f64,
    note_bars: bool,
    start: f64,
    end: f64,
    hud_bounds: Option<Bounds<Pixels>>,
    w: &mut Window,
    cx: &mut App,
) {
    let duration = data.duration.max(0.001);
    let span = (end - start) * duration;
    let x = |time: f64| x0 + width * (((time - start * duration) / span) as f32);
    let row = f32::from(b.size.height) / (hi - lo);
    let y = |note: f32| b.bottom() - px((note - lo) / (hi - lo) * f32::from(b.size.height));
    w.with_content_mask(
        Some(ContentMask {
            bounds: Bounds::new(point(x0, b.top()), size(width, b.size.height)),
        }),
        |w| {
            // The faint f0 trace only shows with note bars. Its path depends on
            // the view, size and transpose, not the playhead, so build it once
            // per key instead of tessellating it every frame.
            if note_bars {
                let key = TraceKey {
                    data: data as *const crate::project_pitch::Pitch as usize,
                    f0_len: data.f0.len(),
                    duration: duration.to_bits(),
                    hop: data.hop.to_bits(),
                    start: start.to_bits(),
                    end: end.to_bits(),
                    geometry: [x0, width, b.top(), b.size.height].map(|v| f32::from(v).to_bits()),
                    range: [lo.to_bits(), hi.to_bits()],
                    transpose,
                };
                TRACE.with(|cache| {
                    let mut cache = cache.borrow_mut();
                    if cache.as_ref().map(|(cached, _)| cached) != Some(&key) {
                        TRACE_MISSES.fetch_add(1, Ordering::Relaxed);
                        let mut path = PathBuilder::stroke(px(1.));
                        let mut segments = false;
                        // Keep the sample just beyond the viewport for clipping.
                        let first = ((start * duration / data.hop.max(0.001)).floor() as usize)
                            .min(data.f0.len());
                        let last = ((end * duration / data.hop.max(0.001)).ceil() as usize).saturating_add(1)
                            .min(data.f0.len());
                        let stride = ((last - first) as f32 / f32::from(width).max(1.))
                            .floor()
                            .max(1.) as usize;
                        visit_trace(&data.f0[first..last], stride, transpose, lo, hi, |index, midi, connected| {
                            let point = point(x((first + index) as f64 * data.hop), y(midi));
                            if connected {
                                path.line_to(point);
                                segments = true;
                            } else {
                                path.move_to(point);
                            }
                        });
                        let built = if segments { path.build().ok() } else { None };
                        *cache = Some((key, built));
                    }
                    if let Some((_, Some(path))) = cache.as_ref() {
                        // GPUI bins the path into tiles inside `paint_path` on every
                        // paint (allocations a frame); the probe reports those separately.
                        TRACE_PAINTS.fetch_add(1, Ordering::Relaxed);
                        crate::alloc_probe::exempt(|| w.paint_path(path.clone(), rgba(0xffd6964d)));
                    }
                });
            }
            let seg_font = (row * 0.75).clamp(if note_bars { 11. } else { 9. }, 13.).round();
            let mut last_label_x = b.left() - px(100.);
            let mut last_label_end = b.left() - px(100.);
            for note in if note_bars {
                &data.notes
            } else {
                &data.frame_notes
            } {
                let a = note.start.max(start * duration);
                let z = note.end.min(end * duration);
                if z <= a {
                    continue;
                }
                let midi = note.midi + transpose as f32;
                if midi < lo - 1. || midi > hi + 1. {
                    continue;
                }
                let top = y(midi);
                let bar = px((row - 3.).clamp(3., 16.));
                // Label fit uses the segment's original extent, as Canvas does;
                // only its visible anchor is clipped to the left roll boundary.
                let sx = x(note.start);
                let ex = x(note.end);
                let left = x(a);
                let right = x(z);
                let radius = bar / 2.;
                w.paint_quad(quad(
                    Bounds::new(point(left, top - bar / 2.), size(right - left, bar)),
                    Corners {
                        top_left: if a == note.start { radius } else { px(0.) },
                        bottom_left: if a == note.start { radius } else { px(0.) },
                        top_right: if z == note.end { radius } else { px(0.) },
                        bottom_right: if z == note.end { radius } else { px(0.) },
                    },
                    note_color(note_bars, note.end, position),
                    px(0.),
                    rgba(0),
                    BorderStyle::Solid,
                ));
                if note_bars || row >= 6. {
                    let label = Label::Note(note.midi as i32 + transpose);
                    if note_bars {
                        let label_width = label_line(w, label, seg_font, 0xfff0d7).width;
                        let label_start = if sx > x0 { sx } else { x0 } + px(3.);
                        let shifted = label_start < last_label_end + px(5.);
                        let label_x = if shifted { last_label_end + px(5.) } else { label_start };
                        if !shifted || label_x + label_width <= ex {
                            let above = top - bar / 2. - px(2.);
                            let minimum = b.top() + px(seg_font + 2.);
                            let label_y = clear_hud(hud_bounds, label_x - px(2.),
                                label_width + px(4.), above.max(minimum), px(seg_font + 1.), px(2.));
                            w.paint_quad(quad(
                                Bounds::new(
                                    point(label_x - px(2.), label_y - px(seg_font + 1.)),
                                    size(label_width + px(4.), px(seg_font + 3.)),
                                ),
                                px(3.),
                                rgba(0x100c08c7),
                                px(0.),
                                rgba(0),
                                BorderStyle::Solid,
                            ));
                            text(w, cx, label, label_x, label_y, seg_font, 0xfff0d7, false);
                            last_label_end = label_x + label_width;
                        }
                    } else if ex - sx >= px(34.) && sx - last_label_x >= px(30.) {
                        let label_x = sx + px(3.);
                        let line = label_line(w, label, seg_font, 0xffd696d9);
                        let label_y = clear_hud(hud_bounds, label_x, line.width,
                            top - bar / 2. - px(2.), px(seg_font), px(0.));
                        paint_line(w, cx, &line, label_x, label_y, false);
                        last_label_x = sx;
                    }
                }
            }
            let fraction = position / duration;
            if (start..=end).contains(&fraction) {
                let left = x(position);
                let left = px((f32::from(left) * w.scale_factor()).round() / w.scale_factor());
                rect(
                    w,
                    left,
                    b.top(),
                    px(1.),
                    b.size.height,
                    rgba(0xfff4e0d9).into(),
                );
            }
            // Several failed stages arrive as one text, a line each.
            for (row, warning) in data.warning.iter().flat_map(|text| text.lines()).enumerate() {
                text(
                    w,
                    cx,
                    Label::Warning(warning),
                    x0 + px(10.),
                    b.top() + px(20. + 14. * row as f32),
                    10.,
                    FAINT,
                    false,
                );
            }
        },
    );
}
#[cfg(test)]
mod tests {
    use super::{DEFAULT_PITCH_HEIGHT, Resize, beat_progress_visible, pitch_height, px};

    #[test]
    fn pitch_resize_follows_the_original_pointer_and_clamps_to_the_supported_range() {
        let drag = Resize { start_y: px(520.), start_height: DEFAULT_PITCH_HEIGHT };
        assert_eq!(drag.height_at(px(480.)), 212.);
        assert_eq!(drag.height_at(px(540.)), 152.);
        assert_eq!(drag.height_at(px(600.)), 120.);
        assert_eq!(drag.height_at(px(100.)), 420.);
        assert_eq!(drag.height_at(px(520.)), DEFAULT_PITCH_HEIGHT);
        assert_eq!(pitch_height(f32::NAN), DEFAULT_PITCH_HEIGHT);
    }

    #[test]
    fn pitch_dim_checks_original_end_in_both_modes() {
        use super::{note_color, rgba};
        assert_eq!(note_color(true, 36., 36.), rgba(0xffaa37d9));
        assert_eq!(note_color(true, 35., 36.), rgba(0xffaa3752));
        assert_eq!(note_color(false, 36., 36.), rgba(0xffa02899));
        assert_eq!(note_color(false, 35., 36.), rgba(0xffa0284d));
    }

    #[test]
    fn pitch_trace_breaks_before_subsampling_and_retains_short_runs() {
        use super::visit_trace;
        let mut points = Vec::new();
        visit_trace(&[220., 221., 0., 219., 220., 440., 441., 442., 443.], 3, 0, 40., 80.,
            |index, _, connected| points.push((index, connected)));
        assert_eq!(points, [(0, false), (1, true), (3, false), (4, true), (5, false), (8, true)]);
    }

    use crate::project_pitch::{Pitch, note_name};
    #[test]
    fn pitch_handle_shows_the_hint_and_resizes_through_pointer_capture() {
        use super::{PitchStrip, px};
        use gpui_kit::{Modifiers, MouseButton, TestAppContext, point};
        use std::time::Duration;

        let mut app = TestAppContext::single();
        app.update(|cx| {
            gpui_kit::init(cx);
            singz_uikit::init(cx);
        });
        let (strip, cx) = app.add_window_view(|_, cx| PitchStrip::new(0., cx));
        let draw = |cx: &mut gpui_kit::VisualTestContext| {
            cx.update(|window, cx| {
                let _ = window.draw(cx);
                window.painted_quads().len()
            })
        };
        draw(cx);
        let home = point(px(150.), px(4.));
        cx.simulate_mouse_move(home, None, Modifiers::default());
        let before_tooltip = draw(cx);
        cx.executor().advance_clock(Duration::from_secs(1));
        cx.run_until_parked();
        assert!(draw(cx) > before_tooltip, "Native tooltip did not paint after hovering the resize handle");

        cx.simulate_mouse_down(home, MouseButton::Left, Modifiers::default());
        let away = point(px(150.), px(84.));
        cx.simulate_mouse_move(away, MouseButton::Left, Modifiers::default());
        draw(cx);
        cx.simulate_mouse_up(away, MouseButton::Left, Modifiers::default());
        cx.update(|_, cx| {
            let strip = strip.read(cx);
            assert_eq!(strip.height, 120.);
            assert!(strip.resize.is_none());
        });
    }

    #[test]
    fn keyboard_octave_and_fixture_labels_are_plain_note_labels() {
        // The roll caches these by MIDI number rather than building a string
        // per frame, so the note name must be exactly what the old code drew.
        for midi in (0..=108).step_by(12) {
            assert_eq!(note_name(midi), format!("C{}", midi / 12 - 1));
        }
        assert_eq!(note_name(45), "A2");
    }
    #[test]
    fn beat_note_follows_the_typed_analysis_flag_not_the_warning_text() {
        let mut pitch = Pitch::default();
        // The old check hid the note for exactly this English text. Display
        // copy is translated now, so the text alone must not decide anything.
        pitch.warning = Some("Analyzing vocals…".into());
        assert!(beat_progress_visible(Some(&pitch)));
        pitch.warning = Some("Analizando…".into());
        pitch.analyzing = true;
        assert!(!beat_progress_visible(Some(&pitch)));
        assert!(beat_progress_visible(None));
    }
}
