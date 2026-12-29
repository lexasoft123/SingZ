//! GPUI downloads route and dialog contents. Worker messages carry snapshots;
//! an unchanged poll never invalidates the view.
#[cfg(all(feature = "ui-tests", target_os = "macos"))]
#[path = "../ui_tests/downloads_e2e.rs"]
pub(crate) mod e2e;
#[path = "downloads_host.rs"]
mod host;
pub(crate) use host::available;
#[path = "downloads_import.rs"]
mod imports;

use crate::{
    a11y::{self, DialogSurface},
    i18n::{self, t, tv},
};
use downloads_core::flow::{
    Action, Format, Issue, Page, SearchKind, Selection, SongStage, State, VISIBLE_MATCHES,
    already_queued,
};
use downloads_core::site::Cancellation;
use downloads_core::{Download, DownloadState, Queue, ReadyFile};
use gpui_kit::{
    accesskit::Role,
    component::input::{InputEvent, InputState},
    prelude::*,
    *,
};
use host::{Request, Update};
use singz_uikit as ui;
use std::{cell::{Cell, RefCell}, collections::BTreeMap, path::PathBuf, rc::Rc, sync::mpsc, time::Duration};
use ui::tokens::{
    ACCENT, ACCENT_DEEP, ACCENT_INK, ACCENT_LIFT, BG, DIM, DISPLAY_400, DISPLAY_600, DISPLAY_700,
    FOCUS_RING, LINE, TEXT,
};

actions!(singz_downloads, [NextFocus, PreviousFocus]);

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Badge {
    #[default]
    Idle,
    Active {
        name: String,
        percent: u8,
    },
    Finishing(String),
    Paused,
    Ready(usize),
    Attention,
}

impl Badge {
    pub fn from_queue(queue: &Queue, finishing: Option<&str>) -> Self {
        let pending: Vec<_> = queue
            .downloads
            .iter()
            .filter(|job| !matches!(job.state, DownloadState::Complete | DownloadState::Error))
            .collect();
        let active = pending.iter().find(|job| host::transferring(job.state));
        if !pending.is_empty()
            && (queue.paused
                || (active.is_none()
                    && pending.iter().any(|job| job.state == DownloadState::Paused)))
        {
            return Self::Paused;
        }
        if let Some(job) = active.copied().or_else(|| pending.first().copied()) {
            if job.state == DownloadState::Verifying || finishing == Some(job.name.as_str()) {
                return Self::Finishing(job.name.clone());
            }
            return Self::Active {
                name: job.name.clone(),
                percent: percent(job),
            };
        }
        if queue
            .downloads
            .iter()
            .any(|job| job.state == DownloadState::Error)
        {
            return Self::Attention;
        }
        if queue.downloads.is_empty() {
            Self::Idle
        } else {
            Self::Ready(queue.downloads.len())
        }
    }

    pub fn text(&self) -> String {
        match self {
            Self::Idle => t("app.titlebar.getSongsTitle"),
            Self::Active { name, percent } => tv(
                "app.titlebar.downloadingTitle",
                &[("name", name.clone()), ("percent", percent.to_string())],
            ),
            Self::Finishing(name) => ending(name),
            Self::Paused => t("app.titlebar.downloadsPausedTitle"),
            Self::Ready(n) => tv("app.titlebar.downloadsReadyTitle", &[("n", n.to_string())]),
            Self::Attention => t("app.titlebar.downloadsAttentionTitle"),
        }
    }
}

pub enum Event {
    Close,
    PreparingOpen,
    Open(ReadyFile),
    Finished(String),
    BadgeChanged(Badge),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Field {
    Artist,
    Title,
    Query,
    Filter,
}
impl Field {
    const ALL: [Self; 4] = [Self::Artist, Self::Title, Self::Query, Self::Filter];
    fn id(self) -> &'static str {
        match self {
            Self::Artist => "downloads-artist",
            Self::Title => "downloads-title",
            Self::Query => "downloads-query",
            Self::Filter => "downloads-file-filter",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Artist => "song.artistLabel",
            Self::Title => "song.titleLabel",
            Self::Query => "release.queryRelease",
            Self::Filter => "release.filterLabel",
        }
    }
    fn placeholder(self) -> &'static str {
        match self {
            Self::Artist => "song.artistPlaceholder",
            Self::Title => "song.titlePlaceholder",
            _ => self.label(),
        }
    }
    fn limit(self) -> usize {
        if self == Self::Artist { 195 } else { 200 }
    }
}

#[derive(Clone)]
enum ButtonAction {
    Close,
    Stop,
    Flow(Action),
}

struct Pending {
    id: u64,
    cancel: Cancellation,
    imports: bool,
    song_search: bool,
}

enum OpeningFocus {
    Initial,
    AwaitingReply,
}

pub struct DownloadsView {
    config: PathBuf,
    worker: Option<mpsc::Sender<Request>>,
    open: bool,
    state: State,
    pending: Option<Pending>,
    serial: u64,
    active_poll: Option<u64>,
    finishing: Option<String>,
    badge: Badge,
    scope: FocusHandle,
    bindings: BTreeMap<String, FocusHandle>,
    tab_order: Vec<FocusHandle>,
    tab_bounds: Rc<RefCell<Vec<Option<Bounds<Pixels>>>>>,
    focus_requested: bool,
    restore_song_form: bool,
    restore_action_focus: Option<(FocusHandle, Point<Pixels>)>,
    opening: Option<OpeningFocus>,
    opener: Option<FocusHandle>,
    inputs: [Entity<InputState>; 4],
    locale: i18n::Locale,
    clear_filter: bool,
    clear_inputs: bool,
    scroll: ScrollHandle,
    reveal_focused: Rc<Cell<bool>>,
    entrance: crate::settings::DialogEntrance,
    _input_subscriptions: Vec<Subscription>,
}

impl EventEmitter<Event> for DownloadsView {}

pub(crate) fn show_entries() -> bool {
    #[cfg(feature = "ui-tests")]
    {
        // These shell fixtures exercise the presentation even with no native
        // downloads processes staged beside the test player.
        if [
            "SINGZ_GPUI_ACCESSIBILITY_TEST",
            "SINGZ_GPUI_ACCESSIBILITY_ROUTES_TEST",
            "SINGZ_GPUI_SHELL_PARITY_TEST",
            "SINGZ_GPUI_LOCALE_TEST",
        ].iter().any(|name| std::env::var_os(name).is_some()) {
            return true;
        }
    }
    available()
}

impl DownloadsView {
    pub fn new(config: PathBuf, window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.bind_keys([
            KeyBinding::new("tab", NextFocus, Some("SingZDownloads")),
            KeyBinding::new("shift-tab", PreviousFocus, Some("SingZDownloads")),
        ]);
        let inputs = Field::ALL.map(|field| {
            cx.new(|cx| InputState::new(window, cx).placeholder(copy(field.placeholder())))
        });
        let subscriptions = Field::ALL
            .into_iter()
            .zip(&inputs)
            .map(|(field, input)| {
                cx.subscribe_in(
                    input,
                    window,
                    move |this, input, event, window, cx| match event {
                        InputEvent::Change => {
                            let value = input.read(cx).value();
                            if value.encode_utf16().count() > field.limit() {
                                let mut len = 0;
                                let value: String = value
                                    .chars()
                                    .take_while(|ch| {
                                        len += ch.len_utf16();
                                        len <= field.limit()
                                    })
                                    .collect();
                                input.update(cx, |input, cx| input.set_value(value, window, cx));
                            }
                            cx.notify();
                        }
                        InputEvent::PressEnter { .. } if !this.busy() => this.submit(field, window, cx),
                        _ => {}
                    },
                )
            })
            .collect();
        Self {
            config,
            worker: None,
            open: false,
            state: State::default(),
            pending: None,
            serial: 0,
            active_poll: None,
            finishing: None,
            badge: Badge::Idle,
            scope: cx.focus_handle(),
            bindings: BTreeMap::new(),
            tab_order: Vec::new(),
            tab_bounds: Default::default(),
            focus_requested: false,
            restore_song_form: false,
            restore_action_focus: None,
            opening: None,
            opener: None,
            inputs,
            locale: i18n::current(),
            clear_filter: false,
            clear_inputs: false,
            scroll: ScrollHandle::new(),
            reveal_focused: Default::default(),
            entrance: crate::settings::DialogEntrance::new(),
            _input_subscriptions: subscriptions,
        }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }
    pub fn focus_inside(&self, window: &Window, cx: &App) -> bool {
        self.scope.contains_focused(window, cx)
    }
    pub fn request_default_focus(&mut self, cx: &mut Context<Self>) {
        self.focus_requested = true;
        cx.notify();
    }
    pub fn badge(&self) -> &Badge {
        &self.badge
    }

    pub fn schedule_probe(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(2500))
                .await;
            let _ = this.update(cx, |this, cx| this.send(Request::Probe, cx));
        })
        .detach();
    }

    pub fn open(&mut self, downloads: bool, window: &Window, cx: &mut Context<Self>) {
        if self.open {
            return;
        }
        self.open = true;
        self.entrance = crate::settings::DialogEntrance::new();
        self.opener = window.focused(cx);
        self.focus_requested = true;
        self.opening = Some(OpeningFocus::Initial);
        self.restore_song_form = false;
        self.restore_action_focus = None;
        self.clear_inputs = true;
        self.reveal_focused.set(false);
        self.state = State {
            queue: std::mem::take(&mut self.state.queue),
            connected: self.state.connected,
            restarted: self.state.restarted,
            page: if downloads { Page::Downloads } else { Page::Search },
            ..State::default()
        };
        self.scroll.set_offset(point(px(0.), px(0.)));
        let (id, cancel) = self.start(false, false);
        self.send(
            Request::Open {
                id,
                downloads,
                cancel,
            },
            cx,
        );
        cx.notify();
    }

    pub fn dismiss(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.open || self.pending.as_ref().is_some_and(|pending| pending.imports) {
            return;
        }
        self.cancel();
        self.open = false;
        self.pending = None;
        self.send(Request::Close, cx);
        if let Some(focus) = self.opener.take() {
            focus.focus(window, cx);
        }
        cx.notify();
    }

    pub fn cancel(&self) {
        if let Some(pending) = &self.pending {
            pending.cancel.cancel();
        }
    }

    pub fn shutdown(&mut self) {
        self.cancel();
        self.worker.take();
    }

    fn busy(&self) -> bool {
        self.pending.is_some()
    }
    fn available(&self) -> bool {
        !matches!(
            self.state.error.as_ref().map(|error| error.key),
            Some("unsupported" | "engineMissing" | "handover")
        )
    }

    fn start(&mut self, imports: bool, song_search: bool) -> (u64, Cancellation) {
        self.serial += 1;
        let cancel = Cancellation::default();
        self.pending = Some(Pending {
            id: self.serial,
            cancel: cancel.clone(),
            imports,
            song_search,
        });
        (self.serial, cancel)
    }

    fn send(&mut self, request: Request, cx: &mut Context<Self>) {
        if self.worker.is_none() {
            let (sender, events) = async_channel::unbounded();
            self.worker = host::spawn(self.config.clone(), sender).ok();
            if self.worker.is_some() {
                cx.spawn(async move |this, cx| {
                    while let Ok(update) = events.recv().await {
                        if this
                            .update(cx, |view, cx| view.update_from_host(update, cx))
                            .is_err()
                        {
                            break;
                        }
                    }
                })
                .detach();
            }
        }
        if self
            .worker
            .as_ref()
            .is_none_or(|worker| worker.send(request).is_err())
            && self.open
        {
            self.pending = None;
            self.state.error = Some(Issue {
                key: "engineMissing",
                detail: String::new(),
            });
            cx.notify();
        }
    }

    fn perform(&mut self, action: Action, cx: &mut Context<Self>) {
        if !self.open || self.busy() || !self.available() {
            return;
        }
        let imports = matches!(action, Action::Open(_));
        if imports {
            cx.emit(Event::PreparingOpen);
        }
        let search = matches!(action, Action::SongSearch { .. } | Action::MoreSongs);
        if matches!(action, Action::Choose(_)) {
            self.clear_filter = true;
        }
        let (id, cancel) = self.start(imports, search);
        self.state.error = None;
        self.send(Request::Action { id, action, cancel }, cx);
        cx.notify();
    }

    fn update_from_host(&mut self, update: Update, cx: &mut Context<Self>) {
        match update {
            Update::Progress(id, state) if self.is_pending(id) => self.update_state(state, cx),
            Update::ActionDone(id, state, file) => {
                if self.is_pending(id) {
                    self.pending = None;
                    self.update_state(state, cx);
                    if let Some(file) = file {
                        cx.emit(Event::Open(file));
                    }
                    cx.notify();
                } else {
                    self.update_queue(state, cx);
                }
            }
            Update::PollStarted(id, name) => {
                self.active_poll = Some(id);
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_secs(2)).await;
                    let _ = this.update(cx, |view, cx| {
                        if view.active_poll == Some(id) {
                            view.finishing = Some(name);
                            view.update_badge(cx);
                            if view.open {
                                cx.notify();
                            }
                        }
                    });
                })
                .detach();
            }
            Update::PollDone(id, state) => {
                if self.active_poll == Some(id) {
                    self.active_poll = None;
                }
                let ending = self.finishing.take().is_some();
                self.update_queue(state, cx);
                if ending && self.open {
                    cx.notify();
                }
            }
            _ => {}
        }
    }

    fn is_pending(&self, id: u64) -> bool {
        self.open
            && self
                .pending
                .as_ref()
                .is_some_and(|pending| pending.id == id)
    }

    fn update_state(&mut self, state: State, cx: &mut Context<Self>) {
        let changed_page = self.state.page != state.page || self.state.kind != state.kind;
        self.update_queue(state.clone(), cx);
        if changed_page {
            self.request_default_focus(cx);
        }
        if self.state != state {
            self.state = state;
            cx.notify();
        }
    }

    fn update_queue(&mut self, state: State, cx: &mut Context<Self>) {
        if self.state.queue != state.queue {
            if !self.open {
                for job in &state.queue.downloads {
                    if job.state == DownloadState::Complete
                        && self.state.queue.downloads.iter().any(|old| {
                            old.index == job.index
                                && old.release == job.release
                                && old.state != DownloadState::Complete
                        })
                    {
                        cx.emit(Event::Finished(job.name.clone()));
                    }
                }
            }
            self.state.queue = state.queue;
            if self.open {
                cx.notify();
            }
        }
        if self.state.restarted != state.restarted {
            self.state.restarted = state.restarted;
            if self.open {
                cx.notify();
            }
        }
        if self.open && !self.busy() && state.error.is_some() && self.state.error != state.error {
            self.state.error = state.error;
            cx.notify();
        }
        self.update_badge(cx);
    }

    fn update_badge(&mut self, cx: &mut Context<Self>) {
        let badge = Badge::from_queue(&self.state.queue, self.finishing.as_deref());
        if badge != self.badge {
            self.badge = badge.clone();
            cx.emit(Event::BadgeChanged(badge));
        }
    }

    fn value(&self, field: Field, cx: &App) -> String {
        self.inputs[field as usize].read(cx).value().to_string()
    }

    fn submit(&mut self, field: Field, window: &mut Window, cx: &mut Context<Self>) {
        match field {
            Field::Artist | Field::Title => {
                let artist = self.value(Field::Artist, cx);
                let title = self.value(Field::Title, cx);
                if !artist.trim().is_empty() && !title.trim().is_empty() {
                    self.perform(Action::SongSearch { artist, title }, cx);
                    // Even a reply before the first busy frame must restore
                    // the form's default focus. Tab may still leave the scope
                    // for an enabled control before the reply.
                    if self.busy() {
                        self.restore_song_form = true;
                        self.scope.focus(window, cx);
                    }
                }
            }
            Field::Query => {
                let query = self.value(Field::Query, cx);
                if !query.trim().is_empty() {
                    self.perform(Action::ReleaseSearch(query), cx);
                }
            }
            Field::Filter => {}
        }
    }

    fn activate(&mut self, action: ButtonAction, cx: &mut Context<Self>) {
        match action {
            ButtonAction::Close => {
                if !self.pending.as_ref().is_some_and(|pending| pending.imports) {
                    cx.emit(Event::Close);
                }
            }
            ButtonAction::Stop => {
                self.cancel();
                cx.notify();
            }
            ButtonAction::Flow(action) => self.perform(action, cx),
        }
    }

    /// The key is a character for the focused field, not a command. Option types characters on a Mac
    /// ("@" on many layouts), and AltGr reports Control and Alt.
    pub fn takes_text(&self, event: &KeyDownEvent, window: &Window, cx: &App) -> bool {
        let keys = &event.keystroke.modifiers;
        event.keystroke.key_char.is_some()
            && !keys.platform
            && (keys.alt || !keys.control)
            && self.inputs.iter().any(|input| input.read(cx).focus_handle(cx).is_focused(window))
    }

    fn input(&mut self, field: Field, cx: &mut Context<Self>) -> Div {
        let state = self.inputs[field as usize].clone();
        let song = matches!(field, Field::Artist | Field::Title);
        let disabled = song && self.busy();
        let focus = state.read(cx).focus_handle(cx);
        let tab = (!disabled).then(|| self.track_tab(focus.clone()));
        let input = ui::search_input(&state)
            .id(field.id())
            .accessibility_id(field.id())
            .aria_label(copy(field.label()))
            .disabled(disabled)
            .rounded(px(if song { 12. } else { 10. }))
            .bg(rgb(BG))
            .border_color(rgba(LINE));
        div().relative()
            .child(Styled::h(input, px(if song { 42. } else { 43. })))
            .child(self.focus_reveal(focus, px(8.), tab))
    }

    fn button(
        &mut self,
        id: impl Into<String>,
        label: String,
        action: ButtonAction,
        enabled: bool,
        primary: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = id.into();
        let focus = self
            .bindings
            .entry(id.clone())
            .or_insert_with(|| cx.focus_handle())
            .clone();
        let height = match id.as_str() {
            "downloads-find-song" => 42.,
            "downloads-search-releases" => 43.,
            "downloads-expired-sign-in" | "downloads-open-check" | "downloads-view-queue" => 28.,
            _ => 34.,
        };
        let disabled_find = id == "downloads-find-song" && !enabled;
        let reveal_bottom = if id.starts_with("downloads-open-") || id.starts_with("downloads-remove-") {
            // Reveal through the card, queue section and dialog bottom padding.
            px(87.)
        } else {
            px(8.)
        };
        let visible = if primary {
            a11y::button(ui::training_primary(id, label.clone()), label)
                .px_4()
        } else if height == 28. {
            ui::small_ghost_pill(id, label)
        } else {
            ui::ghost_pill(id, label)
        }.h(px(height));
        let visible = ui::disabled_control(visible, enabled).flex_shrink_0();
        self.bind_button(visible, focus, action, enabled, reveal_bottom, cx)
            .when(disabled_find, |button| {
                // Electron applies opacity to the flattened button. Composite
                // the ink and gradient separately over the dialog surface.
                let composite = |color| rgb(BG).blend(rgb(color).alpha(0.45));
                button
                    .opacity(1.)
                    .text_color(composite(ACCENT_INK))
                    .bg(linear_gradient(
                        180.,
                        linear_color_stop(composite(ACCENT_LIFT), 0.),
                        linear_color_stop(composite(ACCENT_DEEP), 1.),
                    ))
                    .shadow(vec![
                        BoxShadow {
                            color: rgb(0xffffff).alpha(0.25 * 0.45).into(),
                            ..ui::rim()
                        },
                        BoxShadow {
                            offset: point(px(0.), px(6.)),
                            ..ui::glow(0xff9628, 0.28 * 0.45, 22.)
                        },
                    ])
            })
    }

    fn bind_button(
        &mut self,
        control: Stateful<Div>,
        focus: FocusHandle,
        action: ButtonAction,
        enabled: bool,
        reveal_bottom: Pixels,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        if !enabled {
            return control.opacity(0.5).cursor_default();
        }
        let tab = self.track_tab(focus.clone());
        let reveal = self.focus_reveal(focus.clone(), reveal_bottom, Some(tab));
        let action_focus = focus.clone();
        let view = cx.weak_entity();
        ui::settings_control_with_focus(control.relative().child(reveal), focus, true, move |window, cx| {
            let _ = view.update(cx, |view, cx| {
                let serial = view.serial;
                view.activate(action.clone(), cx);
                if view.serial != serial && view.busy() && action_focus.is_focused(window) {
                    view.restore_action_focus = Some((action_focus.clone(), view.scroll.offset()));
                    view.scope.focus(window, cx);
                }
                cx.stop_propagation();
            });
        })
    }

    fn flow_button(
        &mut self,
        id: impl Into<String>,
        label: &str,
        action: Action,
        enabled: bool,
        primary: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        self.button(
            id,
            copy(label),
            ButtonAction::Flow(action),
            enabled && !self.busy() && self.available(),
            primary,
            cx,
        )
    }

    fn track_tab(&mut self, focus: FocusHandle) -> usize {
        let index = self.tab_order.len();
        self.tab_order.push(focus);
        self.tab_bounds.borrow_mut().push(None);
        index
    }

    fn cycle_focus(&mut self, reverse: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.restore_action_focus = None;
        let count = self.tab_order.len();
        if count == 0 {
            self.scope.focus(window, cx);
            return;
        }
        let current = self
            .tab_order
            .iter()
            .position(|entry| entry.is_focused(window));
        let next = match (current, reverse) {
            (Some(current), true) => (current + count - 1) % count,
            (Some(current), false) => (current + 1) % count,
            (None, _) if self.scope.is_focused(window) && !self.busy() => {
                self.nearby_tab(reverse).unwrap_or(if reverse { count - 1 } else { 0 })
            }
            (None, _) => if reverse { count - 1 } else { 0 },
        };
        self.focus_and_reveal(&self.tab_order[next], window, cx);
    }

    fn focus_and_reveal(&self, focus: &FocusHandle, window: &mut Window, cx: &mut App) {
        self.reveal_focused.set(true);
        focus.focus(window, cx);
    }

    fn nearby_tab(&self, reverse: bool) -> Option<usize> {
        let viewport = self.scroll.bounds();
        let bounds = self.tab_bounds.borrow();
        let mut candidates = bounds.iter().enumerate();
        let visible = |(_, area): &(usize, &Option<Bounds<Pixels>>)| {
            area.is_some_and(|area| area.bottom() > viewport.top() && area.top() < viewport.bottom())
        };
        let selected = if reverse {
            candidates.rfind(visible)
                .or_else(|| bounds.iter().enumerate().rfind(|(_, area)| {
                    area.is_some_and(|area| area.top() < viewport.bottom())
                }))
        } else {
            candidates.find(visible)
                .or_else(|| bounds.iter().enumerate().find(|(_, area)| {
                    area.is_some_and(|area| area.bottom() > viewport.top())
                }))
        };
        selected.map(|(index, _)| index).or_else(|| {
            let mut candidates = bounds.iter().enumerate();
            if reverse {
                candidates.find(|(_, area)| area.is_some())
            } else {
                candidates.rfind(|(_, area)| area.is_some())
            }.map(|(index, _)| index)
        })
    }

    fn focus_reveal(&self, focus: FocusHandle, bottom_inset: Pixels, tab: Option<usize>) -> impl IntoElement + use<> {
        let requested = self.reveal_focused.clone();
        let scroll = self.scroll.clone();
        let tab_bounds = self.tab_bounds.clone();
        canvas(move |bounds, window, cx| {
            if let Some(index) = tab
                && let Some(slot) = tab_bounds.borrow_mut().get_mut(index)
            {
                *slot = Some(bounds);
            }
            if requested.get() && focus.is_focused(window) {
                requested.set(false);
                let viewport = scroll.bounds();
                let offset = scroll.offset();
                let inset = px(8.);
                let correction = if bounds.top() < viewport.top() + inset {
                    viewport.top() + inset - bounds.top()
                } else if bounds.bottom() > viewport.bottom() - bottom_inset {
                    viewport.bottom() - bottom_inset - bounds.bottom()
                } else {
                    px(0.)
                };
                if correction != px(0.) {
                    // This frame has already applied the old offset to its children.
                    window.defer(cx, move |window, _| {
                        if focus.is_focused(window) {
                            scroll.set_offset(point(offset.x, offset.y + correction));
                            window.refresh();
                        }
                    });
                }
            }
        }, |_, _, _, _| {}).absolute().inset_0()
    }

    fn focus_default(&self, window: &mut Window, cx: &mut Context<Self>) {
        let preferred = if self.busy() || !self.available() {
            self.bindings.get("downloads-close").cloned()
        } else {
            match self.state.page {
                Page::Account => self
                    .bindings
                    .get(if self.state.connected {
                        "downloads-account-back"
                    } else {
                        "downloads-connect"
                    })
                    .cloned(),
                Page::Downloads => self
                    .state
                    .queue
                    .downloads
                    .iter()
                    .find(|job| job.state == DownloadState::Complete)
                    .and_then(|job| self.bindings.get(&job_id("open", job)))
                    .or_else(|| self.bindings.get("downloads-find"))
                    .cloned(),
                Page::Search => Some(
                    self.inputs[if self.state.kind == SearchKind::Songs {
                        Field::Artist
                    } else if self.state.listing.is_some() {
                        Field::Filter
                    } else {
                        Field::Query
                    } as usize]
                        .read(cx)
                        .focus_handle(cx),
                ),
            }
        };
        if let Some(focus) = preferred {
            self.focus_and_reveal(&focus, window, cx);
        } else {
            self.scope.focus(window, cx);
        }
    }
}

impl Drop for DownloadsView {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn ending(name: &str) -> String {
    tv("downloads.finishing", &[("name", name.to_owned())])
}
fn copy(key: &str) -> String {
    t(&format!("downloads.{key}"))
}
fn fill(key: &str, fields: &[(&str, String)]) -> String {
    tv(&format!("downloads.{key}"), fields)
}
fn error_text(issue: &Issue) -> String {
    if issue.key == "checkNotFinished" {
        return copy("account.checkNotFinished");
    }
    fill(
        &format!("error.{}", issue.key),
        &[("error", issue.detail.clone())],
    )
}
fn size_info(bytes: u64) -> String {
    if bytes < 1_000_000 {
        return format!("{} KB", (bytes.saturating_add(500) / 1000).max(1));
    }
    let (value, unit) = if bytes >= 1_000_000_000 {
        (bytes as f64 / 1e9, "GB")
    } else {
        (bytes as f64 / 1e6, "MB")
    };
    let number = format!("{value:.1}");
    let number = if matches!(
        i18n::format_locale(),
        i18n::Locale::Ru | i18n::Locale::Id | i18n::Locale::Vi | i18n::Locale::Tr | i18n::Locale::PtBr
    ) {
        number.replace('.', ",")
    } else {
        number
    };
    format!("{number} {unit}")
}
fn percent(job: &Download) -> u8 {
    (job.done
        .saturating_mul(100)
        .checked_div(job.size)
        .unwrap_or(0)
        .min(100)) as u8
}
fn job_id(op: &str, job: &Download) -> String {
    format!("downloads-{op}-{}-{}", job.release, job.index)
}
fn line(text: impl Into<SharedString>) -> Div {
    div()
        .text_size(px(13.))
        .text_color(rgb(DIM))
        .child(text.into())
}
fn label(id: &'static str, text: String) -> Stateful<Div> {
    a11y::text_region(id, text.clone()).child(line(text))
}
fn heading(id: &'static str, title: String) -> Stateful<Div> {
    a11y::heading(id, title.clone(), 2)
        .text_size(px(18.))
        .font_family(DISPLAY_600)
        .child(title)
}
fn queue_line(text: impl Into<SharedString>) -> Div {
    line(text).line_height(px(21.45)).mb(px(14.))
}
fn queue_heading(id: &'static str, title: String) -> Stateful<Div> {
    heading(id, title).text_size(px(16.38)).line_height(px(19.5)).font_family(DISPLAY_700)
}
fn queue_card(name: String) -> Div {
    // The Electron card is transparent over the dialog, with normal-flow
    // text and explicit margins on its paragraphs, progress bar and buttons.
    div()
        .flex()
        .flex_col()
        .p(px(16.))
        .border_1()
        .border_color(rgba(LINE))
        .rounded(px(12.))
        .mt(px(12.))
        .child(div().text_size(px(14.)).line_height(px(17.)).font_family(DISPLAY_700).child(name))
}
fn progress(id: impl Into<ElementId>, name: &str, percent: u8) -> Stateful<Div> {
    div()
        .id(id)
        .role(Role::ProgressIndicator)
        .aria_label(name.to_owned())
        .aria_value(format!("{percent}%"))
        .w_full()
        .h(px(6.))
        .rounded_full()
        .bg(rgba(LINE))
        .overflow_hidden()
        .child(
            div()
                .h_full()
                .w(relative(f32::from(percent) / 100.))
                .bg(rgb(ACCENT)),
        )
}

impl DownloadsView {
    fn account(&mut self, cx: &mut Context<Self>) -> Div {
        let connected = self.state.connected;
        let title = if connected {
            "account.connectedTitle"
        } else {
            "account.signInTitle"
        };
        let text = if connected {
            "account.connectedBody"
        } else {
            "account.signInBody"
        };
        div()
            .flex()
            .flex_col()
            .gap_3()
            .py(px(26.))
            .child(heading("downloads-account-title", copy(title)))
            .child(label("downloads-account-explanation", copy(text)))
            .when(self.state.sign_in_unfinished && !self.state.connected, |pane| {
                pane.child(label(
                    "downloads-sign-in-unfinished",
                    copy("account.notFinished"),
                ))
            })
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap_2()
                    .when(connected, |row| {
                        row.child(self.flow_button(
                            "downloads-account-back",
                            "account.back",
                            Action::Browse,
                            true,
                            true,
                            cx,
                        ))
                        .child(self.flow_button(
                            "downloads-connect-again",
                            "account.signInAgain",
                            Action::Connect,
                            true,
                            false,
                            cx,
                        ))
                        .child(self.flow_button(
                            "downloads-sign-out",
                            "account.signOut",
                            Action::Logout,
                            true,
                            false,
                            cx,
                        ))
                    })
                    .when(!connected, |row| {
                        row.child(self.flow_button(
                            "downloads-connect",
                            "account.signIn",
                            Action::Connect,
                            true,
                            true,
                            cx,
                        ))
                    }),
            )
    }

    fn toggle(
        &mut self,
        id: &'static str,
        text: String,
        selected: bool,
        action: Action,
        left_end: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let enabled = !self.busy();
        let focus = self
            .bindings
            .entry(id.into())
            .or_insert_with(|| cx.focus_handle())
            .clone();
        let ring_focus = focus.clone();
        let control = ui::disabled_control(ui::mode_button(id, text.clone(), selected), enabled)
            // Clip the kit's outer outline and paint an inset outline that
            // follows the asymmetric corners supplied by the segment.
            .overflow_hidden()
            .child(canvas(|bounds, _, _| bounds, move |_, bounds, window, _| {
                if ring_focus.is_focused(window) && window.last_input_was_keyboard() {
                    let bounds = bounds.inset(px(1.));
                    let rounded = bounds.size.width.min(bounds.size.height) * 0.5;
                    let (left, right) = if left_end { (rounded, px(1.)) } else { (px(1.), rounded) };
                    window.paint_quad(quad(
                        bounds,
                        Corners { top_left: left, bottom_left: left, top_right: right, bottom_right: right },
                        transparent_black(),
                        px(2.),
                        rgba(FOCUS_RING),
                        BorderStyle::Solid,
                    ));
                }
            }).absolute().inset_0());
        let button = self.bind_button(control, focus, ButtonAction::Flow(action), enabled, px(8.), cx);
        a11y::radio(button, text, selected)
    }

    fn switches(&mut self, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .flex_wrap()
            .gap(px(14.))
            .child(
                ui::mode_segment([
                    self.toggle(
                        "downloads-mode-song",
                        copy("search.kindSongs"),
                        self.state.kind == SearchKind::Songs,
                        Action::Kind(SearchKind::Songs),
                        true,
                        cx,
                    ),
                    self.toggle(
                        "downloads-mode-release",
                        copy("search.kindReleases"),
                        self.state.kind == SearchKind::Releases,
                        Action::Kind(SearchKind::Releases),
                        false,
                        cx,
                    ),
                ])
                    .id("downloads-search-kind")
                    .role(Role::RadioGroup)
                    .aria_label(copy("search.kindLabel")),
            )
            .child(
                ui::mode_segment([
                    self.toggle(
                        "downloads-format-mp3",
                        "MP3".into(),
                        self.state.format == Format::Mp3,
                        Action::Format(Format::Mp3),
                        true,
                        cx,
                    ),
                    self.toggle(
                        "downloads-format-all",
                        copy("search.formatAll"),
                        self.state.format == Format::All,
                        Action::Format(Format::All),
                        false,
                        cx,
                    ),
                ])
                    .id("downloads-search-format")
                    .role(Role::RadioGroup)
                    .aria_label(copy("search.formatLabel")),
            )
    }

    fn songs(&mut self, cx: &mut Context<Self>) -> Div {
        let artist = self.value(Field::Artist, cx);
        let title = self.value(Field::Title, cx);
        let valid = !artist.trim().is_empty() && !title.trim().is_empty();
        let form = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_3()
            .child(
                div()
                    .flex_1()
                    .min_w(px(200.))
                    .child(self.input(Field::Artist, cx)),
            )
            .child(
                div()
                    .flex_1()
                    .min_w(px(200.))
                    .child(self.input(Field::Title, cx)),
            )
            .child(self.flow_button(
                "downloads-find-song",
                "song.find",
                Action::SongSearch { artist, title },
                valid,
                true,
                cx,
            ));
        let mut pane = div()
            .flex()
            .flex_col()
            .gap_3()
            .child(label("downloads-song-intro", copy("song.intro")))
            .child(form)
            .child(label("downloads-song-note", copy("song.note")));
        let searching = self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.song_search);
        let Some(songs) = self.state.songs.clone() else {
            return pane;
        };
        let summary = if songs.stage == SongStage::Releases {
            copy("song.findingReleases")
        } else {
            fill(
                if songs.stopped {
                    "song.progressStopped"
                } else {
                    "song.progress"
                },
                &[
                    ("checked", songs.checked.to_string()),
                    ("known", songs.known.to_string()),
                    ("matches", songs.match_count.to_string()),
                ],
            )
        };
        pane = pane
            .child(label("downloads-song-summary", summary.clone()))
            .child(a11y::live_region(
                "downloads-song-status",
                Some(summary.into()),
                false,
            ));
        if searching {
            let stopping = self
                .pending
                .as_ref()
                .is_some_and(|pending| pending.cancel.cancelled());
            pane = pane.child(div().flex().child(self.button(
                "downloads-stop-search",
                copy(if stopping {
                    "song.stopping"
                } else {
                    "song.stop"
                }),
                ButtonAction::Stop,
                !stopping,
                false,
                cx,
            )));
        }
        for song in &songs.matches {
            let file = &song.file;
            let selection = Selection {
                release: song.release.id.clone(),
                index: file.index,
            };
            let duplicate = already_queued(&self.state.queue, &selection);
            let id = format!(
                "downloads-song-add-{}-{}",
                selection.release, selection.index
            );
            let button = self
                .flow_button(
                    id,
                    if duplicate {
                        "song.inDownloads"
                    } else {
                        "release.addToQueue"
                    },
                    Action::AddSong(song.clone()),
                    !duplicate,
                    true,
                    cx,
                )
                .aria_label(fill("song.addAria", &[("name", file.name.clone())]));
            pane = pane.child(
                ui::card()
                    .child(div().font_family(DISPLAY_600).child(file.name.clone()))
                    .child(line(fill(
                        "song.sizeSeeders",
                        &[
                            ("size", size_info(file.size)),
                            ("n", song.release.seeders.to_string()),
                        ],
                    )))
                    .child(line(file.path.clone()))
                    .child(line(song.release.title.clone()).text_size(px(11.)).line_height(px(13.)))
                    .child(div().flex().child(button)),
            );
        }
        if songs.match_count > VISIBLE_MATCHES {
            pane = pane.child(label(
                "downloads-capped",
                fill("song.capped", &[("n", VISIBLE_MATCHES.to_string())]),
            ));
        }
        if !searching && songs.matches.is_empty() {
            pane = pane.child(label(
                "downloads-no-matches",
                copy(if songs.has_more {
                    "song.noMatchesMore"
                } else {
                    "song.noMatchesDone"
                }),
            ));
        }
        if !searching && songs.has_more {
            pane = pane.child(div().flex().child(self.flow_button(
                "downloads-more-songs",
                "song.searchMore",
                Action::MoreSongs,
                true,
                true,
                cx,
            )));
        }
        pane
    }

    fn releases(&mut self, narrow: bool, cx: &mut Context<Self>) -> Div {
        let query = self.value(Field::Query, cx);
        let valid = !query.trim().is_empty();
        let form = div()
            .flex()
            .gap(px(10.))
            .items_center()
            .child(div().min_w_0().flex_1().child(self.input(Field::Query, cx)))
            .child(self.flow_button(
                "downloads-search-releases",
                "release.search",
                Action::ReleaseSearch(query),
                valid,
                true,
                cx,
            ));
        let mut results = div()
            .id("downloads-release-list")
            .role(Role::List)
            .aria_label(copy("release.listLabel"))
            .flex()
            .flex_col()
            .min_w_0()
            .flex_1().flex_basis(px(0.))
            .child(
                div()
                    .flex()
                    .mb(px(10.))
                    .justify_between()
                    .gap_2()
                    .child(line(fill(
                        "release.count",
                        &[("n", self.state.releases.len().to_string())],
                    )))
                    .child(
                        div()
                            .text_size(px(12.))
                            .text_color(rgb(ACCENT))
                            .child(format!("↓ {}", copy("release.sorted"))),
                    ),
            );
        let releases = self.state.releases.clone();
        if releases.is_empty() {
            results = results.child(
                label(
                    "downloads-release-empty",
                    copy(if self.state.searched {
                        "release.noResults"
                    } else {
                        "release.searchPrompt"
                    }),
                )
                .py(px(30.)),
            );
        }
        for release in releases {
            let selected = self
                .state
                .listing
                .as_ref()
                .is_some_and(|(listed, _)| listed.id == release.id);
            let id = format!("downloads-release-{}", release.id);
            let enabled = !self.busy();
            let focus = self
                .bindings
                .entry(id.clone())
                .or_insert_with(|| cx.focus_handle())
                .clone();
            let row = a11y::button(
                div()
                    .id(id)
                    .w_full()
                    .relative()
                    .flex()
                    .items_start()
                    .justify_between()
                    .gap(px(14.))
                    .px_3()
                    .py_4()
                    .border_t_1()
                    .border_color(rgba(LINE))
                    .when(selected, |row| row
                        .bg(rgb(0x2a1e10))
                        .child(div().absolute().top_0().bottom_0().left_0().w(px(3.)).bg(rgb(ACCENT))))
                    .when(!selected, |row| row.hover(|row| row.bg(rgba(0xe0c2ae16))))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(div().font_family(DISPLAY_600).text_size(px(14.)).line_height(px(17.)).child(release.title.clone()))
                            .child(line(if release.size > 0 {
                                size_info(release.size)
                            } else {
                                copy("release.sizeUnknown")
                            }).text_size(px(11.)).line_height(px(13.)).mt(px(5.))),
                    )
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_color(rgb(ACCENT))
                            .text_size(px(20.))
                            .line_height(px(23.))
                            .child(release.seeders.to_string())
                            .child(line(copy("release.seeders")).text_size(px(11.)).line_height(px(13.)).mt(px(5.))),
                    ),
                format!(
                    "{} · {} {}",
                    release.title,
                    release.seeders,
                    copy("release.seeders")
                ),
            );
            results = results.child(self.bind_button(
                ui::disabled_control(row, enabled),
                focus,
                ButtonAction::Flow(Action::Choose(release)),
                enabled,
                px(8.),
                cx,
            ));
        }
        if self.state.more_releases {
            results = results.child(div().child(self.flow_button(
                "downloads-more-releases",
                "release.more",
                Action::MoreReleases,
                true,
                false,
                cx,
            )));
        }
        let files = self.files(cx);
        div()
            .flex()
            .flex_col()
            .gap_3()
            .child(label("downloads-release-hint", copy("release.hintRelease")))
            .child(form)
            .child(
                div()
                    .flex()
                    .items_stretch()
                    .gap(px(26.))
                    .when(narrow, |cols| cols.flex_col().items_stretch())
                    .child(results)
                    .child(div().min_w_0().flex_1().flex_basis(px(0.)).flex().flex_col().child(files)),
            )
    }

    fn files(&mut self, cx: &mut Context<Self>) -> Div {
        let mut files = div().flex().flex_col().flex_1().flex_basis(px(0.)).min_w_0()
            .p(px(20.)).rounded(px(12.)).border_1().border_color(rgba(LINE)).gap(px(8.));
        let Some((release, listing)) = self.state.listing.clone() else {
            return files.child(div().px(px(6.)).py(px(30.))
                .child(heading("downloads-files-empty", copy("release.emptyTitle")).my(px(8.)))
                .child(label("downloads-files-hint", copy("release.emptyBody"))));
        };
        let query = self.value(Field::Filter, cx).trim().to_lowercase();
        let selected = listing
            .files
            .iter()
            .find(|file| Some(file.index) == self.state.selected);
        let mut rows = div()
            .id("downloads-file-list")
            .role(Role::RadioGroup)
            .aria_label(copy("release.filesLabel"))
            .max_h(px(360.))
            .overflow_y_scroll()
            .flex()
            .flex_col();
        for file in &listing.files {
            if !query.is_empty()
                && !file.name.to_lowercase().contains(&query)
                && !file.path.to_lowercase().contains(&query)
            {
                continue;
            }
            let id = format!("downloads-file-{}", file.index);
            let focus = self
                .bindings
                .entry(id.clone())
                .or_insert_with(|| cx.focus_handle())
                .clone();
            let checked = self.state.selected == Some(file.index);
            let enabled = !self.busy();
            let row = div()
                .id(id)
                .flex()
                .items_center()
                .w_full()
                .gap_2()
                .py_3()
                .border_b_1()
                .border_color(rgba(LINE))
                .child(
                    div()
                        .size(px(14.))
                        .rounded_full()
                        .border_1()
                        .border_color(rgb(ACCENT))
                        .when(checked, |dot| dot.bg(rgb(ACCENT))),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(file.name.clone())
                        .child(line(file.path.clone())),
                )
                .child(line(size_info(file.size)).flex_shrink_0());
            rows = rows.child(self.bind_button(
                a11y::radio(
                    ui::disabled_control(row, enabled),
                    file.name.clone(),
                    checked,
                ),
                focus,
                ButtonAction::Flow(Action::Select(file.index)),
                enabled,
                px(8.),
                cx,
            ));
        }
        files = files
            .child(label("downloads-files-label", copy("release.filesLabel")))
            .child(heading("downloads-files-title",
                if listing.name.trim().is_empty() { release.title.clone() } else { listing.name.clone() }))
            .child(label(
                "downloads-full-size",
                fill("release.fullSize", &[("size", size_info(listing.total))]),
            ))
            .child(self.input(Field::Filter, cx))
            .child(rows);
        let selected_size = selected.map(|file| size_info(file.size));
        let duplicate = selected.is_some_and(|file| {
            already_queued(
                &self.state.queue,
                &Selection {
                    release: release.id.clone(),
                    index: file.index,
                },
            )
        });
        let hint = selected_size.as_ref().map_or_else(
            || copy("release.selectPrompt"),
            |size| fill("release.selected", &[("size", size.clone())]),
        );
        let add = if duplicate {
            copy("song.inDownloads")
        } else {
            selected_size.map_or_else(
                || copy("release.addToQueue"),
                |size| fill("release.addToQueueSize", &[("size", size)]),
            )
        };
        files
            .child(label("downloads-file-selection", hint))
            .child(self.button(
                "downloads-add-selected",
                add,
                ButtonAction::Flow(Action::AddSelected),
                selected.is_some() && !duplicate && !self.busy(),
                true,
                cx,
            ))
    }

    fn downloads(&mut self, cx: &mut Context<Self>) -> Div {
        let queue = self.state.queue.clone();
        let mut pane = div()
            .flex()
            .flex_col()
            .py(px(30.))
            .pb(px(42.))
            .child(label("downloads-queue-intro", copy("downloads.intro")).line_height(px(21.45)).mb(px(14.)))
            .child(div().flex().mt(px(18.)).child(self.flow_button(
                "downloads-find",
                "downloads.find",
                Action::Browse,
                true,
                false,
                cx,
            ).h(px(35.5))));
        let ready = queue
            .downloads
            .iter()
            .filter(|job| job.state == DownloadState::Complete)
            .count();
        let waiting = queue.downloads.len() - ready;
        if waiting > 0 {
            pane = pane
                .child(queue_heading(
                    "downloads-queue-title",
                    fill("downloads.queueTitle", &[("n", waiting.to_string())]),
                ).mt(px(26.)))
                .child(div().flex().mt(px(18.)).child(self.flow_button(
                    "downloads-queue-control",
                    if queue.paused {
                        "downloads.resume"
                    } else {
                        "downloads.pause"
                    },
                    if queue.paused {
                        Action::Resume
                    } else {
                        Action::Pause
                    },
                    true,
                    true,
                    cx,
                ).h(px(33.5))));
            for job in queue
                .downloads
                .iter()
                .filter(|job| job.state != DownloadState::Complete)
            {
                let name = job.name.clone();
                let finishing = job.state == DownloadState::Verifying
                    || (job.state == DownloadState::Downloading
                        && self.finishing.as_deref() == Some(job.name.as_str()));
                let status = if finishing {
                    ending(&name)
                } else {
                    status(job)
                };
                let show_progress = finishing || matches!(
                    job.state,
                    DownloadState::Downloading | DownloadState::Paused
                );
                let row = queue_card(name.clone())
                    .child(queue_line(status).when(show_progress, |line| line.mb_0()))
                    .when(
                        show_progress,
                        |row| row.child(progress(job_id("progress", job), &name, percent(job)).mt(px(14.)).mb(px(12.))),
                    )
                    .when(!job.error.is_empty(), |row| {
                        row.child(
                            a11y::text_region(
                                job_id("error", job),
                                error_text(&Issue::engine_message(&job.error)),
                            )
                            .role(Role::Alert)
                            .child(queue_line(error_text(&Issue::engine_message(&job.error)))),
                        )
                    });
                let op = if job.state == DownloadState::Error {
                    Action::Remove(Selection::from(job))
                } else {
                    Action::Cancel(Selection::from(job))
                };
                let button = self
                    .flow_button(
                        job_id("cancel", job),
                        "downloads.cancel",
                        op,
                        true,
                        false,
                        cx,
                    )
                    .aria_label(fill("downloads.cancelAria", &[("name", name)]))
                    .h(px(35.5));
                pane = pane.child(row.child(div().flex().mt(px(18.)).child(button)));
            }
        }
        if ready > 0 {
            pane = pane
                .child(queue_heading(
                    "downloads-ready-title",
                    fill("downloads.readyTitle", &[("n", ready.to_string())]),
                ).mt(px(if waiting > 0 { 12. } else { 26. })))
                .child(label("downloads-ready-hint", copy("downloads.readyHint")).line_height(px(21.45)).mb(px(2.)));
            for job in queue
                .downloads
                .iter()
                .filter(|job| job.state == DownloadState::Complete)
            {
                let name = job.name.clone();
                let open = self
                    .flow_button(
                        job_id("open", job),
                        "downloads.open",
                        Action::Open(Selection::from(job)),
                        true,
                        true,
                        cx,
                    )
                    .aria_label(fill("downloads.openAria", &[("name", name.clone())]))
                    .h(px(33.5));
                let remove = self
                    .flow_button(
                        job_id("remove", job),
                        "downloads.remove",
                        Action::Remove(Selection::from(job)),
                        true,
                        false,
                        cx,
                    )
                    .aria_label(fill("downloads.removeAria", &[("name", name.clone())]))
                    .h(px(35.5));
                pane = pane.child(
                    queue_card(name)
                        .child(queue_line(fill(
                            "downloads.ready",
                            &[("size", size_info(job.size))],
                        )))
                        .child(div().flex().flex_wrap().items_center().mt(px(18.)).gap(px(18.)).child(open).child(remove)),
                );
            }
        }
        if queue.downloads.is_empty() && !self.busy() {
            pane = pane.child(label("downloads-queue-empty", copy("downloads.empty")).mt(px(12.)));
        }
        pane
    }
}

fn status(job: &Download) -> String {
    let mut vars = vec![
        ("size", size_info(job.size)),
        ("percent", percent(job).to_string()),
    ];
    let key = match job.state {
        DownloadState::Queued => "downloads.stateQueued",
        DownloadState::Paused => "downloads.statePaused",
        DownloadState::Error => "downloads.stateError",
        DownloadState::Verifying => "downloads.stateVerifying",
        DownloadState::Complete => "downloads.ready",
        DownloadState::Downloading if job.speed > 0 => {
            vars.push(("speed", format!("{}/s", size_info(job.speed))));
            "downloads.progressSpeed"
        }
        DownloadState::Downloading => "downloads.progress",
    };
    fill(key, &vars)
}

impl Render for DownloadsView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.open {
            return div().into_any_element();
        }
        if self.locale != i18n::current() {
            self.locale = i18n::current();
            for field in Field::ALL {
                self.inputs[field as usize].update(cx, |input, cx| {
                    input.set_placeholder(copy(field.placeholder()), window, cx)
                });
            }
        }
        if std::mem::take(&mut self.clear_inputs) {
            for input in &self.inputs {
                input.update(cx, |input, cx| input.set_value("", window, cx));
            }
            self.clear_filter = false;
        } else if std::mem::take(&mut self.clear_filter) {
            self.inputs[Field::Filter as usize]
                .update(cx, |input, cx| input.set_value("", window, cx));
        }
        self.tab_order.clear();
        self.tab_bounds.borrow_mut().clear();
        let narrow = window.viewport_size().width <= px(720.);
        let title = match self.state.page {
            Page::Search => "dialog.titleSearch",
            Page::Account => "dialog.account",
            Page::Downloads => "dialog.titleDownloads",
        };
        let queued = self.state.queue.downloads.len();
        let mut body = div()
            .flex()
            .flex_col()
            .gap(px(14.))
            .p(px(if narrow { 18. } else { 28. }))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .gap(px(10.))
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(180.))
                            .child(div().text_size(px(11.)).text_color(rgb(DIM)).child(
                                ui::tracked_label(copy("dialog.eyebrow").to_uppercase(), 0.1),
                            ))
                            .child(
                                a11y::heading("downloads-heading", copy(title), 1)
                                    .text_size(px(22.))
                                    .font_family(DISPLAY_700)
                                    .child(copy(title)),
                            ),
                    )
                    .child(self.flow_button(
                        "downloads-show-queue",
                        "dialog.downloads",
                        Action::Downloads,
                        true,
                        false,
                        cx,
                    ).when(queued > 0, |button| button.gap(px(4.))
                        .aria_label(format!("{} {queued}", copy("dialog.downloads")))
                        .child(div().font_family(ui::tokens::MONO_400).text_color(rgb(ACCENT)).child(queued.to_string()))))
                    .child(self.flow_button(
                        "downloads-show-account",
                        if self.state.connected {
                            "dialog.account"
                        } else {
                            "dialog.signIn"
                        },
                        Action::Account,
                        true,
                        false,
                        cx,
                    ))
                    .child(
                        self.button(
                            "downloads-close",
                            "×".into(),
                            ButtonAction::Close,
                            !self.pending.as_ref().is_some_and(|pending| pending.imports),
                            false,
                            cx,
                        )
                        .w(px(40.))
                        .aria_label(t("library.common.close")),
                    ),
            );
        if let Some(issue) = &self.state.error {
            let text = error_text(issue);
            let sign_in = issue.key == "sessionExpired";
            let open_check = matches!(issue.key, "challenge" | "checkNotFinished");
            body = body
                .child(a11y::live_region(
                    "downloads-error-status",
                    Some(text.clone().into()),
                    true,
                ))
                .child(
                    div().flex().flex_wrap().items_center().gap(px(12.)).p(px(12.))
                        .border_l(px(3.)).border_color(rgb(ACCENT)).bg(rgb(0x251c0f))
                        .child(div().min_w_0().child(text))
                        .when(sign_in, |row| {
                            row.child(self.flow_button(
                                "downloads-expired-sign-in",
                                "account.signInAgain",
                                Action::Connect,
                                true,
                                false,
                                cx,
                            ))
                        })
                        .when(open_check, |row| {
                            row.child(self.flow_button(
                                "downloads-open-check",
                                "account.openCheck",
                                Action::OpenCheck {
                                    title: copy("account.checkTitle"),
                                },
                                true,
                                false,
                                cx,
                            ))
                        }),
                );
        }
        if self.state.restarted {
            body = body.child(label("downloads-restart-notice", copy("error.restarted")));
        }
        let live = if let Badge::Finishing(name) = &self.badge {
            Some(ending(name))
        } else {
            self.busy().then(|| copy("dialog.working"))
        };
        if let Some(text) = live {
            body = body
                .child(label("downloads-working", text.clone()))
                .child(a11y::live_region(
                    "downloads-live",
                    Some(text.into()),
                    false,
                ));
        }
        if self.available() && self.state.page != Page::Downloads && self.badge != Badge::Idle {
            let badge = self.badge.clone();
            let accented = matches!(badge, Badge::Active { .. } | Badge::Finishing(_) | Badge::Ready(_));
            body = body.child(
                div().flex().gap(px(12.)).px(px(14.)).py(px(10.))
                    .rounded(px(12.)).border_1()
                    .border_color(if accented { rgb(0x9d6723).into() } else { rgba(LINE) })
                    .when(accented, |strip| strip.bg(rgb(0x251c0f)))
                    .items_center()
                    .when(narrow, |strip| strip.flex_wrap())
                    .child(line(badge.text()).flex_1().min_w_0())
                    .when(matches!(badge, Badge::Active { .. }), |row| {
                        if let Badge::Active { name, percent } = &badge {
                            row.child(div().w(px(160.)).min_w(px(60.)).child(progress(
                                "downloads-summary-progress",
                                name,
                                *percent,
                            )))
                        } else {
                            row
                        }
                    })
                    .child(self.flow_button(
                        "downloads-view-queue",
                        "dialog.viewDownloads",
                        Action::Downloads,
                        true,
                        false,
                        cx,
                    )),
            );
        }
        if self.available() {
            body = body.child(match self.state.page {
                Page::Account => self.account(cx),
                Page::Downloads => self.downloads(cx),
                Page::Search
                    if self.busy() && !self.state.connected && self.state.error.is_none() =>
                {
                    div()
                }
                Page::Search => div()
                    .flex()
                    .flex_col()
                    .gap_3()
                    .child(self.switches(cx))
                    .child(if self.state.kind == SearchKind::Songs {
                        self.songs(cx)
                    } else {
                        self.releases(narrow, cx)
                    }),
            });
        }
        if self.restore_action_focus.as_ref().is_some_and(|(_, offset)| *offset != self.scroll.offset()) {
            self.restore_action_focus = None;
        }
        self.bindings.retain(|id, focus| {
            id == "downloads-close" || self.tab_order.contains(focus)
                || self.restore_action_focus.as_ref().is_some_and(|(saved, _)| saved == focus)
        });
        let layer = crate::overlay_gate::Layer::Downloads;
        if crate::overlay_gate::may_focus(layer) {
            // A rebuild can discard the current control between keyboard events.
            // Opening may take focus once, even when the overlay walk disables recovery.
            let initial_focus = matches!(self.opening, Some(OpeningFocus::Initial));
            if initial_focus {
                self.opening = Some(OpeningFocus::AwaitingReply);
            }
            let may_restore = !crate::overlay_gate::default_focus_disabled(layer);
            let scope_focused = self.scope.is_focused(window);
            if !scope_focused {
                self.restore_song_form = false;
                self.restore_action_focus = None;
            }
            let restore = (self.restore_song_form && scope_focused) || !self.focus_inside(window, cx);
            if self.busy() {
                // The ready control is not mounted/enabled yet. Contain keys in the
                // dialog, but leave default focus pending until the response arrives.
                if (initial_focus || may_restore) && !scope_focused
                    && !self.tab_order.iter().any(|focus| focus.is_focused(window))
                {
                    self.scope.focus(window, cx);
                }
            } else {
                self.restore_song_form = false;
                let action_focus = self.restore_action_focus.take();
                let requested = std::mem::take(&mut self.focus_requested);
                if initial_focus || (may_restore && (requested || restore)) {
                    let deliberately_focused = self.opening.take().is_some()
                        && self.tab_order.iter().any(|focus| focus.is_focused(window));
                    if !deliberately_focused {
                        self.focus_default(window, cx);
                    }
                } else if scope_focused && may_restore
                    && let Some((focus, _)) = action_focus.filter(|(focus, _)| self.tab_order.contains(focus))
                {
                    self.focus_and_reveal(&focus, window, cx);
                }
            }
        }
        let card = div()
            .id("downloads-dialog")
            .key_context("SingZDownloads")
            .relative()
            .track_focus(&self.scope)
            .w((window.viewport_size().width * 0.94).min(px(980.)))
            .max_h(window.viewport_size().height * 0.9)
            .bg(rgb(BG))
            .text_color(rgb(TEXT))
            .font_family(DISPLAY_400)
            .border_1()
            .border_color(rgba(LINE))
            .rounded(px(18.))
            .a11y_dialog(copy("dialog.label"))
            .on_action(cx.listener(|view, _: &NextFocus, window, cx| {
                view.cycle_focus(false, window, cx);
                cx.stop_propagation();
            }))
            .on_action(cx.listener(|view, _: &PreviousFocus, window, cx| {
                view.cycle_focus(true, window, cx);
                cx.stop_propagation();
            }))
            .capture_action(cx.listener(
                |view, _: &gpui_kit::component::input::IndentInline, window, cx| {
                    view.cycle_focus(false, window, cx);
                    cx.stop_propagation();
                },
            ))
            .capture_action(cx.listener(
                |view, _: &gpui_kit::component::input::OutdentInline, window, cx| {
                    view.cycle_focus(true, window, cx);
                    cx.stop_propagation();
                },
            ))
            .capture_key_down(cx.listener(|view, event: &KeyDownEvent, window, cx| {
                match event.keystroke.key.as_str() {
                    "escape" => {
                        view.activate(ButtonAction::Close, cx);
                        cx.stop_propagation();
                    }
                    "tab" => {
                        view.cycle_focus(event.keystroke.modifiers.shift, window, cx);
                        cx.stop_propagation();
                    }
                    _ => {}
                }
            }))
            .on_key_down(cx.listener(|view, event: &KeyDownEvent, window, cx| {
                // A handled key never becomes text: the platform inserts it only when nobody claims it.
                if !view.takes_text(event, window, cx) {
                    cx.stop_propagation();
                }
            }))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(|_, _, cx| cx.stop_propagation())
            .child(div()
                .id("downloads-scroll")
                .max_h(window.viewport_size().height * 0.9 - px(2.))
                .overflow_y_scroll()
                .track_scroll(&self.scroll)
                .on_scroll_wheel(cx.listener(|view, _, _, _| view.restore_action_focus = None))
                .child(body))
            .child(ui::production_scrollbar(&self.scroll));
        self.entrance.scrim(cx)
            .id("downloads-scrim")
            .on_click(cx.listener(|view, _, _, cx| view.activate(ButtonAction::Close, cx)))
            .child(self.entrance.card(card, window, cx))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use super::Badge;
    use crate::i18n;
    use downloads_core::{Download, DownloadState, Queue};

    fn job(state: DownloadState) -> Download {
        Download {
            release: "7".into(),
            index: 0,
            name: "Fixture.wav".into(),
            size: 1024,
            done: 511,
            speed: 100,
            state,
            error: String::new(),
        }
    }

    #[test]
    fn badge_preserves_finishing_until_the_blocked_poll_returns() {
        let queue = Queue {
            paused: false,
            downloads: vec![job(DownloadState::Downloading)],
        };
        assert_eq!(
            Badge::from_queue(&queue, None),
            Badge::Active {
                name: "Fixture.wav".into(),
                percent: 49
            }
        );
        assert_eq!(
            Badge::from_queue(&queue, Some("Fixture.wav")),
            Badge::Finishing("Fixture.wav".into())
        );
        assert_eq!(
            Badge::from_queue(
                &Queue {
                    paused: false,
                    downloads: vec![job(DownloadState::Complete)]
                },
                None
            ),
            Badge::Ready(1)
        );
    }

    #[test]
    fn download_error_copy_distinguishes_invalid_search_input_from_protocol_errors() {
        use super::{Issue, error_text, t, tv};

        let reply = |code: &str, detail: &str| Issue::from_error(downloads_core::Error::Helper {
            code: code.into(),
            message: detail.into(),
        });
        for (code, detail, key) in [
            ("invalid-search-chars", "Native detail can change", "unsupportedChars"),
            ("invalid-request", "Invalid release identifier", "unknown"),
            ("metadata-failed", "The site did not return valid torrent metadata", "unknown"),
            ("login-required", "", "sessionExpired"),
            ("blocked-origin", "", "redirected"),
            ("blocked-response", "", "unknown"),
        ] {
            let issue = reply(code, detail);
            assert_eq!(issue.key, key);
            assert_eq!(error_text(&issue), t(&format!("downloads.error.{key}")));
        }
        let generic = reply("engine", "Torrent returned an unfamiliar error\n");
        assert_eq!(generic.key, "generic");
        assert_eq!(error_text(&generic), tv("downloads.error.generic", &[("error", "Torrent returned an unfamiliar error".into())]));
    }

    #[test]
    fn all_shipped_catalogs_include_downloads_and_interpolate_finishing() {
        for locale in i18n::Locale::ALL {
            for key in [
                "downloads.dialog.titleSearch",
                "downloads.song.progressStopped",
                "downloads.release.filesLabel",
                "downloads.downloads.readyHint",
                "downloads.error.handover",
                "downloads.error.unsupported",
                "downloads.error.engineMissing",
                "downloads.error.openSuperseded",
            ] {
                let text = i18n::lookup(locale, key, &[]);
                assert_ne!(text, key, "{}", locale.as_str());
            }
            let finishing = i18n::lookup(
                locale,
                "downloads.finishing",
                &[("name", "Fixture file".into())],
            );
            assert!(finishing.contains("Fixture file"));
            assert!(!finishing.contains("{name}"));
        }
    }
}
