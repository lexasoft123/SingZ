//! App.tsx titlebar content; the host owns the native drag surface and reservation.
use crate::i18n::t;
use crate::a11y::{ButtonSurface, with_tooltip};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::*;
use gpui_kit::*;
use singz_uikit::tokens::{ACCENT, DIM, FAINT, TEXT};
use singz_uikit::{
    glow, persistent_monitor_status, segmented_nav, segmented_tab,
    settings_control_with_focus, small_ghost_pill_enabled, status_chip, text_link,
};

#[derive(Clone)]
pub enum HeaderEvent {
    Songs,
    Catalog,
    Settings,
    /// The title-bar chip of the live voice monitor (ADR 0019): stops it.
    StopVoiceMonitor,
    Training,
    Log,
    Update,
    Engine,
    Language,
    Help,
    WhatsNew,
    Save,
    Projects,
    AddToLibrary,
    Downloads,
    Rename(String),
    TitleClosed,
}

/// Electron's title-bar update chip: `ready` and `available` act, `downloading`
/// only reports (src/renderer/src/App.tsx).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum UpdateChip {
    Ready,
    Available(String),
    Downloading(u8),
}

pub struct Header {
    pub guides: singz_uikit::GuideAnchors,
    /// Labels of the compact right-hand pills from the last render (ui-tests probe).
    #[cfg(feature = "ui-tests")]
    pill_labels: std::cell::RefCell<Vec<(&'static str, SharedString, bool)>>,
    output_label: String,
    controls: std::collections::BTreeMap<&'static str, FocusHandle>,
    /// The live voice monitor's chip: accessible name and the delay it shows, while it is on.
    voice_monitor: Option<(String, Option<String>)>,
    monitor_status_focus: FocusHandle,
    save_status: u8,
    save_feedback: Option<(u64, std::time::Instant, Task<()>)>,
    save_enabled: bool,
    opened_saved: bool,
    saved_project: bool,
    project_epoch: u64,
    dirty: bool,
    native_audio_ready: bool,
    training: bool,
    loaded: bool,
    catalog: bool,
    title: SharedString,
    review_fixture: bool,
    import_available: bool,
    downloads: crate::downloads_view::Badge,
    engine_ready: bool,
    overlay_open: bool,
    engine_checked: bool,
    engine_setup_started: std::time::Instant,
    /// Redraws the title bar while the setup dot pulses.
    engine_pulse: Option<Task<()>>,
    engine_command: Option<(String, Option<&'static str>)>,
    editing: bool,
    reveal_title_caret: bool,
    rename_enabled: bool,
    update: Option<UpdateChip>,
    title_input: Entity<InputState>,
    _title_subscription: Subscription,
    #[cfg(feature = "ui-tests")]
    pub rename_bounds: std::rc::Rc<std::cell::Cell<Option<Bounds<Pixels>>>>,
}
impl EventEmitter<HeaderEvent> for Header {}

impl Header {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| InputState::new(window, cx));
        let subscription = cx.subscribe_in(&input, window, |this, input, event, window, cx| {
            match event {
                InputEvent::PressEnter { .. } => this.commit_title(cx),
                InputEvent::Blur if !crate::text_context_menu::owns_edit_focus(input.read(cx), window, cx) => {
                    this.commit_title(cx);
                }
                _ => {}
            }
        });
        Self {
            guides: Default::default(),
            #[cfg(feature = "ui-tests")]
            pill_labels: Default::default(),
            controls: ["header-language","header-help","header-settings","header-log","header-save","header-import","header-projects","header-catalog","header-songs","header-training","header-version","header-engine","header-rename","header-update","header-downloads","header-voice-monitor"].into_iter().map(|id|(id,cx.focus_handle().tab_stop(true))).collect(),
            output_label: "System default output".into(),
            voice_monitor: None,
            monitor_status_focus: cx.focus_handle().tab_stop(true),
            native_audio_ready: false,
            save_status: 0,
            save_feedback: None,
            opened_saved: false,
            save_enabled: true,
            saved_project: false,
            project_epoch: 0,
            dirty: false,
            training: false,
            loaded: false,
            catalog: true,
            title: "".into(),
            review_fixture: false,
            import_available: false,
            downloads: Default::default(),
            overlay_open: false,
            engine_ready: false,
            engine_setup_started: std::time::Instant::now(),
            engine_pulse: None,
            engine_checked: false,
            engine_command: None,
            editing: false,
            reveal_title_caret: false,
            rename_enabled: true,
            update: None,
            title_input: input,
            _title_subscription: subscription,
            #[cfg(feature = "ui-tests")]
            rename_bounds: Default::default(),
        }
    }

    pub fn cancel_title(&mut self, cx: &mut Context<Self>) {
        if self.editing {
            self.editing = false;
            cx.notify();
        }
    }
    pub fn title_input_focused(&self, window: &Window, cx: &App) -> bool {
        self.title_input
            .read(cx)
            .focus_handle(cx)
            .is_focused(window)
    }
    pub fn is_editing(&self) -> bool {
        self.editing
    }
    pub fn set_rename_enabled(&mut self, enabled: bool, cx: &mut Context<Self>) {
        if self.rename_enabled != enabled {
            self.rename_enabled = enabled;
            cx.notify();
        }
    }
    fn begin_title(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.rename_enabled {
            return;
        }
        self.editing = true;
        self.reveal_title_caret = true;
        let value = self.title.clone();
        self.title_input.update(cx, |input, cx| {
            input.set_value(value, window, cx);
            input.focus(window, cx);
        });
        cx.notify();
    }
    fn commit_title(&mut self, cx: &mut Context<Self>) {
        if !self.editing {
            return;
        }
        self.editing = false;
        cx.emit(HeaderEvent::TitleClosed);
        // The typed value goes to rename_title as typed; it trims before it validates.
        let value = self.title_input.read(cx).value().to_string();
        if !value.trim().is_empty() && value != self.title.as_str() {
            cx.emit(HeaderEvent::Rename(value));
        }
        cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn title_state(&self) -> Entity<InputState> {
        self.title_input.clone()
    }
    fn rename_button(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let weak=cx.entity().downgrade();
        let label = self.rename_label();
        let button = settings_control_with_focus(text_link("header-rename", "✎")
            .aria_label(label.clone())
            .text_size(px(13.))
            .font_family("SingZ Display 400")
            .line_height(px(13.))
            .px(px(5.))
            .py(px(3.))
            .rounded(px(7.))
            .text_color(rgb(FAINT)),
            self.controls["header-rename"].clone(),
            self.loaded && !self.editing && self.rename_enabled,
            move|window,cx| {
                let _=weak.update(cx,|header,cx| {
                    if header.loaded && !header.editing && header.rename_enabled {
                        header.begin_title(window,cx);
                    }
                });
            },
        );
        let button = with_tooltip(button, label);
        #[cfg(feature = "ui-tests")]
        {
            let hit = self.rename_bounds.clone();
            return button.relative().child(
                canvas(
                    move |b, _, _| {
                        hit.set(Some(b));
                        b
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .top_0()
                .left_0()
                .size_full(),
            );
        }
        #[cfg(not(feature = "ui-tests"))]
        button
    }
    pub fn language_focus(&self)->FocusHandle {self.controls["header-language"].clone()}
    #[cfg(all(feature = "ui-tests", target_os = "macos"))]
    pub fn downloads_focus_for_test(&self) -> FocusHandle {
        self.controls["header-downloads"].clone()
    }
    #[cfg(feature="ui-tests")]
    pub fn focused_control(&self, window:&Window)->Option<String> {
        self.controls.iter().find_map(|(id,focus)|focus.is_focused(window).then(||(*id).to_owned()))
            .or_else(||self.monitor_status_focus.is_focused(window).then(||"header-monitor-status".into()))
    }
    pub fn set_update(&mut self, update: Option<UpdateChip>, cx: &mut Context<Self>) {
        if self.update != update {
            self.update = update;
            cx.notify();
        }
    }
    pub fn set_engine_status(&mut self, ready: bool, command: Option<(String, Option<&'static str>)>, cx: &mut Context<Self>) {
        if !self.engine_checked || self.engine_ready != ready || self.engine_command != command {
            if !ready && (!self.engine_checked || self.engine_ready) {
                self.engine_setup_started = std::time::Instant::now();
            }
            self.engine_checked = true;
            self.engine_ready = ready;
            self.engine_command = command;
            cx.notify();
        }
    }
    #[cfg(feature = "ui-tests")]
    pub fn set_engine(&mut self, ready: bool, cx: &mut Context<Self>) {
        self.set_engine_status(ready, None, cx);
    }
    #[cfg(feature = "ui-tests")]
    pub fn set_engine_checking(&mut self, cx: &mut Context<Self>) {
        self.engine_ready = false;
        self.engine_checked = false;
        self.engine_command = None;
        cx.notify();
    }

    #[cfg(feature = "ui-tests")]
    pub fn engine_checking(&self) -> bool {
        !self.engine_checked && !self.engine_ready
    }

    pub fn set_project_status(&mut self, saved_project: bool, dirty: bool, epoch: u64, cx: &mut Context<Self>) {
        if self.saved_project != saved_project || self.dirty != dirty || self.project_epoch != epoch {
            self.saved_project = saved_project;
            self.dirty = dirty;
            if dirty || !saved_project {
                self.opened_saved = false;
            }
            self.project_epoch = epoch;
            cx.notify();
        }
    }

    pub fn project_opened(&mut self, saved: bool, cx: &mut Context<Self>) {
        self.opened_saved = saved;
        cx.notify();
    }

    pub fn save_completed(&mut self, epoch: u64, cx: &mut Context<Self>) {
        self.opened_saved = false;
        let duration = std::time::Duration::from_millis(2500);
        let expires_at = std::time::Instant::now() + duration;
        let clear = cx.spawn(async move |header, cx| {
            cx.background_executor().timer(duration).await;
            let _ = header.update(cx, |header, cx| {
                header.save_feedback = None;
                cx.notify();
            });
        });
        self.save_feedback = Some((epoch, expires_at, clear));
        cx.notify();
    }

    fn save_label(&self) -> String {
        if self.review_fixture {
            return t("app.save.saved");
        }
        if crate::integration::fixture_mode() {
            return t("app.save.save");
        }
        let feedback = self.save_feedback.as_ref().map(|&(epoch, expires_at, _)| (epoch, expires_at));
        t(save_label_key(
            self.save_status,
            self.saved_project && self.opened_saved,
            feedback,
            self.project_epoch,
            std::time::Instant::now(),
        ))
    }

    fn rename_label(&self) -> String {
        t(if self.saved_project { "app.titlebar.renameProject" } else { "app.titlebar.renameSong" })
    }
    #[cfg(feature="ui-tests")]
    pub fn engine_ready(&self)->bool{self.engine_ready}
    pub fn set_overlay_open(&mut self, open: bool, cx: &mut Context<Self>) {
        if self.overlay_open != open {
            self.overlay_open = open;
            cx.notify();
        }
    }

    pub fn set_training(&mut self, training: bool, cx: &mut Context<Self>) {
        if self.training != training {
            self.training = training;
            cx.notify();
        }
    }
    pub fn set_save_status(&mut self, status: u8, cx: &mut Context<Self>) {
        if self.save_status != status {
            self.save_status = status;
            if status == 1 {
                self.save_feedback = None;
            }
            cx.notify();
        }
    }
    pub fn set_save_enabled(&mut self, enabled: bool, cx: &mut Context<Self>) {
        if self.save_enabled != enabled {
            self.save_enabled = enabled;
            cx.notify();
        }
    }
    pub fn save_control_focused(&self, window: &Window) -> bool {
        self.controls["header-save"].is_focused(window)
    }
    #[cfg(feature = "ui-tests")]
    pub fn save_control_focus(&self) -> FocusHandle {
        self.controls["header-save"].clone()
    }
    #[cfg(feature = "ui-tests")]
    pub fn save_enabled(&self) -> bool {
        self.save_enabled
    }
    #[cfg(feature = "ui-tests")]
    pub(super) fn save_label_for_test(&self) -> String {
        self.save_label()
    }
    pub fn set_output_label(&mut self, label: String, cx: &mut Context<Self>) {
        if self.output_label != label {
            self.output_label = label;
            cx.notify();
        }
    }
    /// The chip shows while the live voice monitor is on, on every screen.
    pub fn set_voice_monitor(&mut self, chip: Option<(String, Option<String>)>, cx: &mut Context<Self>) {
        if self.voice_monitor != chip {
            self.voice_monitor = chip;
            cx.notify();
        }
    }
    /// The dot can pulse for as long as no engine is installed. Ten steps a second look the same on
    /// seven pixels and leave the display rate to what really moves.
    fn pulse_engine_dot(&mut self, pulsing: bool, window: &Window, cx: &mut Context<Self>) {
        if !pulsing {
            self.engine_pulse = None;
        } else if self.engine_pulse.is_none() {
            self.engine_pulse = Some(cx.spawn_in(window, async move |header, cx| {
                loop {
                    cx.background_executor().timer(std::time::Duration::from_millis(100)).await;
                    let step = header.update_in(cx, |header, window, cx| {
                        let visible = window.is_visible();
                        if visible {
                            cx.notify();
                        } else {
                            header.engine_pulse = None;
                        }
                        visible
                    });
                    if !step.unwrap_or(false) {
                        break;
                    }
                }
            }));
        }
    }
    #[cfg(feature = "ui-tests")]
    pub fn voice_monitor_chip(&self) -> serde_json::Value {
        serde_json::json!({"visible": self.voice_monitor.is_some(), "label": self.voice_monitor.as_ref().map(|c| &c.0), "delay": self.voice_monitor.as_ref().and_then(|c| c.1.as_ref())})
    }
    pub fn set_native_status(&mut self, ready: bool, cx: &mut Context<Self>) {
        if self.native_audio_ready != ready {
            self.native_audio_ready = ready;
            cx.notify();
        }
    }
    pub fn set_import_available(&mut self, available: bool, cx: &mut Context<Self>) {
        if self.import_available != available {
            self.import_available = available;
            cx.notify();
        }
    }

    pub fn set_downloads(&mut self, badge: crate::downloads_view::Badge, cx: &mut Context<Self>) {
        if self.downloads != badge {
            self.downloads = badge;
            cx.notify();
        }
    }

    fn downloads_button(&self, icon_only: bool, compact_badge: bool, tight: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        use crate::downloads_view::Badge;
        let label = t(if self.downloads == Badge::Idle { "app.titlebar.getSongs" } else { "app.titlebar.downloads" });
        let title = self.downloads.text();
        let detail = match &self.downloads {
            Badge::Active { percent, .. } => Some(format!("{percent}%")),
            Badge::Finishing(_) => Some("…".into()),
            Badge::Paused => Some(t("app.titlebar.downloadsPaused")),
            Badge::Ready(count) => Some(count.to_string()),
            Badge::Attention => Some("!".into()),
            Badge::Idle => None,
        };
        self.guides.track(self.button("header-downloads", "", HeaderEvent::Downloads, cx), "downloads")
            .aria_label(if self.downloads == Badge::Idle { label.clone() } else { title.clone() })
            .tooltip(move |window, cx| gpui_kit::component::tooltip::Tooltip::new(title.clone()).build(window, cx))
            .relative().gap_1().overflow_hidden()
            .when(tight, |button| button.px(px(5.)))
            .child(svg().path("header-downloads").size(px(12.)).text_color(rgb(TEXT)))
            .when(!icon_only, |button| button.child(label))
            .when_some(detail, |button, detail| {
                if compact_badge {
                    button.child(div().absolute().top(px(3.)).right(px(3.)).size(px(5.)).rounded_full().bg(rgb(ACCENT)))
                } else {
                    button.child(singz_uikit::badge(detail, true))
                }
            })
            .when(self.downloads != Badge::Idle, |button| {
                if let Badge::Active { percent, .. } = self.downloads {
                    button.child(div().absolute().bottom_0().left_0().h(px(2.)).w(relative(f32::from(percent) / 100.)).bg(rgb(ACCENT)))
                } else { button }
            })
    }
    pub fn set_review_fixture(&mut self, enabled: bool, cx: &mut Context<Self>) {
        if self.review_fixture != enabled {
            self.review_fixture = enabled;
            cx.notify();
        }
    }

    pub fn set_state(
        &mut self,
        loaded: bool,
        catalog: bool,
        title: SharedString,
        cx: &mut Context<Self>,
    ) {
        if self.loaded != loaded || self.catalog != catalog || self.title != title {
            self.loaded = loaded;
            self.catalog = catalog;
            self.title = title;
            cx.notify();
        }
    }

    /// Every right-hand pill's label width against the width it was given. A
    /// pill narrower than its label is ellipsized (a clipped control).
    #[cfg(feature = "ui-tests")]
    pub fn pill_fit(&self, window: &Window) -> serde_json::Value {
        let guide = |id: &str| match id {
            "header-save" => "save",
            "header-import" => "import",
            "header-projects" => "projects",
            "header-log" => "log",
            "header-help" => "help",
            _ => "",
        };
        let rows: Vec<_> = self
            .pill_labels
            .borrow()
            .iter()
            .map(|(id, label, ellipsizes)| {
                let run = TextRun {
                    len: label.len(),
                    font: Font { family: singz_uikit::tokens::DISPLAY_600.into(), ..Default::default() },
                    color: rgb(TEXT).into(),
                    background_color: None,
                    underline: None,
                    strikethrough: None,
                };
                // TrackedText spaces shaped clusters. Multiple characters can
                // form one cluster, for example a Devanagari letter and matra.
                let line = window.text_system().shape_line(label.clone(), px(12.), &[run], None);
                let clusters: std::collections::BTreeSet<_> = line.runs.iter()
                    .flat_map(|run| run.glyphs.iter().map(|glyph| glyph.index)).collect();
                let text = f32::from(line.width) + 0.12 * clusters.len() as f32;
                // Include the configured padding and a 1 px border on each side.
                let padding = Self::right_pill_padding(id, window.viewport_size().width <= px(1000.));
                let needed = text + 2. * (padding + 1.);
                let bounds = self.guides.get(guide(id));
                let actual = bounds.map(|b| f32::from(b.size.width));
                serde_json::json!({"id": id, "label": label.as_ref(), "text": text, "needed": needed, "actual": actual, "ellipsis": ellipsizes,
                    "left": bounds.map(|b| f32::from(b.left())), "right": bounds.map(|b| f32::from(b.right()))})
            })
            .collect();
        serde_json::Value::Array(rows)
    }
    fn button(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        action: HeaderEvent,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.action_control(
            id,
            small_ghost_pill_enabled(id,label,self.action_enabled(id))
                .line_height(px(14.)).flex_shrink_0(),
            action,
            cx,
        )
    }
    fn action_enabled(&self,id:&str)->bool {
        match id {
            "header-save"=>self.loaded && self.save_enabled,
            "header-import"=>self.loaded && (self.review_fixture || self.import_available),
            "header-projects"=>self.loaded && !self.catalog,
            "header-catalog"=>self.loaded && !self.training,
            "header-monitor-status"=>crate::integration::fixture_mode() || self.review_fixture,
            _=>true,
        }
    }
    /// Persistent focus and exactly one pointer/keyboard activation path for
    /// every header action, including its specialized painters.
    fn action_control(&self,id:&'static str,control:Stateful<Div>,action:HeaderEvent,cx:&mut Context<Self>)->Stateful<Div> {
        let focus=match id {
            "header-monitor-status"=>self.monitor_status_focus.clone(),
            _=>self.controls[id].clone(),
        };
        let weak=cx.entity().downgrade();
        settings_control_with_focus(control,focus,self.action_enabled(id),move|_,cx| {
            let _=weak.update(cx,|header,cx| {
                if header.action_enabled(id) { cx.emit(action.clone()); }
                if matches!(id,"header-monitor-status") { cx.stop_propagation(); }
            });
        })
    }

    fn right_pill_padding(id: &str, tight: bool) -> f32 {
        match (tight, id) {
            (true, "header-help") => 9.,
            (true, _) => 6.,
            _ => 12.,
        }
    }

    fn right_button(
        &self,
        id: &'static str,
        label: impl Into<SharedString>,
        action: HeaderEvent,
        tight: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let label: SharedString = label.into();
        // Only the engine status text may ellipsize. Keep the other pills'
        // translated labels intact down to the 940 px minimum.
        #[allow(unused_mut)]
        let mut pill = self.button(id, label.clone(), action, cx)
            .text_center().px(px(Self::right_pill_padding(id, tight)));
        #[cfg(feature = "ui-tests")]
        self.pill_labels
            .borrow_mut()
            .push((id, label, pill.style().text.text_overflow.is_some()));
        pill
    }

    /// Exact UK mark from Flags.tsx, keeping its independent fill colors.
    fn flag() -> Div {
        div()
            .w(px(20.))
            .h(px(14.))
            .rounded(px(3.))
            .overflow_hidden()
            .flex_none()
            .child(
                canvas(
                    |b, _, _| b,
                    |_, b, w, _| {
                        let x = b.left();
                        let y = b.top();
                        let scale = b.size.width / px(30.);
                        w.paint_quad(fill(b, rgb(0x012169)));
                        let mut stroke =
                            |segments: &[([f32; 2], [f32; 2])], thickness: f32, color: u32| {
                                let mut path = PathBuilder::stroke(px(thickness * scale));
                                for (a, z) in segments {
                                    path.move_to(point(x + px(a[0] * scale), y + px(a[1] * scale)));
                                    path.line_to(point(x + px(z[0] * scale), y + px(z[1] * scale)));
                                }
                                if let Ok(path) = path.build() {
                                    w.paint_path(path, rgb(color));
                                }
                            };
                        let diagonals = [([0., 0.], [30., 21.]), ([30., 0.], [0., 21.])];
                        stroke(&diagonals, 4., 0xffffff);
                        stroke(&diagonals, 1.6, 0xc8102e);
                        let cross = [([15., 0.], [15., 21.]), ([0., 10.5], [30., 10.5])];
                        stroke(&cross, 6., 0xffffff);
                        stroke(&cross, 3.4, 0xc8102e);
                    },
                )
                .size_full(),
            )
    }
}
fn save_label_key(
    status: u8,
    opened_saved: bool,
    feedback: Option<(u64, std::time::Instant)>,
    project_epoch: u64,
    now: std::time::Instant,
) -> &'static str {
    match status {
        1 => "app.save.saving",
        3 => "app.save.saved",
        2 if opened_saved || feedback.is_some_and(|(epoch, expires_at)| epoch == project_epoch && now < expires_at) => "app.save.saved",
        _ => "app.save.save",
    }
}

#[cfg(test)]
mod save_label_tests {
    use super::save_label_key;
    use std::time::{Duration, Instant};

    #[test]
    fn save_label_tracks_the_initial_snapshot_and_recent_manual_save() {
        let now = Instant::now();
        let expires_at = now + Duration::from_millis(2500);
        let feedback = Some((4, expires_at));
        assert_eq!(save_label_key(2, true, None, 4, expires_at), "app.save.saved");
        assert_eq!(save_label_key(0, true, None, 4, now), "app.save.save");
        assert_eq!(save_label_key(2, false, None, 4, now), "app.save.save");
        assert_eq!(save_label_key(2, false, feedback, 4, now), "app.save.saved");
        assert_eq!(save_label_key(2, false, feedback, 4, expires_at), "app.save.save");
        assert_eq!(save_label_key(2, false, feedback, 5, now), "app.save.save");
        assert_eq!(save_label_key(1, false, feedback, 4, now), "app.save.saving");
    }
}

impl Render for Header {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        // GPUI's blur event is gated by window activation. Reconcile local
        // focus too, including a Tab walk in a window that stays inactive.
        if self.editing && !self.title_input.read(cx).has_selection_focus(window, cx) {
            self.commit_title(cx);
        }
        #[cfg(feature = "ui-tests")]
        self.pill_labels.borrow_mut().clear();
        if self.monitor_status_focus.is_focused(window) && !self.action_enabled("header-monitor-status") {
            self.controls["header-settings"].focus(window,cx);
            cx.notify();
        }
        let available = window.viewport_size().width
            - px(if cfg!(any(target_os = "windows", target_os = "linux")) {
                134.
            } else {
                0.
            });
        let compact = available
            <= px(if cfg!(any(target_os = "windows", target_os = "linux")) {
                1200.
            } else {
                1100.
            });
        let tight = window.viewport_size().width <= px(1000.);
        let compact_song = self.loaded && window.viewport_size().width <= px(1320.);
        let icon_only = compact || compact_song;
        let compact_badge = if self.loaded { window.viewport_size().width <= px(1100.) } else { compact };
        let reveal_title_caret = self.editing && std::mem::take(&mut self.reveal_title_caret);
        let catalog = self.catalog;
        let engine_ready = crate::integration::fixture_mode() || self.engine_ready;
        let show_engine_label = !engine_ready || !tight;
        let engine_color = if engine_ready { 0x58d68a } else if self.engine_checked { ACCENT } else { FAINT };
        let engine_pulsing = self.engine_checked && !engine_ready && !cx.reduce_motion();
        self.pulse_engine_dot(engine_pulsing && !self.overlay_open && window.is_visible(), window, cx);
        let engine_dot_opacity = if engine_pulsing {
            let phase = (self.engine_setup_started.elapsed().as_secs_f32() / 1.6).fract();
            1. - 0.55 * crate::shell_motion::cubic_bezier(1. - (2. * phase - 1.).abs(), [0.42, 0., 0.58, 1.])
        } else {
            1.
        };
        let engine_label = t(if engine_ready {
            "app.engine.ready"
        } else if self.engine_checked {
            "app.engine.setup"
        } else {
            "app.engine.checking"
        });
        // Blink rounds this bundled face's hhea ascent/descent (930/-270,
        // UPEM1000) in device-scaled layout units before normal line spacing.
        // Align the two actual font baselines rather than custom box bottoms.
        let dpr = window.scale_factor();
        let metrics = |size: f32| {
            (
                (size * 0.93 * dpr).round() / dpr,
                (size * 0.27 * dpr).round() / dpr,
            )
        };
        let (logo_ascent, logo_descent) = metrics(17.);
        let (version_ascent, version_descent) = metrics(10.5);
        let logo_line = logo_ascent + logo_descent;
        let version_line = version_ascent + version_descent;
        let version_top = logo_ascent - version_ascent;
        div()
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .items_center()
            .gap(px(if tight { 4. } else if compact { 8. } else { 14. }))
            .font_family("SingZ Display 400")
            .font_weight(FontWeight::NORMAL)
            .text_color(rgb(TEXT))
            .child(
                div()
                    .flex()
                    .items_start()
                    .flex_shrink_0()
                    .text_size(px(17.))
                    .line_height(px(logo_line))
                    .font_family("SingZ Display 800")
                    .child(singz_uikit::tracked_label("Sing", 0.02))
                    .child(
                        div()
                            .ml(px(1.))
                            .italic()
                            .text_color(rgb(ACCENT))
                            // GPUI selects our upright static face for Italic.
                            // Keep CSS's unchanged advance, but draw its exact
                            // bundled Z outline with Chromium's -.25 skew.
                            .relative()
                            .w(px(10.132))
                            .h(px(logo_line))
                            .child(
                                svg()
                                    .path("header-logo-z")
                                    .absolute()
                                    .left_0()
                                    .top_0()
                                    .w(px(13.))
                                    .h(px(20.5))
                                    .text_color(rgb(ACCENT)),
                            ),
                    )
                    .child(
                        with_tooltip(self.guides.track(text_link("header-version", ""),"version")
                            .aria_label(format!("{} {}", crate::i18n::t("app.whatsNew.title"), if self.review_fixture {"dev"} else {crate::release_highlights::CURRENT_VERSION}))
                            .ml(px(7.))
                            .mt(px(version_top))
                            .text_size(px(10.5))
                            .line_height(px(version_line))
                            .font_family("SingZ Display 500")
                            .text_color(rgb(FAINT))
                            .child(singz_uikit::tracked_label(if self.review_fixture {"dev"} else {crate::release_highlights::CURRENT_VERSION}, 0.04))
                            .when(true,|d|self.action_control("header-version",d,HeaderEvent::WhatsNew,cx)), t("app.whatsNew.title")),
                    ),
            )
            .child(
                segmented_nav().id("header-sections")
                    .role(gpui_kit::accesskit::Role::Navigation)
                    .aria_label(t("app.titlebar.sections"))
                    .child(
                        segmented_tab("header-songs", t("app.titlebar.songs"), !self.training)
                            .when(true,|d|self.guides.track(d,"songs"))
                            .when(true,|d|self.action_control("header-songs",d,HeaderEvent::Songs,cx)),
                    )
                    .child(
                        segmented_tab("header-training", t("app.titlebar.training"), self.training)
                            .when(true, |d| self.guides.track(d, "training"))
                            .when(true,|d|self.action_control("header-training",d,HeaderEvent::Training,cx)),
                    ),
            )
            .when(self.loaded && !self.training, |d| {
                d.child(
                    with_tooltip(
                        self.button("header-catalog", "", HeaderEvent::Catalog, cx)
                            .aria_label(t("app.titlebar.catalog"))
                            .aria_toggled(if catalog { gpui_kit::accesskit::Toggled::True } else { gpui_kit::accesskit::Toggled::False }),
                        t(if catalog { "app.titlebar.catalogBack" } else { "app.titlebar.catalogBrowse" }),
                    )
                        .when(true, |d| self.guides.track(d, "catalog"))
                        .ml(px(-4.))
                        .gap(px(7.))
                        .text_color(rgb(if catalog { ACCENT } else { TEXT }))
                        .when(catalog, |s| {
                            s.bg(rgba(0xffa02821)).border_color(rgba(0xffa0288c))
                        })
                        .child(svg().path("header-catalog").size(px(12.)).text_color(
                            rgb(if catalog { ACCENT } else { TEXT }).alpha(if catalog {
                                1.
                            } else {
                                0.75
                            }),
                        ))
                        .when(!icon_only, |s| {
                            s.child(singz_uikit::tracked_label(t("app.titlebar.catalog"), 0.01))
                        }),
                )
            })
            .when(crate::downloads_view::show_entries(), |d| {
                d.child(self.downloads_button(icon_only, compact_badge, tight, cx))
            })
            .when_some(self.update.clone(), |d, chip| {
                let (control, hint) = match chip {
                    UpdateChip::Ready => (
                        self.action_control(
                            "header-update",
                            singz_uikit::training_primary("header-update", t("app.update.restart"))
                                .h(px(28.)).px(px(12.)).py(px(6.)).rounded_full()
                                .text_size(px(12.)).line_height(px(14.)).ml(px(4.)).flex_shrink_0(),
                            HeaderEvent::Update,
                            cx,
                        ),
                        t("app.update.restartTitle"),
                    ),
                    UpdateChip::Available(version) => (
                        self.right_button(
                            "header-update",
                            crate::i18n::tv("app.update.get", &[("version", version)]),
                            HeaderEvent::Update,
                            tight,
                            cx,
                        ).ml(px(4.)),
                        t("app.update.availableTitle"),
                    ),
                    UpdateChip::Downloading(percent) => (
                        status_chip("header-update-progress", "")
                            .role(gpui_kit::accesskit::Role::Status)
                            .ml(px(4.))
                            .flex_none()
                            .child(div().size(px(7.)).flex_none().rounded_full().bg(rgb(FAINT)))
                            .child(singz_uikit::tracked_label(
                                crate::i18n::tv("app.update.downloading", &[("percent", percent.to_string())]), 0.02,
                            )),
                        t("app.update.downloadingTitle"),
                    ),
                };
                d.child(with_tooltip(control.aria_label(hint.clone()), hint))
            })
            .when(self.loaded, |d| {
                d.child(
                    div()
                        .flex_1()
                        .min_w_0()
                        // Keep room for the pencil and its gap when the title
                        // has yielded its space to the checking engine chip.
                        .when(!self.editing && self.rename_enabled, |title| title.min_w(px(26.)))
                        .when(self.editing && self.voice_monitor.is_none(), |title| title.min_w(px(96.)))
                        .overflow_hidden()
                        .flex()
                        .items_center()
                        .justify_center()
                        .gap(px(6.))
                        .text_color(rgb(DIM))
                        .text_size(px(13.))
                        .font_family("SingZ Display 500")
                        .when(self.editing, |d| {
                            d.child(
                                div()
                                    .id("header-title-editor")
                                    .w_full()
                                    .max_w(px(360_f32.min(f32::from(window.viewport_size().width) * 0.4)))
                                    .min_w_0()
                                    .on_mouse_down_out(
                                        cx.listener(|s, _, window, cx| {
                                            if !crate::text_context_menu::owns_edit_focus(s.title_input.read(cx), window, cx) {
                                                s.commit_title(cx);
                                            }
                                        }),
                                    )
                                    .on_key_down(cx.listener(|s, e: &KeyDownEvent, _, cx| {
                                        if e.keystroke.key == "escape" {
                                            s.editing = false;
                                            cx.emit(HeaderEvent::TitleClosed);
                                            cx.notify();
                                            cx.stop_propagation();
                                        }
                                    }))
                                    .child(singz_uikit::title_input(
                                        &self.title_input,
                                        f32::from(window.viewport_size().width),
                                    ).accessibility_id("header-title").aria_label(self.rename_label()).w_full().border_color(rgb(ACCENT)))
                                    .when(reveal_title_caret, |editor| {
                                        let header = cx.weak_entity();
                                        editor.relative().child(canvas(move |_, window, _| {
                                            window.on_next_frame(move |window, cx| {
                                                let _ = header.update(cx, |header, cx| {
                                                    if header.editing && header.title_input_focused(window, cx) {
                                                        header.title_input.update(cx, |input, cx| {
                                                            if input.cursor() == input.value().len() {
                                                                let end = input.cursor_position();
                                                                input.set_cursor_position(end, window, cx);
                                                            }
                                                        });
                                                    }
                                                });
                                            });
                                        }, |_, (), _, _| {}).absolute().inset_0())
                                    })
                                    .when(cfg!(feature = "ui-tests"), |editor| {
                                        self.guides.track(editor, "title-editor")
                                    }),
                            )
                        })
                        .when(!self.editing, |d| {
                            d.child(div().truncate().min_w_0().child(self.title.clone()))
                                .child(self.rename_button(cx))
                        }),
                )
            })
            .child(
                div()
                    .ml_auto()
                    .flex()
                    .items_center()
                    .gap(px(if tight { 3. } else if compact { 6. } else { 10. }))
                    .flex_shrink_0()
                    .when(show_engine_label || compact, |right| right.min_w_0().flex_shrink_1())
                    .when(
                        crate::integration::fixture_mode() || self.review_fixture,
                        |right| {
                            let status_label = if crate::integration::fixture_mode() {
                                "Audio route needs attention"
                            } else if self.native_audio_ready {
                                self.output_label.as_str()
                            } else {
                                "Audio not opened"
                            };
                            right.child(
                                persistent_monitor_status(
                                    "header-monitor",
                                    status_label,
                                    crate::integration::fixture_mode(),
                                )
                                .a11y_button(status_label)
                                .when(true,|d|self.action_control("header-monitor-status",d,HeaderEvent::Settings,cx)),
                            )
                        },
                    )
                    .when_some(self.voice_monitor.clone(), |right, (label, delay)| {
                        let color: Hsla = rgb(0x5be3b0).into();
                        let name = match &delay { Some(delay) => format!("{label}. {delay}"), None => label.clone() };
                        let pill = div().id("header-voice-monitor").h(px(26.)).flex_shrink_0().flex().gap(px(6.))
                            .items_center().px(px(10.)).rounded_full().border_1().border_color(color.alpha(0.55))
                            .bg(color.alpha(0.12)).hover(|s| s.bg(color.alpha(0.22))).text_color(color)
                            .child(crate::voice_takes_ui::lane_ui::icon("voice-speaker", color).size(px(14.)))
                            .children(delay.map(|delay| div().font_family("SingZ Mono 600").text_size(px(11.)).child(delay)))
                            .a11y_button(name);
                        right.child(self.guides.track(
                            crate::voice_takes_ui::lane_ui::hint(
                                self.action_control("header-voice-monitor", pill, HeaderEvent::StopVoiceMonitor, cx),
                                label,
                            ),
                            "voice-monitor",
                        ))
                    })
                    .when(self.loaded, |d| {
                        d.child(
                            with_tooltip(self.right_button(
                                "header-save",
                                self.save_label(),
                                HeaderEvent::Save,
                                tight,
                                cx,
                            ), t(if self.saved_project { "app.save.tooltipProject" } else { "app.save.tooltipLibrary" }))
                            .when(self.saved_project && self.dirty && self.save_status == 0, |button| {
                                let label = t("app.save.unsavedTitle");
                                button.child(with_tooltip(
                                    crate::a11y::text_region("header-save-dirty", label.clone())
                                        .ml(px(7.)).flex_shrink_0().size(px(6.))
                                        .rounded_full().bg(rgb(ACCENT))
                                        .shadow(vec![singz_uikit::glow(ACCENT, 0.7, 7.)]),
                                    label,
                                ))
                            })
                            .when(true, |button| {
                                self.guides.track_box(button, "save", [1.; 4])
                            }),
                        )
                    })
                    .when(
                        self.loaded && (self.review_fixture || self.import_available),
                        |d| {
                            d.child(
                                with_tooltip(self.right_button(
                                    "header-import",
                                    t("app.library.add"),
                                    HeaderEvent::AddToLibrary,
                                    tight,
                                    cx,
                                ), t("app.library.addTooltip"))
                                .when(true, |button| {
                                    self.guides.track_box(button, "import", [1.; 4])
                                }),
                            )
                        },
                    )
                    .when(self.loaded && !self.catalog, |d| {
                        d.child(
                            self.right_button(
                                "header-projects",
                                t("app.library.open"),
                                HeaderEvent::Projects,
                                tight,
                                cx,
                            )
                            .when(true, |button| {
                                self.guides.track_box(button, "projects", [1.; 4])
                            }),
                        )
                    })
                    .child(with_tooltip(self.right_button(
                        "header-log",
                        t("app.titlebar.log"),
                        HeaderEvent::Log,
                        tight,
                        cx,
                    ), t("app.titlebar.logTooltip")).when(true,|d|self.guides.track_box(d,"log",[1.;4])))
                    .child(
                        status_chip("header-engine", "")
                            .aria_label(engine_label.clone())
                            .when(true, |d| self.guides.track_box(d,"engine",[1.;4]))
                            .flex_none()
                            .when(!show_engine_label, |chip| chip.gap_0())
                            // 7 px dot and gap, 11 px padding and 1 px border on each side.
                            .when(show_engine_label, |chip| chip.min_w(px(38.)).flex_shrink_1())
                            .when_some(self.engine_command.as_ref().filter(|_| self.engine_ready), |chip, (command, key)| {
                                let command = key.map_or_else(|| command.clone(), crate::i18n::t);
                                with_tooltip(chip, crate::i18n::tv("app.engine.manageTitle", &[("command", command)]))
                            })
                            .child(
                                div()
                                    .size(px(7.))
                                    .flex_none()
                                    .rounded_full()
                                    .bg(rgb(engine_color))
                                    .opacity(engine_dot_opacity)
                                    .when(engine_ready || self.engine_checked, |dot| {
                                        dot.shadow(vec![glow(engine_color, 0.7, 8.)])
                                    }),
                            )
                            .when(show_engine_label, |d| {
                                d.child(
                                    div()
                                        .min_w_0()
                                        .when(compact, |label| label.truncate())
                                        .when(!compact, |label| label.whitespace_nowrap().overflow_hidden())
                                        .child(singz_uikit::tracked_label(engine_label, 0.02)),
                                )
                            })
                            .when(engine_ready || self.engine_checked, |d|self.action_control("header-engine",d,HeaderEvent::Engine,cx))
                            .when(!engine_ready && !self.engine_checked, |d|d.role(gpui_kit::accesskit::Role::Status)),
                    )
                    .child(
                        self.button("header-language", "", HeaderEvent::Language, cx)
                            .aria_label(crate::i18n::t("lang.label"))
                            .px(px(8.))
                            .when(true,|d|self.guides.track_box(d,"language",[1.;4]))
                            .child(singz_uikit::language_header_flag(crate::i18n::current().as_str())),
                    )
                    .child(with_tooltip(self.right_button(
                        "header-help",
                        "?",
                        HeaderEvent::Help,
                        tight,
                        cx,
                    ).aria_label(t("quickStart.title")).when(true,|d|self.guides.track_box(d,"help",[1.;4])), t("quickStart.title")))
                    .child(
                        with_tooltip(self.button("header-settings", "", HeaderEvent::Settings, cx)
                            .aria_label(crate::i18n::t("app.titlebar.settings"))
                            .when(true, |d| self.guides.track_box(d, "settings", [1.; 4]))
                            .px(px(8.))
                            .child(
                                svg()
                                    .path("header-gear")
                                    .size(px(13.))
                                    .text_color(rgb(TEXT)),
                            ), t("app.titlebar.settings")),
                    ),
            )
    }
}
