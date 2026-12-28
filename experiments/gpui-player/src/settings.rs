//! Settings composition mirrors SettingsModal.tsx; native routes are host-owned.
use gpui_kit::prelude::FluentBuilder;
use gpui_kit::*;
use std::{cell::{Cell, RefCell}, collections::HashMap, rc::Rc, time::{Duration, Instant}};
actions!(singz_settings, [NextFocus, PreviousFocus]);
use singz_uikit::tokens::{ACCENT, DANGER, DIM, DISPLAY_650, FAINT, LINE, PANEL_DEEP, SUCCESS, TEXT};
use singz_uikit::{
    checkbox, ghost_pill, modal_card, nav_tab,
    production_scrollbar, scrolling_select_popup, select_field, select_option,
    select_popup,
};

pub enum SettingsEvent {
    Close,
    QuickStart,
    Output(String),
    RetryOutput,
    Provider(crate::audio_devices::Provider),
    InputPrefs(crate::microphone::Prefs),
    EnableMicrophone,
    CheckUpdates,
    UpdateBeta(bool),
    InstallUpdate,
    /// A live-monitor or buffer-size request for the audio helper; the host sends it and answers
    /// with `SettingsScreen::voice_sent`.
    Voice(crate::voice_monitor_ui::Tag, crate::voice::protocol::Command),
    /// What the live monitor shows changed: the player strip and the title-bar chip redraw.
    VoiceChanged,
}
impl EventEmitter<SettingsEvent> for SettingsScreen {}

#[derive(Clone, Copy)]
pub(crate) struct DialogEntrance(Instant);

impl DialogEntrance {
    pub fn new() -> Self { Self(Instant::now()) }

    fn elapsed(&self, cx: &App) -> f32 {
        if cx.reduce_motion() { 0.25 } else { self.0.elapsed().as_secs_f32() }
    }

    pub fn card(&self, card: Stateful<Div>, window: &Window, cx: &App) -> Stateful<Div> {
        let elapsed = self.elapsed(cx);
        if elapsed < 0.25 { window.on_next_frame(|window, _| window.refresh()); }
        singz_uikit::project_picker_entrance(card, elapsed / 0.25)
    }

    pub fn scrim(&self, cx: &App) -> Div {
        let mut scrim = singz_uikit::modal_scrim();
        let fade = (self.elapsed(cx) / 0.18).clamp(0., 1.);
        let background = scrim.style().background.as_ref().and_then(Fill::color);
        scrim.when_some(background, |scrim, background| scrim.bg(background.opacity(css_ease(fade))))
    }
}

/// CSS's default ease timing function, cubic-bezier(.25,.1,.25,1).
pub(crate) fn css_ease(progress: f32) -> f32 {
    if progress <= 0. || progress >= 1. { return progress.clamp(0., 1.); }
    let cubic = |t: f32, a: f32, b: f32| 3. * (1. - t).powi(2) * t * a + 3. * (1. - t) * t * t * b + t * t * t;
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..16 {
        let t = (lo + hi) / 2.;
        if cubic(t, 0.25, 0.25) < progress { lo = t; } else { hi = t; }
    }
    cubic((lo + hi) / 2., 0.1, 1.)
}

#[derive(Clone, Debug, PartialEq)]
struct PlaybackGraphView {
    generation: u64,
    state: u32,
    transport_state: u32,
    graph: Option<std::sync::Arc<crate::playback_graph::Snapshot>>,
    error: Option<String>,
}

pub struct SettingsScreen {
    update: Option<crate::updater_host::Snapshot>,
    scope: FocusHandle,
    controls: RefCell<HashMap<&'static str, FocusHandle>>,
    focus_order: RefCell<Vec<&'static str>>,
    control_bounds: Rc<RefCell<HashMap<&'static str, Bounds<Pixels>>>>,
    pending_focus: bool,
    pending_output_focus: bool,
    menu_index: Option<usize>,
    menu_scroll: ScrollHandle,
    typeahead: String,
    typeahead_at: Option<Instant>,
    #[cfg(feature = "ui-tests")]
    inventory_revision: u64,
    window_height: Pixels,
    card_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    pub(crate) entrance: DialogEntrance,
    field_bounds:
        std::rc::Rc<std::cell::RefCell<std::collections::HashMap<&'static str, Bounds<Pixels>>>>,
    #[cfg(feature = "ui-tests")]
    option_bounds: std::rc::Rc<std::cell::RefCell<std::collections::HashMap<(&'static str, usize), Bounds<Pixels>>>>,
    #[cfg(feature = "ui-tests")]
    field_labels: std::rc::Rc<std::cell::RefCell<std::collections::HashMap<&'static str, String>>>,
    input_prefs: crate::microphone::Prefs,
    microphone: crate::microphone::View,
    mic_meter: MicMeter,
    mic_peak_wake: Option<Task<()>>,
    /// The Voice strip holds the input (armed, recording or monitoring): the level it reads, shared here.
    voice_shared: Option<f64>,
    input_pref_error: Option<String>,
    native: bool,
    inventory: Option<crate::audio_devices::Inventory>,
    inventory_failed: bool,
    output_uid: String,
    output_fallback: Option<bool>,
    route_error: Option<String>,
    route_busy: bool,
    route_retrying: bool,
    route_retry_failed: bool,
    route_unloaded: bool,
    route_buffer_frames: Option<u64>,
    route_device: String,
    route_sample_rate: Option<f64>,
    route_latency_ms: Option<f64>,
    provider: Option<crate::integration::ProviderSnapshot>,
    provider_renderer_revision: u64,
    provider_renderer_busy: bool,
    provider_pending: bool,
    provider_error: Option<String>,
    route_label: Option<String>,
    output: usize,
    input: usize,
    channel: usize,
    native_playback: bool,
    /// Live voice monitoring and buffer sizes (ADR 0019): state machine, saved map, replies in flight.
    voice: crate::voice_monitor_ui::Hub,
    voice_pump: bool,
    gain_seq: u64,
    buffer_saving: bool,
    open_field: Option<&'static str>,
    review_fixture: bool,
    scroll: ScrollHandle,
    graph_scroll: ScrollHandle,
    diagnostics_open: bool,
    playback_graph: Option<PlaybackGraphView>,
    graph_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    graph_viewport_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    graph_flow_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    graph_last_node_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
    graph_last_connection_bounds: Rc<Cell<Option<Bounds<Pixels>>>>,
}
/// Buffer lines measured by the locale driver.
#[cfg(feature = "ui-tests")]
const BUFFER_FIT_IDS: [&str; 8] = ["settings-buffer-size", "settings-buffer-hint", "settings-buffer-change-hint",
    "settings-buffer-pending", "settings-buffer-output", "settings-buffer-input", "settings-buffer-failed", "settings-buffer-unsupported"];
/// Fixture device rows. An empty first entry is the localized default row
/// (`options` fills it from the dictionary); the rest are device names, data.
const OUTPUTS: &[&str] = &["", "MacBook Pro speakers", "Studio interface"];
fn input_channel_label(channel: usize) -> String {
    // The Settings selector already displays the device separately. All
    // shipped versions of the strip's label put its name after " · ".
    let mut label = crate::i18n::tv("player.voice.inputChannel", &[
        ("n", channel.to_string()), ("device", String::new()),
    ]);
    if let Some(channel) = label.strip_suffix(" · ") {
        label.truncate(channel.len());
    }
    label
}
/// `audioChannelLabel` in SettingsModal.tsx: the number, then the device's own
/// name for the channel unless that only repeats the number.
fn named_input_channel(names: &[String], index: usize) -> String {
    let label = input_channel_label(index + 1);
    let name = names.get(index).map_or("", |name| name.trim());
    let lower = name.to_lowercase();
    let rest = ["channel", "input", "output", "in"].iter()
        .find_map(|prefix| lower.strip_prefix(prefix)).unwrap_or(&lower);
    if name.is_empty() || rest.trim_start() == (index + 1).to_string() { label } else { format!("{label} · {name}") }
}
const INPUTS: &[&str] = &[
    "",
    "MacBook Pro microphone",
    "Studio interface · 2 ch",
];
/// What the preview says about a failed input: the typed text for the kinds Electron names, the generic
/// text with the detail for the rest, never a bare backend message.
fn mic_error_text(raw: &str) -> String {
    if raw.trim().is_empty() {
        return crate::i18n::t("settings.micPreview.failed");
    }
    match crate::voice_strip_model::mic_error_key(raw) {
        Some(key) => crate::i18n::t(key),
        None => format!("{} ({})", crate::i18n::t("settings.micPreview.unknown"), raw.trim()),
    }
}

/// A preview can change its phase or error without changing revision.
fn microphone_unchanged(old: &crate::microphone::View, new: &crate::microphone::View) -> bool {
    old.revision == new.revision && old.phase == new.phase && old.error == new.error
}

// Ballistics from the Electron kit's peak-meter-motion.ts. The canvas consumes
// a fixed-size snapshot so the meter does not allocate in its paint callback.
const METER_BRICKS: usize = 40;
#[derive(Clone, Copy)]
struct MicMeter {
    live: f32,
    peak: f32,
    hold: f32,
    trail: [f32; METER_BRICKS],
    last: Option<Instant>,
}

impl Default for MicMeter {
    fn default() -> Self {
        Self { live: -60., peak: -60., hold: 0., trail: [0.; METER_BRICKS], last: None }
    }
}

impl MicMeter {
    fn position(db: f32) -> f32 { (db + 60.) / 60. * METER_BRICKS as f32 }

    fn step(&mut self, target: f32, peak: f32, elapsed_ms: f32, reduced: bool) -> bool {
        let dt = elapsed_ms.clamp(0., 100.);
        let previous_hold = self.hold;
        let punched = peak > self.peak;
        let tau = if target > self.live { 20. } else { 110. };
        self.live = target + (self.live - target) * (-dt / tau).exp();
        if reduced || (self.live - target).abs() < 0.05 { self.live = target; }
        self.hold = (self.hold - elapsed_ms.max(0.)).max(0.);
        if peak > -60. && peak >= self.peak {
            self.peak = peak;
            self.hold = 1100.;
        } else if self.hold == 0. {
            self.peak = if reduced { peak } else { self.live.max(self.peak - 13. * (dt - previous_hold).max(0.) / 1000.) };
        }
        let end = Self::position(self.peak).ceil() as i32 - 1;
        let decay = (-dt / 450.).exp();
        for (index, brick) in self.trail.iter_mut().enumerate() {
            let distance = end - index as i32;
            let deposit = if punched && (1..14).contains(&distance) {
                (1. - distance as f32 / 14.).powf(1.7) * 0.32
            } else { 0. };
            let energy = (*brick * decay).max(deposit);
            *brick = if reduced || energy < 0.015 { 0. } else { energy };
        }
        self.live != target || self.peak > peak || self.trail.iter().any(|energy| *energy > 0.)
    }

    fn paint(self, bounds: Bounds<Pixels>, clipped: bool, window: &mut Window) {
        let gap = px(2.);
        let width = ((bounds.size.width - gap * (METER_BRICKS - 1) as f32) / METER_BRICKS as f32).max(px(0.));
        let live = Self::position(self.live);
        let peak = Self::position(self.peak).ceil() as i32 - 1;
        let color = |index| rgb(match index { 38.. => DANGER, 34..=37 => 0xffd05b, _ => SUCCESS });
        let brick = |index| Bounds::new(point(bounds.left() + (width + gap) * index as f32, bounds.top()), size(width, bounds.size.height));
        for index in 0..METER_BRICKS {
            let bounds = brick(index);
            let background = if clipped { rgb(DANGER).alpha(0.24) } else { rgb(FAINT).alpha(0.30) };
            window.paint_quad(fill(bounds, background).corner_radii(px(1.)));
            if self.trail[index] > 0. {
                window.paint_quad(fill(bounds, color(index).alpha(self.trail[index])).corner_radii(px(1.)));
            }
            let fraction = (live - index as f32).clamp(0., 1.);
            if fraction > 0. {
                window.paint_quad(fill(Bounds::new(bounds.origin, size(width * fraction, bounds.size.height)), color(index)).corner_radii(px(1.)));
            }
        }
        if peak >= 0 {
            let bounds = brick(peak as usize);
            let color = color(peak as usize);
            window.paint_drop_shadows(bounds, px(1.).into(), &[BoxShadow {
                color: color.into(), offset: point(px(0.), px(0.)), blur_radius: px(2.), spread_radius: px(0.), inset: false,
            }]);
            window.paint_quad(fill(bounds, color).corner_radii(px(1.)));
            window.paint_quad(fill(Bounds::new(bounds.origin, size(width, px(2.))), rgb(TEXT).alpha(0.45)).corner_radii(px(1.)));
        }
    }
}

#[cfg(test)]
#[::core::prelude::v1::test]
fn mic_meter_has_the_reference_attack_hold_and_trail() {
    let mut meter = MicMeter::default();
    assert!(!meter.step(-60., -60., 16., false));
    assert!(meter.step(-30., -3., 20., false));
    assert!((meter.live - (-30. - 30. / std::f32::consts::E)).abs() < 0.001);
    assert_eq!(meter.peak, -3.);
    assert!(meter.trail[36] > 0.);
    for _ in 0..10 { assert!(meter.step(-60., -60., 100., false)); }
    assert_eq!(meter.peak, -3.);
    assert!(meter.step(-60., -60., 100., false));
    assert_eq!(meter.peak, -3.);
    meter.step(-60., -60., 100., false);
    assert!((meter.peak - -4.3).abs() < 0.001);
    for _ in 0..100 { meter.step(-60., -60., 100., false); }
    assert!(!meter.step(-60., -60., 16., false));
}

#[cfg(test)]
#[::core::prelude::v1::test]
fn reduced_motion_peak_expires_after_one_full_hold_without_intermediate_frames() {
    let mut meter = MicMeter::default();
    assert!(!meter.step(-30., -3., 0., true));
    assert!(meter.step(-60., -60., 100., true));
    assert_eq!(meter.peak, -3.);
    assert!(!meter.step(-60., -60., meter.hold, true));
    assert_eq!(meter.peak, -60.);
}

impl SettingsScreen {
    pub fn new(_window: &mut Window, cx: &mut Context<Self>) -> Self {
        cx.bind_keys([
            KeyBinding::new("tab", NextFocus, Some("SingZSettings")),
            KeyBinding::new("shift-tab", PreviousFocus, Some("SingZSettings")),
        ]);
        let mut this = Self {
            update: None,
            scope: cx.focus_handle(), controls: Default::default(), focus_order: Default::default(),
            control_bounds: Default::default(), pending_focus: false, menu_index: None,
            pending_output_focus: false,
            menu_scroll: ScrollHandle::new(), typeahead: String::new(), typeahead_at: None,
            #[cfg(feature = "ui-tests")]
            inventory_revision: 0,
            window_height: px(0.),
            card_bounds: Default::default(),
            entrance: DialogEntrance::new(),
            field_bounds: Default::default(),
            #[cfg(feature = "ui-tests")]
            option_bounds: Default::default(),
            #[cfg(feature = "ui-tests")]
            field_labels: Default::default(),
            input_prefs: Default::default(),
            microphone: Default::default(),
            mic_meter: MicMeter::default(),
            mic_peak_wake: None,
            voice_shared: None,
            input_pref_error: None,
            native: !crate::integration::fixture_mode(),
            inventory: None,
            inventory_failed: false,
            output_uid: String::new(),
            output_fallback: None,
            route_error: None,
            route_busy: false,
            route_retrying: false,
            route_retry_failed: false,
            route_unloaded: true,
            route_buffer_frames: None,
            route_device: String::new(),
            route_sample_rate: None,
            route_latency_ms: None,
            provider: None,
            provider_renderer_revision: 0,
            provider_renderer_busy: true,
            provider_pending: false,
            provider_error: None,
            route_label: None,
            output: 0,
            input: 0,
            channel: 0,
            native_playback: true,
            voice: crate::voice_monitor_ui::Hub::new(Self::voice_enabled(), Self::monitor_platform(), Self::buffer_platform(), crate::voice_monitor_ui::GAIN_DEFAULT_DB),
            voice_pump: false,
            gain_seq: 0,
            buffer_saving: false,
            open_field: None,
            review_fixture: false,
            scroll: ScrollHandle::new(),
            graph_scroll: ScrollHandle::new(),
            diagnostics_open: false,
            playback_graph: None,
            graph_bounds: Default::default(),
            graph_viewport_bounds: Default::default(),
            graph_flow_bounds: Default::default(),
            graph_last_node_bounds: Default::default(),
            graph_last_connection_bounds: Default::default(),
        };
        this.voice_load(cx);
        this
    }
    /// Keep only immutable native graph presentation. A rejected/absent graph
    /// stays unavailable on the playback route, never a fabricated monitor chain.
    pub fn set_update(&mut self, update: Option<crate::updater_host::Snapshot>, cx: &mut Context<Self>) {
        if self.update != update {
            self.update = update;
            cx.notify();
        }
    }
    /// Electron's update states as Settings rows: status line, "Check now", the
    /// restart / download action when one applies, and the beta channel toggle.
    fn updates(&self, update: &crate::updater_host::Snapshot, cx: &mut Context<Self>) -> Div {
        use crate::{i18n::{t, tv}, updater_host::View};
        let status = match &update.view {
            View::None => t("update.state.none"),
            View::Checking => t("update.state.checking"),
            View::Available { version, .. } => tv("update.state.available", &[("version", version.clone())]),
            View::Downloading { version, percent } => tv("update.state.downloading", &[("version", version.clone()), ("percent", percent.to_string())]),
            View::Ready { version } => tv("update.state.ready", &[("version", version.clone())]),
            View::Error { message } => tv("update.state.error", &[("message", message.clone())]),
        };
        let busy = matches!(update.view, View::Checking | View::Downloading { .. });
        let action = match &update.view {
            View::Ready { .. } => Some(t("app.update.restart")),
            View::Available { version, .. } => Some(tv("app.update.get", &[("version", version.clone())])),
            _ => None,
        };
        div().mt(px(16.)).flex().flex_col().gap(px(6.))
            .child(div().text_size(px(13.)).font_family("SingZ Display 800").child(t("update.settings.title")))
            .child(div().text_size(px(11.)).text_color(rgb(DIM)).child(tv("update.settings.version", &[("version", crate::updater_host::running_version())])))
            .child(div().id("settings-update-status").role(Role::Status).aria_label(status.clone()).text_size(px(12.)).text_color(rgb(TEXT)).child(status))
            .when_some(update.rolled_back.clone(), |d, version| d.child(div().text_size(px(11.)).text_color(rgb(DANGER)).child(tv("update.state.rolledBack", &[("version", version)]))))
            .child(div().flex().gap(px(8.))
                .child(self.control("settings-update-check", ghost_pill("settings-update-check", t("update.settings.check")), !busy, cx))
                .when_some(action, |d, label| d.child(self.control("settings-update-install", ghost_pill("settings-update-install", label), true, cx))))
            .child(self.check_row("settings-update-beta", t("update.settings.beta"), update.beta, cx))
    }
    pub fn set_playback_status(&mut self, status: Option<&crate::integration::Status>, cx: &mut Context<Self>) {
        self.set_effective_output(status.map(|status| status.output_uid.as_str()), cx);
        let unloaded = status.is_none_or(|s| s.training_only || s.state == 0);
        let route = status.filter(|s| !unloaded && !s.physical_output_released);
        let device = route.map_or("", |s| s.output_label.as_str());
        let rate = route.and_then(|s| s.output_sample_rate);
        let buffer_frames = route.and_then(|s| s.output_buffer_frames);
        let latency = route.and_then(|s| s.presentation_latency_frames).zip(rate)
            .map(|(frames, rate)| ((frames / rate) * 1000.).round().max(1.));
        if self.route_unloaded != unloaded || self.route_buffer_frames != buffer_frames
            || self.route_device != device || self.route_sample_rate != rate || self.route_latency_ms != latency
        {
            self.route_unloaded = unloaded;
            self.route_buffer_frames = buffer_frames;
            self.route_device.clear();
            self.route_device.push_str(device);
            self.route_sample_rate = rate;
            self.route_latency_ms = latency;
            cx.notify();
        }
        let next = status.filter(|s| !s.training_only && !s.empty_project && s.graph_generation != 0 && s.state != 0)
            .map(|s| PlaybackGraphView { generation: s.graph_generation, state: s.state,
                transport_state: s.transport_state, graph: s.graph_snapshot.clone(), error: s.graph_error.clone() });
        if self.playback_graph != next {
            if self.playback_graph.as_ref().map(|s|s.generation) != next.as_ref().map(|s|s.generation) {
                self.graph_scroll.set_offset(point(px(0.),px(0.)));
            }
            self.playback_graph = next;
            cx.notify();
        }
    }
    fn playback_node_copy(node: &crate::playback_graph::Node) -> (String, String) {
        let buses = |channels: &[u32]| if channels.is_empty() { "none".into() } else {
            channels.iter().map(|channels|format!("{channels} ch")).collect::<Vec<_>>().join(" · ")
        };
        (format!("{} in ({}) · {} out ({})",node.input_bus_count,buses(&node.input_bus_channels),node.output_bus_count,buses(&node.output_bus_channels)),
         format!("{} · type {}:{} v{} · latency {} + {} = {} frames",node.role,node.type_high,node.type_low,node.schema_version,node.arrival_latency_frames,node.intrinsic_latency_frames,node.output_latency_frames))
    }
    fn playback_connection_copy(graph: &crate::playback_graph::Snapshot, connection: &crate::playback_graph::Connection) -> (String, String) {
        let label = |id| graph.nodes.iter().find(|node|node.id==id).expect("validated native graph connection").label.as_str();
        (format!("{} OUT {} ({} ch) → {} IN {} ({} ch)",label(connection.source_node_id),connection.source_bus+1,connection.source_channels,
            label(connection.destination_node_id),connection.destination_bus+1,connection.destination_channels),
         format!("{} → {} FRAMES · {} COMPENSATION FRAME{}",connection.source_output_latency_frames,connection.destination_arrival_latency_frames,
            connection.compensation_frames,if connection.compensation_frames==1{""}else{"S"}))
    }
    /// The visible node-row region uses measured flow and viewport bounds;
    /// connection rows can extend below it without pulling Tab focus past nodes.
    fn graph_node_viewport(&self) -> Option<Bounds<Pixels>> {
        let viewport=self.graph_viewport_bounds.get()?;
        let flow=self.graph_flow_bounds.get()?;
        Some(Bounds::new(point(viewport.left(),flow.top()),size(viewport.size.width,flow.size.height)))
    }
    #[cfg(feature="ui-tests")]
    pub fn graph_ui_state(&self) -> serde_json::Value {
        let bounds=|b:Option<Bounds<Pixels>>|b.map(|b|[f32::from(b.left()),f32::from(b.top()),f32::from(b.size.width),f32::from(b.size.height)]);
        let view=self.playback_graph.as_ref();
        let graph=view.and_then(|v|v.graph.as_deref());
        let rendered_nodes:Vec<_>=graph.into_iter().flat_map(|g|&g.nodes).map(|node| {
            let (value,detail)=Self::playback_node_copy(node);
            serde_json::json!({"id":node.id.to_string(),"kind":node.kind,"label":node.label,"value":value,"detail":detail})
        }).collect();
        let rendered_connections:Vec<_>=graph.into_iter().flat_map(|g|&g.connections).map(|connection| {
            let (route,latency)=Self::playback_connection_copy(graph.unwrap(),connection);
            serde_json::json!({"sourceNodeId":connection.source_node_id.to_string(),"destinationNodeId":connection.destination_node_id.to_string(),
                "sourceBus":connection.source_bus,"destinationBus":connection.destination_bus,"route":route,"latency":latency})
        }).collect();
        // The unloaded Settings screen still shows the monitor controls.
        // Keep the driver's mode name while reporting no playback graph.
        serde_json::json!({"mode":if view.is_some(){"playback"}else{"monitor"},"available":graph.is_some(),
            "generation":view.map(|v|v.generation.to_string()),"state":view.map(|v|v.state),"transportState":view.map(|v|v.transport_state),
            "graph":graph,"error":view.and_then(|v|v.error.as_deref()),"renderedNodes":rendered_nodes,"renderedConnections":rendered_connections,
            "graphBounds":bounds(self.graph_bounds.get()),"viewportBounds":bounds(self.graph_node_viewport()),
            "fullViewportBounds":bounds(self.graph_viewport_bounds.get()),"flowBounds":bounds(self.graph_flow_bounds.get()),"lastNodeBounds":bounds(self.graph_last_node_bounds.get()),
            "lastConnectionBounds":bounds(self.graph_last_connection_bounds.get()),"settingsModalViewportBounds":bounds(Some(self.scroll.bounds())),
            "graphScrollOffset":[f32::from(self.graph_scroll.offset().x),f32::from(self.graph_scroll.offset().y)],
            "verticalScrollOffset":[f32::from(self.scroll.offset().x),f32::from(self.scroll.offset().y)]})
    }
    pub fn clear_input_pref_error(&mut self, cx: &mut Context<Self>) {
        if self.input_pref_error.take().is_some() { cx.notify(); }
    }
    pub fn input_pref_error(&mut self, error: String, cx: &mut Context<Self>) {
        if self.input_pref_error.as_deref() == Some(error.as_str()) { return; }
        self.input_pref_error = Some(error);
        cx.notify();
    }
    pub fn set_input_prefs(&mut self, prefs: crate::microphone::Prefs, cx: &mut Context<Self>) {
        if self.input_prefs == prefs { return; }
        self.channel = prefs.channel;
        self.input_prefs = prefs;
        self.input_pref_error = None;
        self.sync_route();
        self.voice_kick(cx);
        cx.notify();
    }
    // ---- Live monitor and buffer size (ADR 0019, WP5) ----
    /// Whether this run may talk to the audio helper for monitoring and buffer sizes. Review
    /// fixtures and the drivers that run without capture never do, unless the voice driver asks.
    fn voice_enabled() -> bool {
        !crate::integration::fixture_mode()
            && (gated_env!("SINGZ_GPUI_TEST_NO_CAPTURE").is_none() || gated_env!("SINGZ_GPUI_VOICE_MONITOR_TEST").is_some())
    }
    /// The live monitor runs on macOS CoreAudio. The voice driver can pretend otherwise to
    /// exercise the Linux and Windows branch on the Mac.
    fn platform_is_other() -> bool {
        gated_env!("SINGZ_GPUI_VOICE_PLATFORM").is_some_and(|v| v == "other")
    }
    fn monitor_platform() -> bool {
        cfg!(target_os = "macos") && !Self::platform_is_other()
    }
    fn buffer_platform() -> bool {
        cfg!(target_os = "macos") && !Self::platform_is_other()
    }
    /// The saved buffer map and monitor level, read off the UI thread.
    fn voice_load(&mut self, cx: &mut Context<Self>) {
        if !self.native { return; }
        let read = cx.background_spawn(async move {
            (crate::audio_devices::buffer_preferences().unwrap_or_default(), crate::audio_devices::voice_monitor_gain().ok())
        });
        cx.spawn(async move |this, cx| {
            let (saved, gain) = read.await;
            let _ = this.update(cx, |s, cx| {
                if let Some(gain) = gain { s.voice.monitor.set_gain_loaded(gain); }
                s.voice.loaded(saved);
                s.voice_kick(cx);
                cx.notify();
            });
        }).detach();
    }
    /// Settings asks the helper how the audio buffers stand. Monitoring follows the Voice track.
    pub fn set_visible(&mut self, visible: bool, cx: &mut Context<Self>) {
        if !visible { self.mic_peak_wake = None; }
        if self.voice.set_visible(visible) {
            self.sync_route();
            self.voice_kick(cx);
            cx.notify();
        }
    }
    /// The input the Speaker monitors: the chosen microphone (else the system's) and its channel.
    fn sync_route(&mut self) {
        let route = self.inventory.as_ref().and_then(|inventory| {
            let uid = if self.input_prefs.input.is_empty() { &inventory.default_input } else { &self.input_prefs.input };
            let device = inventory.devices.iter().find(|d| &d.uid == uid && self.input_prefs.channel < d.inputs)?;
            Some(crate::voice_monitor_ui::Route { uid: device.uid.clone(), channel: self.input_prefs.channel as u32 })
        });
        self.voice.monitor.set_route(route);
    }
    /// Sends what the voice state wants sent and keeps the reply timer running while it must.
    fn voice_kick(&mut self, cx: &mut Context<Self>) {
        let (commands, changed) = self.voice.step(Instant::now());
        for (tag, command) in commands { cx.emit(SettingsEvent::Voice(tag, command)); }
        if changed { cx.notify(); cx.emit(SettingsEvent::VoiceChanged); }
        if self.voice.active() && !self.voice_pump {
            self.voice_pump = true;
            cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_millis(25)).await;
                    let Ok(more) = this.update(cx, |s, cx| {
                        let (commands, changed) = s.voice.step(Instant::now());
                        for (tag, command) in commands { cx.emit(SettingsEvent::Voice(tag, command)); }
                        if changed { cx.notify(); cx.emit(SettingsEvent::VoiceChanged); }
                        s.voice_pump = s.voice.active();
                        s.voice_pump
                    }) else { break };
                    if !more { break; }
                }
            }).detach();
        }
    }
    /// The host's answer to a `SettingsEvent::Voice`: the receiver of the queued request, or why it was refused.
    pub fn voice_sent(&mut self, tag: crate::voice_monitor_ui::Tag, result: Result<crate::voice::Responses, String>, cx: &mut Context<Self>) {
        if self.voice.sent(tag, result, Instant::now()) { cx.notify(); cx.emit(SettingsEvent::VoiceChanged); }
        self.voice_kick(cx);
    }
    /// The live monitor as the Voice track and the title-bar chip draw it.
    pub fn voice_view(&self) -> crate::voice_monitor_ui::View {
        let (input, output) = self.voice_names();
        self.voice.monitor.view(input.as_deref(), output.as_deref())
    }
    fn voice_names(&self) -> (Option<String>, Option<String>) {
        self.inventory.as_ref().map(|inv| {
            let name = |uid: &str, input: bool| inv.devices.iter().find(|d| d.uid == uid && (if input { d.inputs > 0 } else { d.outputs > 0 })).map(|d| d.label.clone());
            let input = if self.input_prefs.input.is_empty() { &inv.default_input } else { &self.input_prefs.input };
            let output = if self.output_uid.is_empty() { &inv.default_output } else { &self.output_uid };
            (name(input, true), name(output, false))
        }).unwrap_or((None, None))
    }
    /// The Speaker, wherever it is drawn.
    pub fn voice_toggle(&mut self, cx: &mut Context<Self>) {
        if self.voice.monitor.toggle() { self.voice_kick(cx); }
    }
    /// The level fader, wherever it is drawn. The latest move is what the helper gets and what is saved.
    pub fn voice_set_gain(&mut self, db: f64, cx: &mut Context<Self>) {
        self.voice.monitor.set_gain(db);
        self.voice_gain_changed(cx);
        self.voice_kick(cx);
        cx.notify();
        cx.emit(SettingsEvent::VoiceChanged);
    }
    /// The monitor is running; the player's meter and chip follow it.
    pub fn voice_on(&self) -> bool { self.voice.monitor.on() }
    /// The Voice strip's input picker: the same preference the Audio section saves.
    pub fn choose_input(&mut self, uid: String, channel: usize, cx: &mut Context<Self>) {
        if !self.native { return; }
        self.input_prefs.input = uid;
        self.input_prefs.channel = channel;
        self.channel = channel;
        // The monitor follows the input the singer hears: probe the new route before the Speaker is used.
        self.sync_route();
        self.voice_kick(cx);
        cx.emit(SettingsEvent::InputPrefs(self.input_prefs.clone()));
        cx.notify();
    }
    /// The chip's click: stop the monitor if it is running or starting.
    pub fn voice_stop(&mut self, cx: &mut Context<Self>) {
        if self.voice.monitor.on() || self.voice.monitor.starting() { self.voice_toggle(cx); }
    }
    /// The saved monitor level, written after the slider settles.
    fn voice_gain_saved(&self, cx: &mut Context<Self>) {
        if !self.native { return; }
        let db = self.voice.monitor.gain_db();
        cx.background_spawn(async move { let _ = crate::audio_devices::save_voice_monitor_gain(db); }).detach();
    }
    /// Devices whose buffer is set together: the chosen (else default) output and input.
    fn buffer_targets(&self) -> Vec<String> {
        self.inventory.as_ref().map(|inv| crate::audio_buffer::target_uids(inv, &self.output_uid, &self.input_prefs.input)).unwrap_or_default()
    }
    fn buffer_view(&self) -> crate::voice_monitor_ui::BufferView {
        let targets = self.buffer_targets();
        let devices: Vec<&crate::audio_devices::Device> = self.inventory.as_ref()
            .map(|inv| targets.iter().filter_map(|uid| inv.devices.iter().find(|d| &d.uid == uid)).collect()).unwrap_or_default();
        let mut view = crate::voice_monitor_ui::buffer_view(self.voice.saved(), &targets, &devices, self.voice.buffer_status(),
            self.voice.buffer_busy() || self.buffer_saving, self.voice.buffers_supported());
        if !Self::voice_enabled() && !self.voice.buffers_supported() { view.enabled = false; }
        view
    }
    fn choose_buffer(&mut self, index: usize, cx: &mut Context<Self>) {
        let view = self.buffer_view();
        let Some(&(frames, _)) = view.options.get(index) else { return; };
        if !view.enabled { return; }
        let targets = self.buffer_targets();
        self.buffer_saving = true;
        cx.notify();
        let saved = cx.background_spawn(async move { crate::audio_devices::save_buffer_size(&targets, frames).map_err(|e| e.to_string()) });
        cx.spawn(async move |this, cx| {
            let result = saved.await;
            let _ = this.update(cx, |s, cx| {
                s.buffer_saving = false;
                match result {
                    Ok(map) => s.voice.saved_map(map),
                    Err(error) => s.route_error = Some(error),
                }
                s.voice_kick(cx);
                cx.notify();
            });
        }).detach();
    }
    /// The Voice strip's input level while it holds the microphone, `None` when it lets go; the
    /// preview then shows that level instead of fighting the strip for the device.
    pub fn set_voice_shared(&mut self, level: Option<f64>, cx: &mut Context<Self>) {
        let rounded = level.map(|db| db.round());
        if self.voice_shared.map(f64::round) == rounded { return; }
        self.voice_shared = level;
        cx.notify();
    }
    pub fn set_microphone(&mut self, view: crate::microphone::View, cx: &mut Context<Self>) {
        if microphone_unchanged(&self.microphone, &view) { return; }
        self.microphone = view;
        cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn field_bounds(&self, id: &str) -> Option<Bounds<Pixels>> {
        self.field_bounds.borrow().get(id).copied()
    }
    #[cfg(feature = "ui-tests")]
    pub fn option_bounds(&self, id: &'static str, index: usize) -> Option<Bounds<Pixels>> {
        self.option_bounds.borrow().get(&(id, index)).copied()
    }
    #[cfg(feature = "ui-tests")]
    pub fn field_label(&self, id: &str) -> Option<String> {
        self.field_labels.borrow().get(id).cloned()
    }
    #[cfg(feature = "ui-tests")]
    pub fn input_preferences_snapshot(&self) -> (crate::microphone::Prefs, Option<String>) {
        (self.input_prefs.clone(), self.input_pref_error.clone())
    }
    #[cfg(feature = "ui-tests")]
    pub fn native_snapshot(
        &self,
    ) -> (
        Option<crate::audio_devices::Inventory>,
        String,
        bool,
        Option<String>,
    ) {
        (
            self.inventory.clone(),
            self.output_uid.clone(),
            self.route_busy,
            self.output_route_error(),
        )
    }
    pub fn output_uid(&self) -> String { self.output_uid.clone() }
    pub fn set_provider_state(&mut self, snapshot: Option<&crate::integration::ProviderSnapshot>, renderer_revision:u64, renderer_busy:bool, pending:bool, cx:&mut Context<Self>) {
        let changed=self.provider.as_ref().map(|s|s.revision)!=snapshot.map(|s|s.revision)
            ||self.provider_renderer_revision!=renderer_revision||self.provider_renderer_busy!=renderer_busy||self.provider_pending!=pending;
        if changed {
            if self.provider.as_ref().map(|s|s.revision)!=snapshot.map(|s|s.revision) {
                self.provider_error=snapshot.and_then(|s|s.error.clone());
            }
            self.provider=snapshot.cloned();self.provider_renderer_revision=renderer_revision;
            self.provider_renderer_busy=renderer_busy;self.provider_pending=pending;
            if !self.field_enabled("settings-provider")&&self.open_field==Some("settings-provider") {
                self.open_field=None;self.menu_index=None;self.typeahead.clear();
            }
            cx.notify();
        }
    }
    pub fn provider_failed(&mut self,error:String,cx:&mut Context<Self>) {if self.provider_error.as_deref()==Some(error.as_str())&&!self.provider_pending{return;}self.provider_error=Some(error);self.provider_pending=false;cx.notify();}
    fn windows_provider(&self)->bool {
        cfg!(windows)||self.provider.as_ref().and_then(|s|s.availability.as_ref()).is_some_and(|p|p.platform=="win32")
    }
    #[cfg(feature="ui-tests")]
    pub fn provider_ui_state(&self,window:&Window)->serde_json::Value {
        let snapshot=self.provider.as_ref();
        let availability=snapshot.and_then(|s|s.availability.as_ref()).map(|a|serde_json::json!({
            "platform":a.platform,"defaultProvider":a.default_provider.as_str(),
            "providers":a.providers.iter().map(|p|serde_json::json!({"id":p.id.as_str(),"label":p.label,"compiled":p.compiled,"available":p.available,"detail":p.detail,"errorCode":p.error_code})).collect::<Vec<_>>()
        }));
        let bounds=|b:Bounds<Pixels>|[f32::from(b.left()),f32::from(b.top()),f32::from(b.size.width),f32::from(b.size.height)];
        let focused=self.focus_order.borrow().iter().copied().find(|id|self.controls.borrow().get(id).is_some_and(|f|f.is_focused(window)));
        serde_json::json!({"visible":self.windows_provider(),"selected":snapshot.map(|s|s.selected.as_str()),"availability":availability,
            "enabled":self.field_enabled("settings-provider"),"pending":self.provider_pending,"error":self.provider_error,
            "canChange":snapshot.is_some_and(|s|s.can_change),"rendererBusy":self.provider_renderer_busy,
            "rendererRevision":self.provider_renderer_revision,"snapshotRendererRevision":snapshot.map(|s|s.renderer_revision),
            "revision":snapshot.map(|s|s.revision),"epoch":snapshot.map(|s|s.epoch),"request":snapshot.map(|s|s.request),
            "openField":self.open_field,"menuIndex":self.menu_index,"focusedControl":focused,
            "bounds":self.control_bounds.borrow().get("settings-provider").copied().map(bounds),
            "options":(0..2).map(|i|serde_json::json!({"index":i,"disabled":self.option_disabled("settings-provider",i),"bounds":self.option_bounds("settings-provider",i).map(bounds)})).collect::<Vec<_>>()})
    }
    pub fn route_applying(&mut self, cx: &mut Context<Self>) {
        if self.route_busy && self.route_error.is_none() { return; }
        self.route_busy = true;
        self.route_error = None;
        self.route_retry_failed = false;
        cx.notify();
    }
    pub fn route_failed(&mut self, error: String, cx: &mut Context<Self>) {
        if self.route_error.as_deref() == Some(error.as_str()) && !self.route_busy { return; }
        self.route_error = Some(error);
        self.route_busy = false;
        self.route_retry_failed = self.route_retrying;
        self.route_retrying = false;
        cx.notify();
    }
    pub fn input_availability(&self) -> Option<bool> {
        self.inventory.as_ref().map(|inventory| {
            inventory.devices.iter().any(|device| device.inputs > 0)
        })
    }
    pub fn set_inventory(
        &mut self,
        result: Result<crate::audio_devices::Inventory, String>,
        cx: &mut Context<Self>,
    ) {
        self.inventory_failed = result.is_err();
        #[cfg(feature = "ui-tests")]
        { self.inventory_revision += 1; }
        match result {
            Ok(inventory) => {
                self.inventory = Some(inventory);
                self.sync_route();
                self.voice.monitor.reprobe();
                self.voice_kick(cx);
            }
            Err(error) => {
                if self.windows_provider() {self.inventory=None;}
                self.route_error=Some(error);
            },
        }
        cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn inventory_revision(&self) -> u64 { self.inventory_revision }
    /// Puts the monitor and buffer lines into their longest states so the locale driver can measure
    /// them: `on` shows a late route with every note and the hint; otherwise the longest typed reason
    /// and an unsupported, pending and failed buffer.
    #[cfg(feature = "ui-tests")]
    pub fn set_voice_fixture(&mut self, on: Option<bool>, longest_reason: Option<crate::voice_monitor_ui::Reason>, cx: &mut Context<Self>) {
        self.voice.fixture(on, longest_reason);
        cx.notify();
        cx.emit(SettingsEvent::VoiceChanged);
    }
    /// Where each buffer line was laid out, against the page's own viewport.
    #[cfg(feature = "ui-tests")]
    pub fn buffer_fit(&self) -> serde_json::Value {
        let ids = BUFFER_FIT_IDS;
        let viewport = self.scroll.bounds();
        let rows: Vec<_> = ids.iter().filter_map(|id| self.field_bounds(id).map(|b| serde_json::json!({
            "id": id, "left": f32::from(b.left()), "right": f32::from(b.right()), "top": f32::from(b.top()), "bottom": f32::from(b.bottom()),
            "width": f32::from(b.size.width), "height": f32::from(b.size.height),
        }))).collect();
        serde_json::json!({"viewport": [f32::from(viewport.left()), f32::from(viewport.top()), f32::from(viewport.right()), f32::from(viewport.bottom())], "rows": rows})
    }
    #[cfg(feature = "ui-tests")]
    pub fn monitor_active_or_pending(&self) -> bool {
        self.voice.monitor.on() || self.voice.monitor.starting() || self.voice.monitor.stopping()
    }
    /// What the voice driver reads: monitor and buffer state, and the words drawn for them.
    #[cfg(feature = "ui-tests")]
    pub fn voice_snapshot(&self) -> serde_json::Value {
        let names = (None, None);
        let view = self.voice.monitor.view(names.0, names.1);
        let buffer = self.buffer_view();
        let mut value = self.voice.snapshot();
        value["view"] = serde_json::json!({
            "on": view.on, "pending": view.pending, "enabled": view.enabled, "label": view.label, "state": view.state,
            "reason": view.reason.map(|r| r.token()), "reasonText": view.reason_text, "gainText": view.gain_text,
            "badge": view.badge.as_ref().map(|b| b.0.clone()), "badgeTip": view.badge.as_ref().map(|b| b.1.clone()),
            "warnings": view.warnings, "hint": view.hint,
        });
        value["buffer"]["view"] = serde_json::json!({
            "enabled": buffer.enabled, "options": buffer.options, "selected": buffer.selected, "placeholder": buffer.placeholder,
            "notes": buffer.notes.iter().map(|n| serde_json::json!({"id": n.id, "text": n.text, "warn": n.warn})).collect::<Vec<_>>(),
            "targets": self.buffer_targets(), "saving": self.buffer_saving,
        });
        value
    }
    pub fn confirm_route(&mut self, label: String, cx: &mut Context<Self>) {
        if self.route_label.as_deref() == Some(label.as_str()) { return; }
        self.route_label = Some(label);
        cx.notify();
    }
    pub fn set_effective_output(&mut self, effective: Option<&str>, cx: &mut Context<Self>) {
        // A direct selection publishes its saved UID with the route receipt.
        // Ordinary telemetry can reach the UI before that preference receipt.
        if self.route_busy && effective.is_some() { return; }
        let fallback = effective.map(|uid| !self.output_uid.is_empty() && !uid.is_empty() && self.output_uid != uid);
        if self.output_fallback != fallback {
            self.output_fallback = fallback;
            cx.notify();
        }
    }
    pub fn output_uses_default_for_missing_device(&self) -> bool {
        self.output_fallback.unwrap_or_else(|| {
            let provider = self.provider.as_ref().map_or_else(
                crate::audio_devices::Provider::platform_default, |snapshot| snapshot.selected);
            !self.output_uid.is_empty()
                && crate::audio_devices::validate_output_uid(provider, &self.output_uid, self.windows_provider()).is_ok()
                && self.inventory.as_ref().is_some_and(|inventory| {
                    inventory.output(&self.output_uid).is_err() && inventory.output("").is_ok()
                })
        })
    }
    pub fn output_fallback_message() -> String {
        format!("{} {}", crate::i18n::t("app.output.missingDefault"), crate::i18n::t("settings.route.retryNextStart"))
    }
    fn output_route_error(&self) -> Option<String> {
        self.route_error.clone().or_else(|| {
            let inventory = self.inventory.as_ref()?;
            if self.output_uses_default_for_missing_device() { return None; }
            inventory.output(&self.output_uid).err().map(|error| error.to_string())
        })
    }
    pub fn set_route(
        &mut self,
        uid: String,
        label: Option<String>,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if self.output_uid == uid && self.route_label == label && self.route_error == error && !self.route_busy { return; }
        if self.output_uid != uid { self.output_fallback = None; }
        self.output_uid = uid;
        self.route_label = label.or_else(|| self.route_label.take());
        self.route_retry_failed = self.route_retrying && error.is_some();
        self.route_error = error;
        self.route_busy = false;
        self.route_retrying = false;
        cx.notify();
    }
    /// The first dropdown row, which selects the system's own choice.
    fn default_row() -> String {
        crate::i18n::t("settings.common.systemDefault")
    }
    fn options(&self, id: &str, defaults: &[&str]) -> Vec<(String, String)> {
        if id == "settings-channel" && (!self.native || self.inventory.is_some()) {
            return (0..self.input_channels())
                .map(|index| (index.to_string(), named_input_channel(self.input_channel_names(), index)))
                .collect();
        }
        if id=="settings-buffer-size" {
            return self.buffer_view().options.into_iter().map(|(frames, text)| (frames.to_string(), text)).collect();
        }
        if id=="settings-provider" {return vec![("wasapi".into(),crate::i18n::t("settings.windows.wasapiOption")),("asio".into(),"ASIO".into())];}
        if !self.native {
            return defaults
                .iter()
                .enumerate()
                .map(|(index, s)| {
                    let label = if index == 0 && s.is_empty() {
                        Self::default_row()
                    } else {
                        s.to_string()
                    };
                    (String::new(), label)
                })
                .collect();
        }
        let Some(inventory) = &self.inventory else {
            return vec![(String::new(), crate::i18n::t("settings.output.loadingDevices"))];
        };
        let devices = match id {
            "settings-output" => Some(false),
            "settings-input" => Some(true),
            _ => None,
        };
        if let Some(input) = devices {
            let mut options = vec![(String::new(), Self::default_row())];
            let devices:Vec<_>=if input {inventory.devices.iter().filter(|d|d.inputs>0).collect()}
                else {inventory.playback_outputs().collect()};
            options.extend(
                devices.into_iter()
                    .map(|d| {
                        (
                            d.uid.clone(),
                            if input {
                                format!("{} · {} {}", d.label, d.inputs, crate::i18n::t("settings.mic.channelsUnit"))
                            } else {
                                d.label.clone()
                            },
                        )
                    }),
            );
            if id == "settings-input"
                && !self.input_prefs.input.is_empty()
                && !options
                    .iter()
                    .any(|(uid, _)| uid == &self.input_prefs.input)
            {
                options.push((
                    self.input_prefs.input.clone(),
                    crate::i18n::t("settings.common.savedDeviceMissing"),
                ));
            }
            if id == "settings-output" {
                retain_saved_output(&mut options, &self.output_uid);
            }
            return options;
        }
        Vec::new()
    }
    fn input_channels(&self) -> usize {
        if !self.native {
            return if self.input == 2 { 2 } else { 1 };
        }
        if self.microphone.fixture && self.microphone.phase == crate::microphone::Phase::Live {
            return self.microphone.channels.max(1);
        }
        self.input_device().map_or(1, |d| d.inputs.max(1))
    }
    fn input_device(&self) -> Option<&crate::audio_devices::Device> {
        let inventory = self.inventory.as_ref()?;
        let uid = if self.input_prefs.input.is_empty() {
            &inventory.default_input
        } else {
            &self.input_prefs.input
        };
        inventory.devices.iter().find(|d| &d.uid == uid)
    }
    fn input_channel_names(&self) -> &[String] {
        if !self.native { return &[]; }
        self.input_device().map_or(&[], |d| &d.input_labels)
    }
    /// The capture runner supplies the same sample inventory and startup state to both apps.
    /// This changes display metadata only; it never starts hardware or an asynchronous job.
    #[cfg(feature = "ui-tests")]
    pub fn set_review_fixture(&mut self, enabled: bool) {
        self.review_fixture = enabled;
    }
    #[cfg(feature = "ui-tests")]
    pub fn smoke_snapshot(&self) -> (usize, bool, f32, f32, Option<&'static str>) {
        (
            self.output,
            self.native_playback,
            self.voice.monitor.gain_db() as f32,
            f32::from(self.scroll.offset().y),
            self.open_field,
        )
    }
    /// A production modal mounts fresh when reopened: reset transient scroll/menu state,
    /// retaining the host-owned audio draft preferences.
    pub fn on_open(&mut self, cx: &mut Context<Self>) {
        self.card_bounds.set(None);
        self.entrance = DialogEntrance::new();
        self.mic_meter = MicMeter::default();
        self.mic_peak_wake = None;
        self.open_field = None;
        self.menu_index = None;
        self.typeahead.clear();
        self.pending_focus = true;
        self.pending_output_focus = false;
        self.diagnostics_open = false;
        self.scroll.set_offset(point(px(0.), px(0.)));
        self.graph_scroll.set_offset(point(px(0.), px(0.)));
        cx.notify();
    }
    pub fn card_contains(&self, position: Point<Pixels>) -> bool {
        self.card_bounds.get().is_none_or(|bounds| bounds.contains(&position))
    }
    pub fn request_output_focus(&mut self, cx: &mut Context<Self>) {
        self.pending_output_focus = true;
        cx.notify();
    }
    pub fn dismiss_popup(&mut self, cx: &mut Context<Self>) -> bool {
        if self.open_field.take().is_some() {
            self.menu_index = None;
            self.typeahead.clear();
            cx.notify();
            true
        } else {
            false
        }
    }
    fn label(text: impl Into<SharedString>) -> Div {
        div()
            .mt(px(14.))
            .mb(px(6.))
            .text_size(px(12.))
            .line_height(px(14.))
            .text_color(rgb(DIM))
            .child(text.into())
    }
    fn hint(text: impl Into<SharedString>) -> Div {
        div()
            .mt(px(8.))
            .text_size(px(13.5))
            .line_height(px(22.275))
            .text_color(rgb(DIM))
            .child(text.into())
    }
    fn mono(text: impl Into<SharedString>) -> Div {
        div()
            .font_family("SingZ Mono 400")
            .text_size(px(10.))
            .line_height(px(14.))
            .text_color(rgb(FAINT))
            .child(text.into())
    }
    fn strip(padding: f32) -> Div {
        div()
            .mt(px(14.))
            .p(px(padding))
            .rounded(px(11.))
            .border_1()
            .border_color(rgba(LINE))
            .bg(rgb(PANEL_DEEP).alpha(if padding == 12. { 0.84 } else { 0.88 }))
    }
    fn field_options(&self, id: &'static str) -> Vec<(String, String)> {
        self.options(id, match id {
            "settings-output" => OUTPUTS,
            "settings-input" => INPUTS,
            _ => &[],
        })
    }
    fn field_enabled(&self, id: &str) -> bool {
        match id {
            "settings-provider"=>self.windows_provider()&&!self.provider_pending&&!self.provider_renderer_busy
                &&self.provider.as_ref().is_some_and(|s|s.can_change&&s.renderer_revision==self.provider_renderer_revision),
            "settings-buffer-size" => self.buffer_view().enabled,
            "settings-output" => (!self.native || !self.route_busy)&&!self.provider_pending,
            _ => true,
        }
    }
    fn option_disabled(&self, id: &str, index: usize) -> bool {
        match id {
            "settings-provider"=>{
                let id=match index {0=>"wasapi",1=>"asio",_=>return true};
                !self.provider.as_ref().and_then(|s|s.availability.as_ref())
                    .and_then(|p|p.providers.iter().find(|p|p.id.as_str()==id)).is_some_and(|p|p.available)
            },
            _ => false,
        }
    }
    fn selected_option(&self, id: &str, options: &[(String, String)]) -> usize {
        if id=="settings-buffer-size" {
            return self.buffer_view().selected.unwrap_or(options.len());
        }
        if id=="settings-provider" {
            return self.provider.as_ref().map(|s|options.iter().position(|(id,_)|s.selected.as_str()==id).unwrap_or(options.len())).unwrap_or(0);
        }
        if self.native {
            let uid = match id {
                "settings-output" => Some(&self.output_uid),
                "settings-input" => Some(&self.input_prefs.input),
                _ => None,
            };
            if let Some(uid) = uid { return options.iter().position(|(key, _)| key == uid).unwrap_or(0); }
        }
        match id {
            "settings-output" => self.output,
            "settings-input" => self.input,
            "settings-channel" => self.channel,
            _ => 0,
        }
    }
    fn register_control(&self, id: &'static str, enabled: bool, cx: &mut Context<Self>) -> FocusHandle {
        let focus = self.controls.borrow_mut().entry(id).or_insert_with(|| cx.focus_handle()).clone();
        if enabled { self.focus_order.borrow_mut().push(id); }
        focus
    }
    fn probe_control(&self, id: &'static str, control: Stateful<Div>) -> Stateful<Div> {
        let bounds = self.control_bounds.clone();
        #[cfg(feature = "ui-tests")]
        let fields = self.field_bounds.clone();
        control.relative().child(canvas(move |b, _, _| {
            #[cfg(feature = "ui-tests")]
            { fields.borrow_mut().insert(id, b); }
            bounds.borrow_mut().insert(id, b); b
        }, |_, _, _, _| {}).absolute().inset_0())
    }
    fn control(&self, id: &'static str, control: Stateful<Div>, enabled: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let focus = self.register_control(id, enabled, cx);
        let weak = cx.entity().downgrade();
        self.probe_control(id, singz_uikit::settings_control_with_focus(control, focus, enabled, move |w, cx| {
            let _ = weak.update(cx, |s, cx| s.activate(id, w, cx));
        }))
    }
    pub fn focused_control(&self, window: &Window, _cx: &App) -> Option<&'static str> {
        self.focus_order.borrow().iter().copied().find(|id| self.controls.borrow().get(id).is_some_and(|focus| focus.is_focused(window)))
    }
    fn focus_control(&self, id: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(focus) = self.controls.borrow().get(id) { focus.focus(window, cx); }
        if !matches!(id, "settings-quick-start" | "settings-tab-audio" | "settings-close") {
            let bounds = if id == "settings-playback-graph" { self.graph_node_viewport() } else { self.control_bounds.borrow().get(id).copied() };
            if let Some(bounds) = bounds {
                let viewport = self.scroll.bounds();
                let correction = if bounds.top() < viewport.top() + px(4.) {
                    viewport.top() + px(4.) - bounds.top()
                } else if bounds.bottom() > viewport.bottom() - px(4.) {
                    viewport.bottom() - px(4.) - bounds.bottom()
                } else { px(0.) };
                let offset = self.scroll.offset();
                self.scroll.set_offset(point(offset.x, offset.y + correction));
            }
        }
    }
    /// Puts keyboard focus on the first Settings control, as arriving at the page by keyboard would.
    /// Whether keyboard focus is inside this page's keyboard scope.
    #[cfg(feature = "ui-tests")]
    pub fn scope_focused(&self, window: &Window, cx: &App) -> bool { self.scope.contains_focused(window, cx) }
    #[cfg(feature = "ui-tests")]
    pub fn focus_first_control(&mut self, window: &mut Window, cx: &mut Context<Self>) { self.move_focus(false, window, cx); }
    fn move_focus(&mut self, backwards: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.open_field = None; self.menu_index = None; self.typeahead.clear();
        let order = self.focus_order.borrow().clone();
        if !order.is_empty() {
            let current = self.focused_control(window, cx).and_then(|id| order.iter().position(|item| *item == id));
            let next = match current {
                Some(i) if backwards => (i + order.len() - 1) % order.len(),
                Some(i) => (i + 1) % order.len(),
                None if backwards => order.len() - 1,
                None => 0,
            };
            self.focus_control(order[next], window, cx);
        }
        cx.notify();
    }
    fn activate(&mut self, id: &'static str, _window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus_order.borrow().contains(&id) { return; }
        match id {
            "settings-close" => cx.emit(SettingsEvent::Close),
            "settings-quick-start" => cx.emit(SettingsEvent::QuickStart),
            "settings-diagnostics" => self.diagnostics_open = !self.diagnostics_open,
            "settings-enable-microphone" => cx.emit(SettingsEvent::EnableMicrophone),
            "settings-retry" => {
                if !self.route_busy {
                    self.route_retrying = true;
                    self.route_retry_failed = false;
                    self.route_busy = true;
                    cx.emit(SettingsEvent::RetryOutput);
                }
            }
            "settings-native" => self.native_playback = !self.native_playback,
            "settings-tab-audio" => {}
            "settings-update-check" => cx.emit(SettingsEvent::CheckUpdates),
            "settings-update-install" => cx.emit(SettingsEvent::InstallUpdate),
            "settings-update-beta" => {
                let beta = self.update.as_ref().is_some_and(|u| u.beta);
                cx.emit(SettingsEvent::UpdateBeta(!beta));
            }
            _ => {
                if self.open_field == Some(id) { self.open_field = None; self.menu_index = None; }
                else {
                    let options = self.field_options(id);
                    self.open_field = Some(id);
                    let selected = self.selected_option(id, &options);
                    self.menu_index = (selected < options.len() && !self.option_disabled(id, selected)).then_some(selected)
                        .or_else(|| (0..options.len()).find(|i| !self.option_disabled(id, *i)));
                    self.menu_scroll.scroll_to_item(self.menu_index.unwrap_or(0));
                    self.typeahead.clear();
                }
            }
        }
        cx.notify();
    }
    fn capture_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        // An overlay over this page owns the keys; the page neither walks nor activates its controls behind it.
        if crate::overlay_gate::owns_input() { return; }
        let key = event.keystroke.key.as_str();
        if key == "tab" { self.move_focus(event.keystroke.modifiers.shift, window, cx); window.prevent_default(); cx.stop_propagation(); return; }
        if key == "escape" {
            if !self.dismiss_popup(cx) { cx.emit(SettingsEvent::Close); }
            self.menu_index = None; window.prevent_default(); cx.stop_propagation(); return;
        }
        let Some(id) = self.focused_control(window, cx) else { return; };
        if id == "settings-playback-graph" {
            let vertical_delta=match key {
                "up"=>Some(px(40.)),"down"=>Some(px(-40.)),
                "pageup"=>Some(self.scroll.bounds().size.height*0.9),
                "pagedown"=>Some(self.scroll.bounds().size.height*-0.9),_=>None,
            };
            if let Some(delta)=vertical_delta {
                let offset=self.scroll.offset();
                self.scroll.set_offset(point(offset.x,(offset.y+delta).clamp(-self.scroll.max_offset().y,px(0.))));
                window.prevent_default();cx.stop_propagation();cx.notify();return;
            }
            let offset=self.graph_scroll.offset();
            let end=f32::from(self.graph_scroll.max_offset().x);
            let next=match key {
                "left"=>Some((f32::from(offset.x)+40.).min(0.)),
                "right"=>Some((f32::from(offset.x)-40.).max(-end)),
                "home"=>Some(0.),"end"=>Some(-end),_=>None,
            };
            if let Some(x)=next { self.graph_scroll.set_offset(point(px(x),offset.y)); window.prevent_default(); cx.stop_propagation(); cx.notify(); }
            return;
        }
        if !matches!(id, "settings-buffer-size" | "settings-provider" | "settings-output" | "settings-input" | "settings-channel") { return; }
        if !self.field_enabled(id) { return; }
        let options = self.field_options(id);
        let indices: Vec<_> = (0..options.len()).filter(|i| !self.option_disabled(id, *i)).collect();
        if matches!(key, "enter" | "space") {
            if event.is_held { window.prevent_default(); cx.stop_propagation(); return; }
            if self.open_field == Some(id) {
                if let Some(index) = self.menu_index { self.choose_option(id, index, cx); }
            } else { self.activate(id, window, cx); }
        } else if matches!(key, "up" | "down" | "left" | "right" | "home" | "end") {
            if self.open_field != Some(id) { self.activate(id, window, cx); }
            if !indices.is_empty() {
                let current = self.menu_index.and_then(|selected| indices.iter().position(|i| *i == selected)).unwrap_or(0);
                let next = match key {
                    "home" => 0, "end" => indices.len() - 1,
                    "up" | "left" => current.saturating_sub(1),
                    _ => (current + 1).min(indices.len() - 1),
                };
                self.menu_index = Some(indices[next]);
                self.menu_scroll.scroll_to_item(indices[next]);
            }
        } else if let Some(typed) = typed_letter(&event.keystroke) {
            if self.open_field != Some(id) { self.activate(id, window, cx); }
            let now = Instant::now();
            if self.typeahead_at.is_none_or(|at| now.duration_since(at) > Duration::from_millis(700)) { self.typeahead.clear(); }
            self.typeahead.push_str(&typed.to_lowercase()); self.typeahead_at = Some(now);
            if let Some(index) = indices.iter().find(|i| options[**i].1.to_lowercase().starts_with(&self.typeahead)) {
                self.menu_index = Some(*index); self.menu_scroll.scroll_to_item(*index);
            }
        } else { return; }
        window.prevent_default(); cx.stop_propagation(); cx.notify();
    }
    #[cfg(feature = "ui-tests")]
    pub fn keyboard_snapshot(&self, window: &Window, cx: &App) -> serde_json::Value {
        let focused = self.focused_control(window, cx);
        let bounds = focused.and_then(|id| if id == "settings-playback-graph" {
            self.graph_node_viewport()
        } else {
            self.control_bounds.borrow().get(id).copied()
        });
        serde_json::json!({"focusOrder":self.focus_order.borrow().clone(),"focusedControl":focused,
            "openField":self.open_field,"menuIndex":self.menu_index,"focusInside":self.scope.contains_focused(window,cx),
            "scrollOffset":[f32::from(self.scroll.offset().x),f32::from(self.scroll.offset().y)],
            "focusedBounds":bounds.map(|b| [f32::from(b.left()),f32::from(b.top()),f32::from(b.size.width),f32::from(b.size.height)]),
            "viewportBounds":[f32::from(self.scroll.bounds().left()),f32::from(self.scroll.bounds().top()),f32::from(self.scroll.bounds().size.width),f32::from(self.scroll.bounds().size.height)]})
    }
    fn choose_option(&mut self, id: &'static str, index: usize, cx: &mut Context<Self>) {
        if !self.field_enabled(id) || self.option_disabled(id, index) { return; }
        let options = self.field_options(id);
        let Some((uid, _)) = options.get(index) else { return; };
        let uid = uid.clone();
                                    match id {
                                        "settings-buffer-size"=>{ self.choose_buffer(index,cx); },
                                        "settings-provider"=>{
                                            let provider=match uid.as_str(){"wasapi"=>crate::audio_devices::Provider::Wasapi,"asio"=>crate::audio_devices::Provider::Asio,_=>return};
                                            self.provider_pending=true;self.provider_error=None;cx.emit(SettingsEvent::Provider(provider));
                                        },
                                        "settings-output" => {
                                            self.output = index;
                                            if self.native {
                                                self.route_busy = true;
                                                self.route_retry_failed = false;
                                                self.route_error = None;
                                                cx.emit(SettingsEvent::Output(uid.clone()));
                                            }
                                        }
                                        "settings-input" => {
                                            self.input = index;
                                            self.channel = 0;
                                            if self.native {
                                                self.input_prefs.input = uid.clone();
                                                self.input_prefs.channel = 0;
                                                cx.emit(SettingsEvent::InputPrefs(
                                                    self.input_prefs.clone(),
                                                ));
                                            }
                                        }
                                        "settings-channel" => {
                                            self.channel = index;
                                            if self.native {
                                                self.input_prefs.channel = index;
                                                cx.emit(SettingsEvent::InputPrefs(
                                                    self.input_prefs.clone(),
                                                ));
                                            }
                                        }
                                        _ => {}
                                    }
        self.open_field = None;
        self.menu_index = None;
        self.typeahead.clear();
        cx.notify();
    }
    fn field(
        &self,
        id: &'static str,
        options: &'static [&'static str],
        selected: usize,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let options = self.options(id, options);
        let selected = if id=="settings-provider" || id=="settings-buffer-size" {
            self.selected_option(id,&options)
        } else if self.native && id == "settings-input" {
            options
                .iter()
                .position(|(uid, _)| uid == &self.input_prefs.input)
                .unwrap_or(0)
        } else if self.native && id == "settings-output" {
            options
                .iter()
                .position(|(uid, _)| uid == &self.output_uid)
                .unwrap_or(0)
        } else if self.native {
            // Do not paint the last available lane as if an unavailable saved
            // channel had already been applied. Only an explicit choice edits it.
            selected
        } else {
            selected.min(options.len().saturating_sub(1))
        };
        let expanded = self.open_field == Some(id);
        let popup = if self.native {
            // The menu stays inside the window: it opens upwards when there is
            // more room above, and scrolls when even that is not enough.
            let (above, below) = self.field_bounds.borrow().get(id)
                .map_or((px(280.), px(280.)), |b| (b.top() - px(10.), self.window_height - b.bottom() - px(10.)));
            let wanted = px((options.len() as f32 * 27.5 + 10.).min(280.));
            let upwards = below < wanted && above > below;
            scrolling_select_popup(format!("{id}-popup")).track_scroll(&self.menu_scroll)
                .max_h((if upwards { above } else { below }).min(px(280.)).max(px(64.)))
                .when(upwards, |popup| popup.top(Length::Auto).bottom_full().mt(px(0.)).mb(px(2.)))
        } else {
            select_popup().id(format!("{id}-popup"))
        };
        let bounds = self.field_bounds.clone();
        let label = options.get(selected).map(|(_, label)| label.clone()).unwrap_or_else(|| {
            if id=="settings-provider" {
                "Saved audio provider · unavailable".into()
            } else if id=="settings-buffer-size" {
                self.buffer_view().placeholder.unwrap_or_else(|| crate::i18n::t("settings.buffer.label"))
            } else if options.is_empty() {
                crate::i18n::t("settings.mic.noChannels")
            } else {
                "Saved channel · unavailable".into()
            }
        });
        #[cfg(feature = "ui-tests")]
        self.field_labels.borrow_mut().insert(id, label.clone());
        let accessible_label = match id {
            "settings-output" => Some("settings.output.label"),
            "settings-provider" => Some("settings.windows.providerLabel"),
            "settings-buffer-size" => Some("settings.buffer.label"),
            "settings-input" => Some("settings.mic.label"),
            "settings-channel" => Some("settings.mic.channelLabel"),
            _ => None,
        }.map(crate::i18n::t).unwrap_or_else(|| label.clone());
        let field = div()
            .relative()
            .w_full()
            .child(
                // A long device or channel name ends in an ellipsis before the arrow.
                self.control(id, select_field(id, "")
                    .child(div().flex_1().min_w_0().truncate().child(label.clone()))
                    .aria_label(accessible_label)
                    .aria_value(label)
                    .aria_expanded(expanded), self.field_enabled(id), cx),
            )
            .when(expanded, |v| {
                v.child(
                    deferred(popup.children(options.into_iter().enumerate().map(
                        |(index, (_uid, option))| {
                            let disabled=self.option_disabled(id,index);
                            let option = singz_uikit::disabled_control(select_option((id, index), option, if expanded { self.menu_index == Some(index) } else { index == selected })
                                .flex_none()
                                .when(disabled, |option| option.opacity(0.45).cursor_default()), !disabled)
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    if disabled {
                                        cx.stop_propagation();
                                        return;
                                    }
                                    this.choose_option(id, index, cx);
                                }));
                            #[cfg(feature = "ui-tests")]
                            let option = {
                                let bounds = self.option_bounds.clone();
                                option.relative().child(canvas(move |b, _, _| {
                                    bounds.borrow_mut().insert((id, index), b);
                                    b
                                }, |_, _, _, _| {}).absolute().inset_0())
                            };
                            option
                        },
                    )))
                    .with_priority(100),
                )
            });
        let field = field.child(
            canvas(
                move |b, _, _| {
                    bounds.borrow_mut().insert(id, b);
                    b
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0(),
        );
        field
    }
    fn check_row(
        &self, id: &'static str, label: impl Into<SharedString>, on: bool, cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let label: SharedString = label.into();
        let row = div().id(format!("{id}-row")).role(Role::CheckBox).accessibility_id(format!("{id}-row"))
            .aria_label(label.clone()).aria_toggled(if on {Toggled::True} else {Toggled::False})
            .mt(px(10.)).flex().items_center().gap(px(8.))
            .text_color(rgb(DIM)).text_size(px(12.)).line_height(px(15.)).cursor_pointer()
            .child(checkbox(id, on).accessibility_id(format!("{id}-box")).aria_label(label.clone()).a11y_synthetic_children(|builder| builder.parent_node().set_hidden()).on_click(cx.listener(move |s, _, w, cx| {
                s.activate(id, w, cx); cx.stop_propagation();
            }))).child(label);
        let enabled = !(self.native && id == "settings-native");
        self.control(id, row, enabled, cx)
    }
    fn mic(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let failed = self.native
            && matches!(
                self.microphone.phase,
                crate::microphone::Phase::Error | crate::microphone::Phase::Permission
            );
        let stereo = self.input_channels() > 1;
        let shared = self.native.then_some(self.voice_shared).flatten();
        let live = self.native && (self.microphone.fresh() || shared.is_some());
        let db = if let Some(db) = shared {
            db.max(-72.)
        } else if live && self.microphone.rms > 0. {
            f64::from(20. * self.microphone.rms.log10())
        } else {
            -72.
        };
        let peak = if shared.is_some() {
            db
        } else if live && self.microphone.peak > 0. {
            f64::from(20. * self.microphone.peak.log10())
        } else {
            -72.
        };
        let meter_enabled = !failed || shared.is_some();
        let now = cx.background_executor().now();
        let dt = self.mic_meter.last.map_or(0., |last| (now - last).as_secs_f32() * 1000.);
        self.mic_meter.last = Some(now);
        let target = (db as f32).clamp(-60., 0.);
        let peak_target = (peak as f32).clamp(-60., 0.);
        if meter_enabled {
            let reduced = cx.reduce_motion();
            let moving = self.mic_meter.step(target, peak_target, dt, reduced);
            if reduced && moving {
                // Schedule the expiry once, without running a display loop. If a newer
                // reading extended the hold, the next render schedules its remainder.
                if self.mic_peak_wake.is_none() {
                    let remaining = Duration::from_millis(self.mic_meter.hold.ceil() as u64);
                    self.mic_peak_wake = Some(cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(remaining).await;
                        let _ = this.update(cx, |this, cx| {
                            this.mic_peak_wake = None;
                            cx.notify();
                        });
                    }));
                }
            } else {
                self.mic_peak_wake = None;
            }
            if moving && !reduced && window.is_visible() {
                window.request_animation_frame();
            }
        } else {
            self.mic_meter = MicMeter::default();
            self.mic_peak_wake = None;
        }
        let meter = self.mic_meter;
        let channel = (self.microphone.channel + 1).to_string();
        let status = if let Some(shared_db) = shared {
            crate::i18n::tv("settings.mic.sharedWithVoice", &[("dbfs", format!("{}", shared_db.max(-72.).round()))])
        } else if self.native {
            match self.microphone.phase {
                crate::microphone::Phase::Live => {
                    if live && db <= -72. {
                        crate::i18n::tv("settings.mic.noSignal", &[("channel", channel.clone())])
                    } else if live {
                        crate::i18n::tv("settings.mic.dbfsOnChannel", &[("dbfs", format!("{}", db.round())), ("channel", channel.clone())])
                    } else {
                        crate::i18n::t("settings.mic.waiting")
                    }
                }
                crate::microphone::Phase::Starting | crate::microphone::Phase::Stopping => {
                    crate::i18n::t("settings.mic.startingPreview").into()
                }
                crate::microphone::Phase::Permission => crate::i18n::t("settings.micPreview.accessBlockedShort"),
                crate::microphone::Phase::Error => crate::i18n::t("settings.mic.unavailable"),
                _ => crate::i18n::t("settings.mic.off"),
            }
        } else if self.review_fixture {
            crate::i18n::t("settings.mic.startingPreview").into()
        } else {
            crate::i18n::t("settings.mic.captureUnavailable")
        };
        Self::strip(12.)
            .child(
                div()
                    .flex()
                    .justify_between()
                    .items_center()
                    .child(Self::label(crate::i18n::t("settings.mic.label")).mt(px(0.)).mb(px(7.)))
                    .when(
                        self.input > 0
                            || (self.native
                                && (!self.input_prefs.input.is_empty() || self.microphone.fresh())),
                        |v| {
                            v.child(
                                Self::mono(format!(
                                    "{}/{}",
                                    input_channel_label(self.channel + 1),
                                    self.input_channels()
                                ))
                                .text_color(rgb(ACCENT)),
                            )
                        },
                    ),
            )
            .child(self.field("settings-input", INPUTS, self.input, cx))
            .child(
                div()
                    .mt(px(9.))
                    .min_h(px(32.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(12.))
                    .text_color(rgb(if stereo { DIM } else { FAINT }))
                    .child(if stereo {
                        crate::i18n::t("settings.mic.channelLabel")
                    } else {
                        crate::i18n::t("settings.mic.monoInput")
                    })
                    .when(stereo, |v| {
                        v.child(div().w(px(142.)).child(self.field(
                            "settings-channel",
                            &[],
                            self.channel,
                            cx,
                        )))
                    }),
            )
            .child(
                div()
                    .mt(px(13.))
                    .flex()
                    .justify_between()
                    .text_color(rgb(DIM))
                    .text_size(px(11.))
                    .line_height(px(13.))
                    .child(crate::i18n::t("settings.mic.levelLabel"))
                    .child(
                        Self::mono(status.clone())
                            .line_height(px(12.))
                            .text_color(rgb(if failed { DANGER } else { FAINT })),
                    ),
            )
            .child(
                div()
                    .id("settings-mic-meter")
                    .role(Role::Meter)
                    .aria_label(crate::i18n::t("settings.mic.channelLevelAriaLabel"))
                    .aria_value(status.clone())
                    .relative()
                    .mt(px(7.))
                    .h(px(16.))
                    .rounded(px(3.))
                    .overflow_hidden()
                    .bg(rgb(PANEL_DEEP))
                    .when(!meter_enabled, |bar| bar.opacity(0.6))
                    .child(canvas(
                        {
                            #[cfg(feature = "ui-tests")]
                            let probe = self.field_bounds.clone();
                            move |bounds, _, _| {
                                #[cfg(feature = "ui-tests")]
                                probe.borrow_mut().insert("settings-meter", bounds);
                            }
                        },
                        move |bounds, (), window, _| meter.paint(bounds, target >= -1., window),
                    ).absolute().inset_0()),
            )
            .child(
                Self::mono(if shared.is_some() {
                    crate::i18n::t("settings.mic.sharedWithVoiceRoute")
                } else if self.native {
                    let blocked = self.microphone.phase == crate::microphone::Phase::Permission;
                    if blocked {
                        crate::i18n::t("settings.micPreview.accessBlocked")
                    } else {
                        self.microphone.error.as_deref().map(mic_error_text).unwrap_or_else(|| {
                            if self.microphone.label.is_empty() {
                                crate::i18n::t("settings.mic.previewOff")
                            } else {
                                format!(
                                    "{}{}",
                                    crate::i18n::tv(
                                        "settings.mic.listeningThrough",
                                        &[
                                            ("device", self.microphone.label.clone()),
                                            ("channel", (self.microphone.channel + 1).to_string()),
                                            ("count", self.microphone.channels.to_string()),
                                        ],
                                    ),
                                    if self.microphone.fixture {
                                        " · test fixture"
                                    } else {
                                        ""
                                    }
                                )
                            }
                        })
                    }
                } else if self.review_fixture {
                    crate::i18n::t("settings.mic.previewOpening").into()
                } else {
                    crate::i18n::t("settings.mic.captureUnavailable")
                })
                .mt(px(6.))
                .min_h(px(16.)),
            )
            .when(
                self.native
                    && matches!(
                        self.microphone.phase,
                        crate::microphone::Phase::Permission | crate::microphone::Phase::Error
                    ),
                |view| {
                    view.child(
                        self.control("settings-enable-microphone", ghost_pill(
                            "settings-enable-microphone",
                            crate::i18n::t(if self.microphone.phase == crate::microphone::Phase::Permission { "settings.mic.enable" } else { "settings.mic.retry" }),
                        ).mt(px(8.)), true, cx),
                    )
                },
            )
    }
    fn playback_graph(&self, view: &PlaybackGraphView, cx: &mut Context<Self>) -> AnyElement {
        let graph=view.graph.as_deref();
        let facts=graph.map_or_else(||vec![crate::i18n::t("player.dspGraph.structuredUnavailable")],|graph|vec![
            if graph.sample_rate%1000.==0. { format!("{} kHz",graph.sample_rate/1000.) } else { format!("{:.1} kHz",graph.sample_rate/1000.) },
            crate::i18n::tv("player.dspGraph.framesMaximum",&[("n",graph.maximum_frames.to_string())]),
            crate::i18n::tv("player.dspGraph.nodesLinks",&[("nodes",graph.nodes.len().to_string()),("links",graph.connections.len().to_string())]),
        ]);
        let transport=match view.transport_state {0=>Some("stopped"),1=>Some("pre-roll"),2=>Some("playing"),3=>Some("paused"),4=>Some("completed"),_=>None};
        let state_label=transport.map_or_else(||crate::i18n::t("player.dspGraph.structuredUnavailable"),|transport|crate::i18n::t(&format!("player.dspGraph.transport.{transport}")));
        let card=singz_uikit::runtime_graph_card(crate::i18n::t("player.dspGraph.runtimeGraph"),crate::i18n::t("player.dspGraph.songAndReference"),facts,
            state_label,view.state==4,matches!(view.state,6|7)||view.state>7||transport.is_none());
        let card=if let Some(graph)=graph {
            let last_bounds=self.graph_last_node_bounds.clone();
            let nodes=graph.nodes.iter().enumerate().map(|(index,node)| {
                let (value,detail)=Self::playback_node_copy(node);
                let face=singz_uikit::runtime_graph_node(node.kind.clone(),node.label.clone(),value,detail,view.state==4);
                if index+1==graph.nodes.len() {
                    let bounds=last_bounds.clone();
                    face.child(canvas(move|b,_,_|{bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0())
                } else {face}
            });
            let flow_bounds=self.graph_flow_bounds.clone();
            let flow=div().relative().min_w(px(graph.nodes.len() as f32*114.)).flex().gap(px(10.)).items_stretch().children(nodes)
                .child(canvas(move|b,_,_|{flow_bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0());
            let connections=singz_uikit::runtime_graph_connections().children(graph.connections.iter().enumerate().map(|(index,connection)|{
                let (route,latency)=Self::playback_connection_copy(graph,connection);
                let row=singz_uikit::runtime_graph_connection(route,latency,index>0);
                if index+1==graph.connections.len() {
                    let bounds=self.graph_last_connection_bounds.clone();
                    row.relative().child(canvas(move|b,_,_|{bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0())
                } else {row}
            }));
            let vertical=self.scroll.clone();let horizontal=self.graph_scroll.clone();
            let viewport_bounds=self.graph_viewport_bounds.clone();
            // Scroll transforms every child, including absolute overlays.
            // Keep the actual viewport measurement and focus outline on a
            // stationary parent, outside that scrolling content coordinate space.
            let scroller=div().id("settings-playback-graph-scroll").relative().overflow_x_scroll().restrict_scroll_to_axis().track_scroll(&self.graph_scroll).p(px(12.))
                .on_scroll(move|event,window,cx|{
                    let delta=event.delta.pixel_delta(window.line_height());
                    if delta.y.abs()>delta.x.abs(){
                        if event.modifiers.shift {let offset=horizontal.offset();horizontal.set_offset(point(offset.x+delta.y,offset.y));}
                        else {let offset=vertical.offset();vertical.set_offset(point(offset.x,offset.y+delta.y));}
                        window.refresh();cx.stop_propagation();
                    }
                })
                .child(flow).child(connections);
            let viewport=div().id("settings-playback-graph").relative().min_w_0()
                .child(scroller)
                .child(canvas(move|b,_,_|{viewport_bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0());
            let focus=self.register_control("settings-playback-graph",true,cx);
            card.child(singz_uikit::runtime_graph_viewport_focus(viewport,focus))
        } else {
            card.child(div().relative().mt(px(10.)).text_color(rgb(DANGER)).text_size(px(11.)).line_height(px(15.4)).child(crate::i18n::t("player.dspGraph.unavailableExplain")))
        };
        let bounds=self.graph_bounds.clone();
        card.child(canvas(move|b,_,_|{bounds.set(Some(b));b},|_,_,_,_|{}).absolute().inset_0()).into_any_element()
    }
    // CSS color-mix(in srgb, var(--danger) 52%, var(--line)).
    // The shared line token includes the browser's 8-bit alpha precision.
    fn recovery_border() -> Rgba {
        let danger = rgb(DANGER);
        let line = rgba(LINE);
        let line_weight = line.a * 0.48;
        let alpha = 0.52 + line_weight;
        Rgba {
            r: (danger.r * 0.52 + line.r * line_weight) / alpha,
            g: (danger.g * 0.52 + line.g * line_weight) / alpha,
            b: (danger.b * 0.52 + line.b * line_weight) / alpha,
            a: alpha,
        }
    }
    fn retry_route(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = crate::i18n::t(if self.route_retrying {
            "settings.output.retrying"
        } else {
            "settings.output.retryRoute"
        });
        self.control("settings-retry", ghost_pill("settings-retry", label.clone()), !self.route_busy, cx)
            .aria_label(label)
            .when(self.route_retrying, |button| {
                button.a11y_synthetic_children(|builder| builder.parent_node().set_busy())
            })
    }
    /// A line of typed status text under a control: a labelled region, so a reader finds it, and a
    /// bounds probe for the drivers.
    fn voice_note(&self, id: ElementId, key: &'static str, text: String, warn: bool) -> impl IntoElement + use<> {
        let note = crate::a11y::text_region(id, text.clone())
            .mt(px(6.)).text_size(px(12.)).line_height(px(16.))
            .text_color(if warn { rgb(DANGER) } else { rgb(DIM) })
            .child(text);
        #[cfg(feature = "ui-tests")]
        let note = {
            let bounds = self.field_bounds.clone();
            note.relative().child(canvas(move |b, _, _| { bounds.borrow_mut().insert(key, b); b }, |_, _, _, _| {}).absolute().inset_0())
        };
        #[cfg(not(feature = "ui-tests"))]
        let _ = key;
        note
    }
    /// Records where a piece of text was laid out, for the locale fit check.
    fn measured(&self, id: &'static str, element: Div) -> Div {
        #[cfg(feature = "ui-tests")]
        {
            let bounds = self.field_bounds.clone();
            return element.relative().child(canvas(move |b, _, _| { bounds.borrow_mut().insert(id, b); b }, |_, _, _, _| {}).absolute().inset_0());
        }
        #[cfg(not(feature = "ui-tests"))]
        { let _ = id; element }
    }
    /// Buffer size, right under the output select as in the desktop's audio settings.
    fn buffer_section(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let view = self.buffer_view();
        let mut section = div().w_full()
            .child(Self::label(view.label.clone()))
            .child(self.field("settings-buffer-size", &[], 0, cx));
        for (id, text) in ["settings-buffer-hint", "settings-buffer-change-hint"].into_iter().zip(&view.hints) {
            section = section.child(self.measured(id, Self::hint(text.clone()).mt(px(8.)).text_size(px(12.)).line_height(px(17.4))));
        }
        for note in &view.notes {
            section = section.child(self.voice_note(note.id.into(), note.id, note.text.clone(), note.warn));
        }
        section
    }
    /// The slider moved: the level is saved once it has rested for a moment.
    fn voice_gain_changed(&mut self, cx: &mut Context<Self>) {
        self.gain_seq += 1;
        let seq = self.gain_seq;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(400)).await;
            let _ = this.update(cx, |s, cx| if s.gain_seq == seq { s.voice_gain_saved(cx); });
        }).detach();
    }
    fn audio(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let mut route = Vec::new();
        if !self.route_device.is_empty() { route.push(self.route_device.clone()); }
        if let Some(rate) = self.route_sample_rate { route.push(format!("{} kHz", rate / 1000.)); }
        if let Some(frames) = self.route_buffer_frames {
            route.push(crate::i18n::tv("settings.route.buffer", &[("frames", frames.to_string())]));
        }
        if let Some(latency) = self.route_latency_ms { route.push(format!("≈{latency} ms")); }
        div().w_full()
            .child(div().text_size(px(15.)).font_family(DISPLAY_650).child(crate::i18n::t("settings.route.title")))
            .child(Self::label(crate::i18n::t("settings.output.label")).mt(px(2.)))
            .child(self.field("settings-output",OUTPUTS,self.output,cx))
            .when(!route.is_empty(), |view| view.child(Self::hint(route.join(" · "))))
            .when(self.native && self.route_unloaded, |view| {
                let status = crate::i18n::t("settings.route.notOpen");
                view.child(Self::hint(status.clone()).id("settings-output-unloaded")
                    .role(Role::Status).aria_label(status))
            })
            .when(self.native && self.inventory_failed, |view| {
                view.child(self.voice_note("settings-inventory-unavailable".into(), "settings-inventory-unavailable",
                    crate::i18n::t("settings.route.inventoryUnavailable"), true))
            })
            .child(self.buffer_section(cx))
            .when(!self.native,|view|view
                .child(div().mt(px(9.)).px(px(11.)).py(px(10.)).rounded(px(9.)).border_1().border_color(Self::recovery_border()).bg(Rgba { r:0.124706,g:0.080902,b:0.0617255,a:1. })
                .child(Self::hint(crate::i18n::t("settings.output.unconfirmedStatus")).mt(px(0.)).text_color(rgb(DANGER)))
                .child(div().mt(px(8.)).flex().items_center().gap(px(10.)).child(ghost_pill("settings-retry",crate::i18n::t("settings.output.retryRoute")).opacity(if self.review_fixture {1.}else{0.4}))))
                .child(self.check_row("settings-native",crate::i18n::t("settings.playback.useNativeLabel"),self.native_playback,cx))
                .child(Self::hint(crate::i18n::t("settings.playback.hint"))))
            .when(self.native,|view|view
                .when(self.output_uses_default_for_missing_device(), |view| {
                    view.child(Self::hint(Self::output_fallback_message()).id("settings-output-fallback"))
                })
                .when_some(self.output_route_error(),|view,error|view.child(div().mt(px(9.)).px(px(11.)).py(px(10.)).rounded(px(9.)).border_1().border_color(Self::recovery_border()).bg(Rgba {r:0.124706,g:0.080902,b:0.0617255,a:1.})
                    .child(Self::hint(error).mt(px(0.)).text_color(rgb(DANGER)))
                    .child(div().mt(px(8.)).flex().items_center().gap(px(10.))
                        .child(self.retry_route(cx))
                        .when(self.route_retry_failed, |row| {
                            let status = crate::i18n::t("settings.output.stillUnconfirmed");
                            row.child(Self::hint(status.clone()).id("settings-output-retry-failed")
                                .role(Role::Status).aria_label(status))
                        }))))
                .when(self.route_busy, |view| {
                    let status = crate::i18n::t(if self.route_retrying {
                        "settings.output.confirming"
                    } else {
                        "settings.route.applying"
                    });
                    view.child(Self::hint(status.clone()).id("settings-output-confirming")
                        .role(Role::Status).aria_label(status))
                }))
            .when(self.windows_provider(),|view|view
                .child(Self::label(crate::i18n::t("settings.windows.providerLabel")))
                .child(self.field("settings-provider",&["System audio (WASAPI)","ASIO"],0,cx))
                .when_some(self.provider.as_ref().and_then(|s|s.availability.as_ref().and_then(|a|a.providers.iter().find(|p|p.id==s.selected))).map(|p|(p.detail.clone(),p.available)),|view,(detail,available)|
                    view.child(Self::hint(detail).when(!available,|hint|hint.text_color(rgb(DANGER)))))
                .when_some(self.provider_error.clone(),|view,error|view.child(Self::hint(error).text_color(rgb(DANGER)))))
            .child(self.mic(window, cx))
            .when_some(self.input_pref_error.clone(), |view, error| {
                let notice = Self::hint(error).text_color(rgb(DANGER)).id("settings-input-pref-error");
                #[cfg(feature = "ui-tests")]
                let notice = {
                    let bounds = self.field_bounds.clone();
                    notice.relative().child(canvas(move |b, _, _| {
                        bounds.borrow_mut().insert("settings-input-pref-error", b);
                        b
                    }, |_, _, _, _| {}).absolute().inset_0())
                };
                view.child(notice)
            })
    }
}
fn retain_saved_output(options: &mut Vec<(String, String)>, saved: &str) {
    if !saved.is_empty() && !options.iter().any(|(uid, _)| uid == saved) {
        options.push((saved.to_owned(), crate::i18n::t("settings.common.savedDeviceMissing")));
    }
}

#[cfg(test)]
mod output_options_tests {
    use super::retain_saved_output;

    #[test]
    fn unplugged_saved_output_stays_in_the_menu_until_it_is_available_again() {
        let default = (String::new(), "Default".to_owned());
        let mut missing = vec![default.clone()];
        retain_saved_output(&mut missing, "headphones");
        assert_eq!(missing[1], ("headphones".into(), crate::i18n::t("settings.common.savedDeviceMissing")));
        let mut connected = vec![default, ("headphones".into(), "Headphones".into())];
        retain_saved_output(&mut connected, "headphones");
        assert_eq!(connected.len(), 2);
        assert_eq!(connected[1].1, "Headphones");
    }
}

/// The letter a key types into a list's type-ahead. `key` names the key's place
/// for shortcuts, so a Russian "б" arrives there as ","; `key_char` has the text.
pub(crate) fn typed_letter(keystroke: &Keystroke) -> Option<&str> {
    let modifiers = keystroke.modifiers;
    if modifiers.control || modifiers.platform || modifiers.alt { return None; }
    let single = |text: &str| text.chars().count() == 1 && !text.chars().any(char::is_control);
    keystroke.key_char.as_deref().filter(|text| single(text))
        .or_else(|| Some(keystroke.key.as_str()).filter(|key| single(key)))
}

#[cfg(test)]
mod typed_letter_tests {
    use super::{Keystroke, typed_letter};

    #[test]
    fn type_ahead_uses_the_typed_letter_not_the_key_place() {
        let stroke = |key: &str, text: Option<&str>| Keystroke {
            key: key.into(), key_char: text.map(Into::into), ..Default::default()
        };
        assert_eq!(typed_letter(&stroke(",", Some("б"))), Some("б"));
        assert_eq!(typed_letter(&stroke("s", None)), Some("s"));
        assert_eq!(typed_letter(&stroke("tab", Some("\t"))), None);
        assert_eq!(typed_letter(&stroke("f1", None)), None);
        let mut shortcut = stroke(",", Some("б"));
        shortcut.modifiers.control = true;
        assert_eq!(typed_letter(&shortcut), None);
    }
}

impl Render for SettingsScreen {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.window_height = window.viewport_size().height;
        self.focus_order.borrow_mut().clear();
        self.graph_bounds.set(None);
        self.graph_viewport_bounds.set(None);
        self.graph_flow_bounds.set(None);
        self.graph_last_node_bounds.set(None);
        self.graph_last_connection_bounds.set(None);
        // Taking focus waits while an overlay owns input (Settings mounting in the same render as a source job or a notice).
        if self.pending_focus && !crate::overlay_gate::owns_input() { self.pending_focus = false; self.scope.focus(window, cx); }
        #[cfg(feature = "ui-tests")]
        {
            self.option_bounds.borrow_mut().clear();
            self.field_labels.borrow_mut().clear();
            self.field_bounds.borrow_mut().remove("settings-input-pref-error");
            for id in BUFFER_FIT_IDS { self.field_bounds.borrow_mut().remove(id); }
        }
        let updates = self.update.clone().map(|update| self.updates(&update, cx));
        let card_bounds = self.card_bounds.clone();
        let entrance = self.entrance;
        let content = div()
            .id("settings-keyboard-scope")
            .key_context("SingZSettings")
            .track_focus(&self.scope)
            .on_action(cx.listener(|s, _: &NextFocus, w, cx| { if crate::overlay_gate::owns_input() { return; } s.move_focus(false, w, cx); cx.stop_propagation(); }))
            .on_action(cx.listener(|s, _: &PreviousFocus, w, cx| { if crate::overlay_gate::owns_input() { return; } s.move_focus(true, w, cx); cx.stop_propagation(); }))
            .capture_key_down(cx.listener(|s, e: &KeyDownEvent, w, cx| s.capture_key(e, w, cx)))
            .on_key_down(|_, _, cx| cx.stop_propagation())
            .on_key_up(|_, _, cx| cx.stop_propagation())
            .size_full()
            .p(px(24.))
            .flex()
            .items_center()
            .justify_center()
            .font_family("SingZ Display 400")
            .font_weight(FontWeight::NORMAL)
            .text_size(px(13.))
            .text_color(rgb(TEXT))
            .child(entrance.card(
                modal_card().id("settings-card")
                    .relative()
                    .w_full()
                    .max_w(px(960.))
                    .max_h((self.window_height - px(48.)).max(px(0.)))
                    .flex()
                    .flex_col()
                    .child(canvas(move |bounds, _, _| card_bounds.set(Some(bounds)), |_, _, _, _| {})
                        .absolute().inset_0())
                    .child(
                        div()
                            .flex_shrink_0()
                            .text_size(px(21.))
                            .line_height(px(25.))
                            .font_family("SingZ Display 800")
                            .mb(px(12.))
                            .child(crate::i18n::t("settings.title")),
                    )
                    .child(
                        self.control("settings-quick-start", ghost_pill("settings-quick-start", crate::i18n::t("quickStart.title"))
                            .flex_shrink_0().w_full().justify_start(), true, cx),
                    )
                    .child(
                        div()
                            .flex_auto()
                            .min_h(px(220.).min((self.window_height - px(220.)).max(px(0.))))
                            .flex()
                            .gap(px(20.))
                            .mt(px(6.))
                            .child(
                                div()
                                    .w(px(108.))
                                    .flex_shrink_0()
                                    .pr(px(14.))
                                    .border_r_1()
                                    .border_color(rgba(LINE))
                                    .flex()
                                    .flex_col()
                                    .gap(px(4.))
                                    .child(self.control("settings-tab-audio", nav_tab("settings-tab-audio", crate::i18n::t("settings.tab.audio"), true), true, cx)),
                            )
                            .child(
                                div()
                                    .relative()
                                    .flex_1()
                                    .min_w(px(0.))
                                    .min_h(px(0.))
                                    .flex()
                                    .flex_col()
                                    .child(
                                        div()
                                            .id("settings-scroll")
                                            .flex_auto()
                                            .min_h(px(0.))
                                            .w_full()
                                            .overflow_y_scroll()
                                            .track_scroll(&self.scroll)
                                            .pr(px(10.))
                                            .child(self.audio(window, cx))
                                            .children(updates)
                                            .when(crate::migrate::imported_count() > 0, |view| view.child(div().mt(px(16.)).text_size(px(11.)).text_color(rgb(DIM)).child(crate::i18n::tv("settings.migration.summary", &[("count", crate::migrate::imported_count().to_string())]))))
                                            .when_some(self.playback_graph.as_ref(), |view, graph| {
                                                view.child(div().mt(px(16.)).flex().child(self.control(
                                                    "settings-diagnostics",
                                                    ghost_pill("settings-diagnostics", crate::i18n::t("player.dspGraph.runtimeGraph"))
                                                        .aria_expanded(self.diagnostics_open),
                                                    true, cx,
                                                )))
                                                .when(self.diagnostics_open, |view| view.child(self.playback_graph(graph, cx)))
                                            }),
                                    )
                                    .child(production_scrollbar(&self.scroll)),
                            ),
                    )
                    .child(
                        div()
                            .mt(px(20.))
                            .flex_shrink_0()
                            .flex()
                            .gap(px(10.))
                            .child(self.control("settings-close", ghost_pill("settings-close", crate::i18n::t("settings.action.close")), true, cx)),
                    ),
                window, cx,
            ));
        // A route apply can disable a select, or a refreshed mono inventory can
        // remove its channel picker. Recover before its old focus node leaves
        // the tree, so the modal keeps receiving Tab and Escape. This is local
        // to the current render and cannot override a later user focus choice.
        if self.pending_output_focus && !crate::overlay_gate::owns_input() {
            self.pending_output_focus = false;
            if self.focus_order.borrow().contains(&"settings-output") {
                self.focus_control("settings-output", window, cx);
            }
        }
        let lost_control = self.controls.borrow().iter().any(|(id, focus)| {
            focus.is_focused(window) && !self.focus_order.borrow().contains(id)
        });
        if lost_control {
            if self.open_field.take().is_some() { cx.notify(); }
            self.menu_index = None;
            self.typeahead.clear();
            self.scope.focus(window, cx);
        }
        content
    }
}

#[cfg(test)]
mod input_channel_tests {
    use super::{input_channel_label, named_input_channel};

    #[test]
    fn a_named_input_channel_shows_its_name_and_a_generic_one_only_its_number() {
        let names = ["Vocal", "Input 2", "  ", "Channel 9", "IN5", "6"].map(String::from);
        let shown: Vec<_> = (0..7).map(|index| named_input_channel(&names, index)).collect();
        let number = |n: usize| input_channel_label(n);
        assert_eq!(shown, [
            format!("{} · Vocal", number(1)), number(2), number(3),
            format!("{} · Channel 9", number(4)), number(5), number(6), number(7),
        ]);
    }
}

#[cfg(test)]
mod microphone_equality_tests {
    use super::microphone_unchanged;
    use crate::microphone::{Phase, View};

    #[test]
    fn an_error_overlay_on_an_unchanged_revision_is_a_change() {
        let initial = View::default();
        // Initial preference-load failure: a fresh error View, still revision 0.
        let load_failed = View { phase: Phase::Error, error: Some("could not read input preferences".into()), ..View::default() };
        assert_eq!(initial.revision, load_failed.revision);
        assert!(!microphone_unchanged(&initial, &load_failed), "revision-only equality dropped this error");
        // Error overlaid on a service snapshot whose revision did not move.
        let snapshot = View { revision: 7, ..View::default() };
        let overlaid = View { revision: 7, phase: Phase::Error, error: Some("preference save failed".into()), ..View::default() };
        assert!(!microphone_unchanged(&snapshot, &overlaid));
        assert!(microphone_unchanged(&overlaid, &overlaid.clone()));
    }
}

impl crate::overlay_gate::DefaultFocus for SettingsScreen {
    fn request_default_focus(&mut self, cx: &mut Context<Self>) {
        self.pending_focus = true;
        cx.notify();
    }
    fn focus_inside(&self, window: &Window, cx: &App) -> bool { self.scope.contains_focused(window, cx) }
}
