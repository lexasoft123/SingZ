//! Foreground controller for take clips. The native actor owns capture and
//! playback; the background executor owns the sidecar store and conform.
use super::*;
use crate::voice::{
    self, LaneOmission, Request, Response, TakeMix,
    conform::{Cancellation, Conformed, Conformer, OneShot, Options},
    sidecar::{Effect, Summary, default_effects},
    store::Store,
};
use crate::voice_strip_model::{self as model, CaptureIntent, Failure, RecordBlock};
use anyhow::Context as _;
use std::time::Duration;

#[path = "voice_strip_ui.rs"]
mod strip_ui;
use strip_ui::{Strip, text as strip_text};

const OUTPUT_RATE: u32 = 48_000;
const TAKE_COLORS: [u32; 6] = [0x5be3b0, 0x6cb8ff, 0xc3a4ff, 0xff93c4, 0xffd75e, 0x5fe0e6];

#[derive(Clone, Copy, PartialEq, Eq)]
enum CaptureAction {
    Arm,
    Disarm,
    Start,
    Stop,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LaneState {
    Idle,
    Preparing,
    Ready(u64),
    Omitted(LaneOmission),
    Error,
}

#[derive(Default)]
struct Library {
    takes: Vec<Summary>,
    interrupted: Vec<String>,
}

enum Edit {
    Move(f64),
    Effects(Vec<Effect>),
    Delete,
}

enum LaneReply {
    Install(TakeMix),
    Delete(String),
    Mix(TakeMix),
}

struct Job {
    token: Cancellation,
    receiver: std::sync::mpsc::Receiver<anyhow::Result<Work>>,
}

impl Drop for Job {
    fn drop(&mut self) {
        self.token.cancel();
    }
}

enum Work {
    Listed(Library, Option<Conformer>),
    Prepared(Conformed, Vec<f32>),
}

pub(super) struct Takes {
    epoch: u64,
    song: Option<String>,
    library: Library,
    selected: Option<String>,
    focused: bool,
    focus: FocusHandle,
    /// The monitor level fader's focus.
    monitor_focus: FocusHandle,
    /// The mix the native lane has.
    mix: TakeMix,
    /// The mix the strip wants: chips and the Level fader, sent when the lane is idle.
    want_mix: TakeMix,
    strip: Strip,
    /// Where the pointer is while a clip is dragged, for its live position.
    drag_now: Pixels,
    armed: Option<(String, u32)>,
    requested_arm: Option<(String, u32)>,
    capture: Option<(CaptureAction, voice::Responses)>,
    waiting_for_play: Option<Instant>,
    recording_at: Option<f64>,
    recovery: Option<voice::Responses>,
    job: Option<Job>,
    lane_reply: Option<(LaneReply, voice::Responses)>,
    lane: LaneState,
    native_lane: Option<(u64, u64)>,
    #[cfg(feature = "ui-tests")]
    conformed_path: Option<std::path::PathBuf>,
    // Keep cancellation alive after conform, while a swap awaits admission.
    swap: Option<Cancellation>,
    conformer: Option<Conformer>,
    peaks: Arc<Vec<f32>>,
    drag: Option<(String, Pixels, f64)>,
    pub(super) clip_bounds: Rc<Cell<Bounds<Pixels>>>,
    error: Option<&'static str>,
}

impl Takes {
    pub(super) fn new(cx: &mut App) -> Self {
        Self {
            epoch: 0,
            song: None,
            library: Library::default(),
            selected: None,
            focused: false,
            focus: cx.focus_handle(),
            monitor_focus: cx.focus_handle().tab_stop(true),
            mix: TakeMix::default(),
            want_mix: TakeMix::default(),
            strip: Strip::new(cx),
            drag_now: px(0.),
            armed: None,
            requested_arm: None,
            capture: None,
            waiting_for_play: None,
            recording_at: None,
            recovery: None,
            job: None,
            lane_reply: None,
            lane: LaneState::Idle,
            native_lane: None,
            #[cfg(feature = "ui-tests")]
            conformed_path: None,
            swap: None,
            conformer: None,
            peaks: Arc::default(),
            drag: None,
            clip_bounds: Default::default(),
            error: None,
        }
    }

    fn capture_busy(&self) -> bool {
        self.capture.is_some() || self.recording_at.is_some() || self.waiting_for_play.is_some()
            || self.strip.refresh.capture_pending()
    }

    fn finish_arm(&mut self, success: bool) {
        let requested = self.requested_arm.take();
        // The helper releases the old capture before it tries to open the selected input.
        self.armed = if success { requested } else { None };
    }

    fn editing(&self) -> bool {
        self.job.is_some() || self.lane_reply.is_some() || self.recovery.is_some()
    }

    fn selected(&self) -> Option<&Summary> {
        let id = self.selected.as_deref()?;
        self.library.takes.iter().find(|take| take.take_id == id)
    }

    fn cancel_work(&mut self) {
        self.job = None;
        if let Some(token) = self.swap.take() {
            token.cancel();
        }
    }
}

impl Drop for Takes {
    fn drop(&mut self) {
        self.cancel_work();
    }
}

fn shift(take: &Summary, transpose: i32) -> Option<f64> {
    take.effects
        .iter()
        .find(|slot| slot.id == "pitch-follow" && slot.enabled)
        .map(|slot| {
            f64::from(transpose) - take.transpose_semitones + slot.params.manual_offset_semitones
        })
}

fn signed(shift: f64) -> String {
    if shift > 0. {
        format!("+{shift}")
    } else if shift < 0. {
        format!("−{}", -shift)
    } else {
        "0".into()
    }
}

fn pitch_label(take: &Summary, transpose: i32) -> String {
    match shift(take, transpose) {
        Some(shift) => i18n::tv("player.voice.pitchFollowChip", &[("shift", signed(shift))]),
        None => i18n::t("player.voice.pitchFollowOff"),
    }
}

fn shifted(take: &Summary, transpose: i32) -> bool {
    shift(take, transpose).is_some_and(|shift| shift.abs() > 3.)
}

fn read_library(store: &Store, song: &str) -> anyhow::Result<Library> {
    let interrupted = store.interrupted(song)?;
    let mut takes = store.list(song)?;
    takes.retain(|take| interrupted.binary_search(&take.take_id).is_err());
    Ok(Library { takes, interrupted })
}

impl Player {
    pub(super) fn has_native_take_lane(&self) -> bool {
        self.voice_takes.native_lane == Some((self.native_epoch, self.native_lane_revision))
    }

    pub(super) fn reset_voice_lane_for_song_graph(&mut self) {
        self.voice_takes.native_lane = None;
        if self.voice_takes.lane != LaneState::Preparing {
            self.voice_takes.lane = LaneState::Idle;
        }
    }

    pub(super) fn adopt_voice_lane(
        &mut self,
        epoch: u64,
        status: integration::Status,
        cx: &mut Context<Self>,
    ) {
        if epoch != self.native_epoch || status.lane_revision <= self.native_lane_revision {
            return;
        }
        let Some(project) = &self.project else {
            return;
        };
        let Some(mut expected) = project
            .lanes
            .iter()
            .map(|(slot, _)| project.lane_id(*slot).map(str::to_owned))
            .collect::<Option<Vec<_>>>()
        else {
            return;
        };
        let present = status
            .lane_ids
            .last()
            .is_some_and(|id| id == voice::TAKE_LANE);
        if present {
            expected.push(voice::TAKE_LANE.into());
        }
        if !integration::lane_ids_match(&expected, &status.lane_ids) {
            return;
        }
        self.native_lane_revision = status.lane_revision;
        self.voice_takes.native_lane = present.then_some((epoch, status.lane_revision));
        self.playback_status(epoch, status, cx);
        cx.notify();
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn voice_take_status(&self) -> serde_json::Value {
        let takes = &self.voice_takes;
        let take = takes.selected();
        let status = self.transport_flight.timing_status.as_ref();
        let native_lane = status
            .and_then(|status| status.observed_lanes.as_array())
            .and_then(|lanes| lanes.iter().find(|lane| lane["id"] == voice::TAKE_LANE));
        serde_json::json!({
            "announced": a11y::latest_status().map(|text| text.to_string()),
            "song": takes.song, "take": takes.selected, "count": takes.library.takes.len(),
            "interrupted": takes.library.interrupted.len(), "conformed": takes.conformed_path,
            "pitch": take.map(|t| pitch_label(t, self.transpose)), "shifted": take.is_some_and(|t| shifted(t, self.transpose)),
            "offset": take.map(|t| t.user_offset_sec), "playing": self.playing,
            "position": self.playhead.position(), "error": takes.error, "transpose": self.transpose,
            "saved": !self.saving && self.saved_seq > 0 && self.saved_seq == self.edit_seq,
            "busy": takes.editing() || takes.capture_busy(), "armed": takes.armed.is_some(),
            "level": takes.want_mix.level, "strip": takes.strip.snapshot(),
            "recording": takes.recording_at.is_some(),
            "ready": matches!(takes.lane, LaneState::Ready(_)) && native_lane.is_some(),
            "omission": if let LaneState::Omitted(reason) = takes.lane { Some(reason.reason()) } else { None },
            "suppressed": native_lane.is_some_and(|lane| lane["muted"] == true && lane["solo"] == false),
            "muted": native_lane.map(|lane| &lane["muted"]), "solo": native_lane.map(|lane| &lane["solo"]),
            "laneRevision": status.map(|status| status.lane_revision),
            "fake": status.and_then(|status| status.observed_backend_provider.as_deref()) == Some("fake"),
        })
    }

    pub(super) fn take_keyboard(
        &mut self,
        event: &KeyDownEvent,
        w: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let key = event.keystroke.key.as_str();
        let modifiers = event.keystroke.modifiers;
        if modifiers.control || modifiers.alt || modifiers.platform {
            return false;
        }
        if key == "r" && !modifiers.shift && self.voice_takes.song.is_some() {
            if !event.is_held {
                self.toggle_voice_record(cx);
            }
            return true;
        }
        if !self.voice_takes.focused || !self.voice_takes.focus.is_focused(w) {
            return false;
        }
        let Some(take) = self.voice_takes.selected() else {
            return false;
        };
        match key {
            "escape" => {
                self.voice_takes.focused = false;
                cx.notify();
            }
            "backspace" | "delete" => self.edit_take(Edit::Delete, cx),
            "left" | "right" => {
                let step = if modifiers.shift { 0.1 } else { 0.01 };
                let delta = if key == "left" { -step } else { step };
                self.move_take(take.start_position_sec + take.user_offset_sec + delta, cx);
            }
            _ => return false,
        }
        true
    }

    fn finish_take_drag(&mut self, x: Pixels, cx: &mut Context<Self>) {
        let Some((id, origin, start)) = self.voice_takes.drag.take() else {
            return;
        };
        let width = f64::from(f32::from(self.voice_takes.clip_bounds.get().size.width));
        let dx = f64::from(f32::from(x - origin));
        if dx.abs() >= 3. && width > 0. && self.voice_takes.selected.as_ref() == Some(&id) {
            let span = self.duration * f64::from(self.view_end - self.view_start);
            self.move_take(start + dx * span / width, cx);
        }
    }

    pub(super) fn can_guide_voice_record(&self, cx: &App) -> bool {
        self.backend.is_some()
            && self.audio_available()
            && !self.loading
            && !self.source_blocks_except_rate()
            && !self.voice_takes.capture_busy()
            && !self.voice_takes.editing()
            && self.settings.read(cx).input_availability() == Some(true)
    }

    pub(super) fn voice_take_strip(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let takes = &self.voice_takes;
        let armed = takes.armed.is_some();
        let recording = takes.recording_at.is_some();
        let blocked = takes.capture_busy() || takes.editing();
        let playable = matches!(takes.lane, LaneState::Ready(_));
        let mix_disabled = takes.capture_busy() || takes.job.is_some() || takes.recovery.is_some() || !playable;
        let block = self.record_block().filter(|block| *block != RecordBlock::NoSong);
        let arm_label = i18n::t(if armed {
            "player.voice.disarm"
        } else {
            "player.voice.arm"
        });
        let rec_label = i18n::t(if recording {
            "player.voice.stop"
        } else {
            "player.voice.record"
        });
        let mute_label = i18n::t(if !playable {
            "player.voice.noPlayableTake"
        } else if takes.want_mix.muted {
            "player.voice.unmute"
        } else {
            "player.voice.mute"
        });
        let solo_label = i18n::t(if playable { "player.voice.solo" } else { "player.voice.noPlayableTake" });
        // Why Record is unavailable is its tooltip, as in Electron (blockText).
        let rec_hint = match block.and_then(model::block_text) {
            Some(key) if !recording => i18n::t(key),
            _ => rec_label.clone(),
        };
        let voice = self.settings.read(cx).voice_view();
        let mut header = div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(5.))
            .child({
                let name = i18n::t("player.voice.name");
                a11y::heading("voice-strip-name", name.clone(), 2)
                    .mr(px(4.))
                    .text_size(px(12.))
                    .text_color(rgb(TEXT))
                    .child(name)
            })
            .child(
                self.take_button("take-arm", arm_label.clone(), arm_label, armed, blocked)
                    .on_click(cx.listener(|this, _, _, cx| {
                        if !this.voice_takes.capture_busy() {
                            if this.voice_takes.armed.is_some() {
                                this.arm_take(false, cx);
                            } else if !this.refresh_before_voice_capture(CaptureIntent::Arm) {
                                this.arm_take(true, cx);
                            }
                            cx.notify();
                        }
                    })),
            )
            .child(
                self.take_button(
                    "take-record",
                    rec_label,
                    rec_hint,
                    recording,
                    takes.capture.is_some()
                        || takes.waiting_for_play.is_some()
                        || takes.editing()
                        || !self.audio_available()
                        || (block.is_some() && !recording),
                )
                .when(!recording, |button| {
                    self.quick_start.read(cx).anchors.track(button, "record")
                })
                .on_click(cx.listener(|this, _, _, cx| this.toggle_voice_record(cx))),
            )
            .child(
                self.take_button(
                    "take-mute",
                    i18n::t("player.voice.muteShort"),
                    mute_label,
                    takes.want_mix.muted,
                    mix_disabled,
                )
                .on_click(cx.listener(|this, _, _, cx| this.toggle_take_mix(false, cx))),
            )
            .child(
                self.take_button(
                    "take-solo",
                    i18n::t("player.voice.soloShort"),
                    solo_label,
                    takes.want_mix.solo,
                    mix_disabled,
                )
                .on_click(cx.listener(|this, _, _, cx| this.toggle_take_mix(true, cx))),
            );
        header = self.monitor_controls(header, &voice, cx);
        header = header
            .child(self.voice_input_picker(cx))
            .child(self.voice_meter(cx))
            .when(!voice.on, |header| header.child(self.voice_take_level(cx)))
            .child(self.voice_settings_gear(cx));
        if let Some(take) = takes.selected() {
            header = header.child(
                self.take_button(
                    "take-pitch",
                    pitch_label(take, self.transpose),
                    i18n::t(if shift(take, self.transpose).is_some() {
                        "player.voice.pitchFollowHelp"
                    } else {
                        "player.voice.pitchFollowOffHelp"
                    }),
                    shift(take, self.transpose).is_some(),
                    blocked,
                )
                .on_click(cx.listener(|this, _, _, cx| this.toggle_take_pitch(cx))),
            );
            if takes.focused {
                let label = i18n::t("player.voice.deleteTake");
                let mut actions = div()
                    .id("take-actions")
                    .role(gpui_kit::accesskit::Role::Group)
                    .aria_label(i18n::t("player.voice.takeActions"))
                    .flex()
                    .items_center()
                    .gap(px(5.))
                    .child(
                        self.take_button("take-delete", label.clone(), label, false, blocked)
                            .on_click(cx.listener(|this, _, _, cx| this.edit_take(Edit::Delete, cx))),
                    );
                if take.user_offset_sec != 0. {
                    let label = i18n::t("player.voice.resetPosition");
                    actions = actions.child(
                        self.take_button("take-reset", label.clone(), label, false, blocked)
                            .on_click(
                                cx.listener(|this, _, _, cx| this.edit_take(Edit::Move(0.), cx)),
                            ),
                    );
                }
                header = header.child(actions);
            }
        }
        let status = match takes.lane {
            LaneState::Preparing => Some("player.voice.preparingTake"),
            LaneState::Omitted(LaneOmission::LaneLimit | LaneOmission::NodeLimit) => {
                Some("player.voice.laneTooManyTracks")
            }
            LaneState::Omitted(_) => Some("player.voice.laneUnavailable"),
            _ => None,
        };
        if takes.lane == LaneState::Error && takes.selected.is_some() {
            let label = i18n::t("player.voice.retry");
            header = header.child(
                self.take_button("take-retry", label.clone(), label, false, blocked)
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
            let label = i18n::t("player.voice.retry");
            let hint = i18n::t("player.voice.laneFailed");
            header = header.child(
                self.take_button("take-recover", label, hint, false, blocked)
                    .on_click(
                        cx.listener(move |this, _, _, cx| this.recover_voice_take(id.clone(), cx)),
                    ),
            );
        }
        let clip_bounds = takes.clip_bounds.clone();
        // What needs attention first: the failure, the microphone, the monitor's warning.
        let attention = self.voice_status(cx).map(|line| self.voice_status_row(line, cx));
        let lane_line = takes.error.is_none()
            .then_some(status)
            .flatten()
            .map(|key| div().px(px(12.)).text_size(px(11.)).text_color(rgb(DIM)).child(i18n::t(key)));
        div()
            .id("voice-strip")
            .role(gpui_kit::accesskit::Role::Group)
            .aria_label(i18n::t("player.voice.stripLabel"))
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(4.))
            .py(px(6.))
            .border_b_1()
            .border_color(rgba(0xffffff21))
            .child(header.px(px(12.)))
            .children(attention)
            .children(lane_line)
            .child(
                div()
                    .id("take-clips")
                    .role(gpui_kit::accesskit::Role::Group)
                    .aria_label(i18n::t("player.voice.takesLane"))
                    .relative()
                    .ml(px(timeline_host::LANE_CONTROLS_WIDTH))
                    .flex()
                    .flex_col()
                    .gap(px(2.))
                    .track_focus(&takes.focus)
                    .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| {
                        if this.voice_takes.drag.is_some() {
                            this.voice_takes.drag_now = event.position.x;
                            cx.notify();
                        }
                    }))
                    .child(
                        canvas(
                            move |bounds, _, _| clip_bounds.set(bounds),
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .inset_0(),
                    )
                    .when_some(takes.recording_at, |lane, start| {
                        let tip = i18n::t("player.voice.clipRecording");
                        lane.child(
                            div()
                                .id("take-recording")
                                .ml(px(-timeline_host::LANE_CONTROLS_WIDTH))
                                .mb(px(2.))
                                .px(px(12.))
                                .text_size(px(11.))
                                .text_color(rgb(TAKE_COLORS[3]))
                                .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx))
                                .child(i18n::tv(
                                    "player.voice.recordingInfo",
                                    &[("time", clock((self.playhead.position() - start).max(0.)))],
                                )),
                        )
                    })
                    .children(
                        takes
                            .library
                            .takes
                            .iter()
                            .enumerate()
                            .map(|(index, take)| self.take_clip(index, take, blocked, cx)),
                    ),
            )
    }

    fn take_button(
        &self,
        id: &'static str,
        text: String,
        hint: String,
        active: bool,
        disabled: bool,
    ) -> Stateful<Div> {
        self.track_probe(
            id.into(),
            a11y::button(
                pill(id, text, active)
                    .min_h(px(24.))
                    .h_auto()
                    .px(px(7.))
                    .py(px(2.))
                    .text_size(px(11.)),
                hint.clone(),
            )
            .when(disabled, |d| d.opacity(0.45))
            .tooltip(move |w, cx| {
                gpui_kit::component::tooltip::Tooltip::new(hint.clone()).build(w, cx)
            }),
        )
    }

    /// The live monitor in the strip, as in VoiceStrip.tsx: the Speaker, the level fader and the delay
    /// badge while it is on. State and commands belong to Settings' hub, so this, Settings and
    /// the title-bar chip always show one monitor.
    fn monitor_controls(&self, header: Div, view: &crate::voice_monitor_ui::View, cx: &mut Context<Self>) -> Div {
        let tip = match (&view.reason_text, view.enabled) {
            (Some(reason), _) if !view.on => reason.clone(),
            _ if view.on && view.hint.is_some() => format!("{} · {}", view.label, view.hint.clone().unwrap_or_default()),
            _ => view.label.clone(),
        };
        let name = match (&view.reason_text, view.on) {
            (Some(reason), false) => format!("{}. {reason}", view.label),
            _ => view.label.clone(),
        };
        let usable = view.enabled && !view.pending;
        let icon = crate::voice_monitor_ui::speaker_icon(view.on, view.enabled);
        let speaker = self.track_probe(
            "take-monitor".into(),
            a11y::button(
                pill("take-monitor", "", view.on).min_h(px(24.)).h_auto().px(px(7.)).py(px(2.)).child(icon),
                name,
            )
            .aria_toggled(if view.on { Toggled::True } else { Toggled::False })
            .when(!usable, |d| d.opacity(0.45))
            .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tip.clone()).build(w, cx))
            .on_click(cx.listener(|this, _, _, cx| this.settings.update(cx, |s, cx| s.voice_toggle(cx)))),
        );
        let mut header = header.child(speaker);
        if view.on {
            let weak = cx.entity().downgrade();
            let slider = singz_uikit::settings_range_slider_with_focus(
                "take-monitor-gain",
                view.gain_db as f32,
                crate::voice_monitor_ui::GAIN_MIN_DB as f32,
                crate::voice_monitor_ui::GAIN_MAX_DB as f32,
                1.,
                self.voice_takes.monitor_focus.clone(),
                true,
                move |value, _window, cx| {
                    let _ = weak.update(cx, |player, cx| {
                        player.settings.update(cx, |s, cx| s.voice_set_gain(f64::from(value.round()), cx));
                    });
                },
            )
            .aria_label(view.gain_label.clone())
            .aria_value(view.gain_text.clone())
            .w(px(110.));
            header = header
                .child(self.track_probe("take-monitor-gain".into(), div().id("take-monitor-gain-host").w(px(110.)).child(slider)))
                .child(
                    div().flex_none().min_w(px(40.)).font_family("SingZ Mono 400").text_size(px(11.)).text_color(rgb(DIM))
                        .child(view.gain_text.clone()),
                );
            if let Some((text, badge_tip, delayed)) = view.badge.clone() {
                let tooltip: SharedString = badge_tip.clone().into();
                header = header.child(self.track_probe(
                    "take-monitor-badge".into(),
                    a11y::text_region("take-monitor-badge", format!("{text}. {badge_tip}"))
                        .flex_none().px(px(7.)).py(px(2.)).rounded_full().border_1()
                        .border_color(if delayed { rgb(0xef695a) } else { rgba(0xffffff33) })
                        .font_family("SingZ Mono 400").text_size(px(11.))
                        .text_color(if delayed { rgb(0xef695a) } else { rgb(DIM) })
                        .tooltip(move |w, cx| gpui_kit::component::tooltip::Tooltip::new(tooltip.clone()).build(w, cx))
                        .child(text),
                ));
            }
        }
        header
    }

    fn take_clip(
        &self,
        index: usize,
        take: &Summary,
        blocked: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let takes = &self.voice_takes;
        let number = takes.library.takes.len() - index;
        let color = TAKE_COLORS[(number - 1) % TAKE_COLORS.len()];
        let selected = takes.selected.as_ref() == Some(&take.take_id);
        let start = (take.start_position_sec + take.user_offset_sec).max(0.);
        let label = i18n::tv(
            "player.voice.clipLabel",
            &[("n", number.to_string()), ("time", clock(start))],
        );
        let title_key = match take.status.as_str() {
            "partial" => "player.voice.takeInfoPartial",
            "recovered" => "player.voice.takeInfoRecovered",
            _ => "player.voice.takeInfo",
        };
        let title = take.name.clone().unwrap_or_else(|| {
            i18n::tv(
                title_key,
                &[
                    ("n", number.to_string()),
                    ("time", clock(take.duration_sec)),
                ],
            )
        });
        let tag = (selected && shifted(take, self.transpose))
            .then(|| i18n::t("player.voice.voiceShifted"));
        // The tooltip names the take, then only what differs from the song (takeTags), then the hint.
        let tags = model::take_tags(
            take.tempo,
            take.transpose_semitones,
            selected && shifted(take, self.transpose),
            take.settings_changed,
        );
        let silent = selected && model::take_is_silent(&self.voice_takes.peaks);
        let mut hint_parts = vec![title.clone()];
        hint_parts.extend(tags.iter().map(strip_text));
        hint_parts.push(i18n::t("player.voice.clipHint"));
        let hint = hint_parts.join(" · ");
        let drag_shown = takes.drag.as_ref().filter(|(id, ..)| *id == take.take_id).and_then(|(_, origin, from)| {
            let width = f64::from(f32::from(takes.clip_bounds.get().size.width));
            let dx = f64::from(f32::from(takes.drag_now - *origin));
            (dx.abs() >= 3. && width > 0.).then(|| {
                let span = self.duration * f64::from(self.view_end - self.view_start);
                let end = (self.duration - (take.duration_sec * take.tempo).max(0.)).max(0.);
                (from + dx * span / width).clamp(0., end)
            })
        });
        let position_tag = drag_shown.map(|at| i18n::tv("player.voice.positionAt", &[("time", clock(at))]));
        let silent_tag = (silent && drag_shown.is_none()).then(|| i18n::t("player.voice.takeSilent"));
        let shown = drag_shown.unwrap_or(start);
        let id = take.take_id.clone();
        let length = take.duration_sec * take.tempo;
        let span = f64::from(self.view_end - self.view_start).max(f64::EPSILON);
        let viewport_fraction = |position: f64| {
            ((position / self.duration.max(f64::EPSILON) - f64::from(self.view_start)) / span)
                .clamp(0., 1.) as f32
        };
        let left = viewport_fraction(shown);
        let end = viewport_fraction(shown + length);
        if left == 1. || end == 0. {
            return div();
        }
        let peaks = takes.peaks.clone();
        div().relative().h(px(26.)).overflow_hidden().child(
            self.track_probe(
                format!("take-clip-{index}"),
                a11y::button(
                    div()
                        .id(("take-clip", index))
                        .absolute()
                        .left(relative(left))
                        .w(relative(end - left))
                        .h_full()
                        .min_w(px(if tag.is_some() { 160. } else { 100. }))
                        .rounded(px(4.))
                        .border_1()
                        .border_color(rgb(color).alpha(if selected { 0.9 } else { 0.45 }))
                        .bg(rgb(color).alpha(if selected { 0.20 } else { 0.10 }))
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .px(px(5.))
                        .cursor(if blocked {
                            CursorStyle::Arrow
                        } else {
                            CursorStyle::PointingHand
                        })
                        .child(
                            div()
                                .truncate()
                                .text_size(px(11.))
                                .text_color(rgb(TEXT))
                                .child(title),
                        )
                        .children(tag.map(|tag| {
                            self.track_probe(
                                "take-shifted".into(),
                                div()
                                    .id("take-shifted")
                                    .truncate()
                                    .text_size(px(10.))
                                    .text_color(rgb(color))
                                    .child(tag),
                            )
                        }))
                        .children(position_tag.or(silent_tag).map(|text| {
                            div().id("take-clip-tag").truncate().text_size(px(10.)).text_color(rgb(color)).child(text)
                        }))
                        .when(selected, |d| d.child(take_waveform(peaks, color))),
                    label,
                )
                .aria_selected(selected)
                .tooltip(move |w, cx| {
                    gpui_kit::component::tooltip::Tooltip::new(hint.clone()).build(w, cx)
                })
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, event: &MouseDownEvent, w, cx| {
                        if this.voice_takes.capture_busy() || this.voice_takes.editing() {
                            return;
                        }
                        this.voice_takes.focus.focus(w, cx);
                        this.select_take(id.clone(), cx);
                        this.voice_takes.drag_now = event.position.x;
                        this.voice_takes.drag = Some((id.clone(), event.position.x, start));
                    }),
                )
                .on_mouse_up(
                    MouseButton::Left,
                    cx.listener(|this, event: &MouseUpEvent, _, cx| {
                        this.finish_take_drag(event.position.x, cx);
                    }),
                )
                .on_mouse_up_out(
                    MouseButton::Left,
                    cx.listener(|this, event: &MouseUpEvent, _, cx| {
                        this.finish_take_drag(event.position.x, cx);
                    }),
                ),
            ),
        )
    }

    fn voice_command(&self, request: Request) -> anyhow::Result<voice::Responses> {
        self.backend
            .as_ref()
            .context("Voice is unavailable")?
            .voice_in_epoch(self.voice_takes.epoch, request)
    }

    fn start_take_job(
        &mut self,
        work: impl FnOnce(Cancellation) -> anyhow::Result<Work> + Send + 'static,
        cx: &mut Context<Self>,
    ) {
        let token = Cancellation::default();
        let worker_token = token.clone();
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        self.voice_takes.job = Some(Job { token, receiver });
        cx.background_spawn(async move {
            let _ = sender.send(work(worker_token));
            poll_cadence::kick();
        })
        .detach();
    }

    fn list_takes(&mut self, edit: Option<(String, Edit)>, cx: &mut Context<Self>) {
        let Some(song) = self.voice_takes.song.clone() else {
            return;
        };
        let directory = audio_devices::directory();
        let initialize = self.voice_takes.conformer.is_none();
        self.start_take_job(
            move |_| {
                let store = Store::new(directory)?;
                if let Some((id, edit)) = edit {
                    match edit {
                        Edit::Move(offset) => store.move_take(&song, &id, offset)?,
                        Edit::Effects(effects) => store.set_effects(&song, &id, &effects)?,
                        Edit::Delete => store.remove(&song, &id)?,
                    }
                }
                let library = read_library(&store, &song)?;
                Ok(Work::Listed(
                    library,
                    initialize.then(|| Conformer::new(store)),
                ))
            },
            cx,
        );
    }

    fn prepare_take(&mut self, cx: &mut Context<Self>) {
        let Some(take) = self.voice_takes.selected().cloned() else {
            self.voice_takes.lane = LaneState::Idle;
            return;
        };
        let Some(project) = &self.project else {
            return;
        };
        let status = self.transport_flight.timing_status.as_ref();
        let nodes = status.map_or(0, |status| {
            status.graph_nodes.saturating_sub(
                if status.lane_ids.iter().any(|id| id == voice::TAKE_LANE) {
                    3
                } else {
                    0
                },
            )
        });
        if let Some(reason) =
            LaneOmission::check(project.graph.is_some(), project.lanes.len(), nodes)
        {
            self.voice_takes.lane = LaneState::Omitted(reason);
            return;
        }
        if !self.audio_available() || self.duration <= 0. || !project.has_audio() {
            return;
        }
        self.voice_takes.cancel_work();
        self.voice_takes.lane = LaneState::Preparing;
        let Some(conformer) = self.voice_takes.conformer.clone() else {
            return;
        };
        let options = Options {
            output_rate: OUTPUT_RATE,
            song_duration_project_frames: (self.duration * f64::from(OUTPUT_RATE)).round() as u64,
            effects: None,
        };
        self.start_take_job(
            move |token| {
                let runner = OneShot {
                    executable: voice_helper(),
                };
                let source = conformer.conform_cancellable(
                    &take.song_id,
                    &take.take_id,
                    &options,
                    &runner,
                    token,
                )?;
                let store = Store::new(audio_devices::directory())?;
                let peaks = store
                    .peaks(&take.song_id, &take.take_id, 256)
                    .map_or_else(|_| vec![], |p| p.peaks);
                Ok(Work::Prepared(source, peaks))
            },
            cx,
        );
    }

    fn select_take(&mut self, id: String, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() || self.voice_takes.editing() {
            return;
        }
        self.voice_takes.focused = true;
        if self.voice_takes.selected.as_ref() != Some(&id) {
            self.voice_takes.selected = Some(id);
            self.voice_takes.peaks = Arc::default();
            self.prepare_take(cx);
        }
        cx.notify();
    }

    fn edit_take(&mut self, edit: Edit, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() || self.voice_takes.editing() {
            return;
        }
        let Some(take) = self.voice_takes.selected() else {
            return;
        };
        let id = take.take_id.clone();
        let song = take.song_id.clone();
        self.voice_takes.error = None;
        if matches!(edit, Edit::Delete) {
            let request = Request::TakeLane {
                song,
                source: None,
                cancellation: Cancellation::default(),
                mix: self.voice_takes.mix,
            };
            self.request_take_lane(LaneReply::Delete(id), request);
        } else {
            self.list_takes(Some((id, edit)), cx);
        }
        cx.notify();
    }

    fn move_take(&mut self, target: f64, cx: &mut Context<Self>) {
        let Some(take) = self.voice_takes.selected() else {
            return;
        };
        let end = (self.duration - (take.duration_sec * take.tempo).max(0.)).max(0.);
        let offset = target.clamp(0., end) - take.start_position_sec;
        if (offset - take.user_offset_sec).abs() >= 0.0001 {
            self.edit_take(Edit::Move(offset), cx);
        }
    }

    fn toggle_take_pitch(&mut self, cx: &mut Context<Self>) {
        let Some(take) = self.voice_takes.selected() else {
            return;
        };
        let mut effects = take.effects.clone();
        if let Some(slot) = effects.iter_mut().find(|slot| slot.id == "pitch-follow") {
            slot.enabled = !slot.enabled;
        } else {
            effects.extend(default_effects());
        }
        self.edit_take(Edit::Effects(effects), cx);
    }

    fn request_take_lane(&mut self, action: LaneReply, request: Request) {
        match self.voice_command(request) {
            Ok(receiver) => self.voice_takes.lane_reply = Some((action, receiver)),
            Err(error) => {
                self.voice_takes.lane = LaneState::Error;
                self.take_error(error.to_string(), "player.voice.laneFailed");
            }
        }
    }

    fn toggle_take_mix(&mut self, solo: bool, cx: &mut Context<Self>) {
        let takes = &self.voice_takes;
        if takes.capture_busy()
            || takes.job.is_some()
            || takes.recovery.is_some()
            || !matches!(takes.lane, LaneState::Ready(_))
        {
            return;
        }
        let mix = &mut self.voice_takes.want_mix;
        if solo {
            mix.solo = !mix.solo;
        } else {
            mix.muted = !mix.muted;
        }
        self.pump_take_mix();
        cx.notify();
    }

    fn take_error(&mut self, error: String, key: &'static str) {
        let key = self.classify_take_error(&error, key);
        // A refused microphone is shown as the permission state, with its own button.
        self.voice_takes.error = (key != "player.voice.permNeeded").then_some(key);
        diagnostics::event(
            "voice",
            format!("Voice take: {error}"),
            diagnostics::Level::Warn,
        );
    }

    fn arm_take(&mut self, arm: bool, cx: &mut Context<Self>) {
        if arm {
            let input = self.voice_input();
            let request = Request::Arm {
                uid: input.0.clone(),
                channel: input.1,
            };
            self.voice_takes.requested_arm = Some(input);
            self.request_capture(CaptureAction::Arm, request);
        } else {
            self.request_capture(CaptureAction::Disarm, Request::Disarm);
        }
        cx.notify();
    }

    fn request_capture(&mut self, action: CaptureAction, request: Request) {
        self.voice_takes.error = None;
        match self.voice_command(request) {
            Ok(receiver) => self.voice_takes.capture = Some((action, receiver)),
            Err(error) => {
                self.voice_takes.waiting_for_play = None;
                if action == CaptureAction::Arm {
                    self.voice_takes.requested_arm = None;
                }
                self.take_error(error.to_string(), "player.voice.errGeneric");
            }
        }
    }

    pub(super) fn toggle_voice_record(&mut self, cx: &mut Context<Self>) {
        if self.voice_takes.capture.is_some() || self.voice_takes.editing()
            || self.voice_takes.strip.refresh.capture_pending()
        {
            return;
        }
        if self.voice_takes.recording_at.is_some() {
            self.request_capture(CaptureAction::Stop, Request::Stop);
        } else if self.can_start_voice_record() {
            if !self.refresh_before_voice_capture(CaptureIntent::Record) {
                self.start_voice_record(cx);
            }
        }
        cx.notify();
    }

    fn can_start_voice_record(&self) -> bool {
        self.screen == Screen::Player
            && self.voice_takes.waiting_for_play.is_none()
            && self.voice_takes.song.is_some()
            && self.project.as_ref().is_some_and(integration::Project::has_audio)
            && self.audio_available()
            && !self.source_blocks_except_rate()
    }

    fn resume_voice_capture(&mut self, intent: CaptureIntent, cx: &mut Context<Self>) {
        if self.screen != Screen::Player || self.loading || self.desktop_exit.is_some()
            || self.voice_takes.capture_busy()
        {
            return;
        }
        match intent {
            CaptureIntent::Arm => self.arm_take(true, cx),
            CaptureIntent::Record if !self.voice_takes.editing() && self.can_start_voice_record() => {
                self.start_voice_record(cx);
            }
            CaptureIntent::Record => {}
        }
    }

    pub(super) fn cancel_pending_voice_capture(&mut self) -> bool {
        let fetching = self.voice_takes.strip.refresh.take_capture().is_some();
        let starting = self.voice_takes.waiting_for_play.take().is_some();
        fetching || starting
    }

    fn start_voice_record(&mut self, cx: &mut Context<Self>) {
        self.voice_takes.waiting_for_play = Some(Instant::now() + Duration::from_secs(8));
        if self.voice_takes.armed.as_ref() != Some(&self.voice_input()) {
            self.arm_take(true, cx);
        }
        if !self.playing
            && !self.transport_flight.counting_in
            && !self.transport_flight.native_play.payload().is_some_and(|playing| *playing)
        {
            self.native_transport(transport::TransportEvent::Play, cx);
        }
    }

    fn advance_voice_record(&mut self) {
        let Some(deadline) = self.voice_takes.waiting_for_play else {
            return;
        };
        if self.voice_takes.capture.is_some() {
            return;
        }
        if Instant::now() >= deadline {
            self.voice_takes.waiting_for_play = None;
            self.take_error("Song did not start".into(), "player.voice.errGeneric");
            return;
        }
        let Some(project) = self.project.as_ref() else {
            return;
        };
        if !self.playing
            || self.transport_flight.counting_in
            || !self
                .transport_flight
                .timing_status
                .as_ref()
                .is_some_and(|status| status.transport_state == 2)
        {
            return;
        }
        let Some((input, channel)) = &self.voice_takes.armed else {
            return;
        };
        let take = voice::Start {
            song_title: project.name.clone(),
            song_artist: String::new(),
            device_name: input.clone(),
            channel: *channel,
        };
        self.voice_takes.waiting_for_play = None;
        self.request_capture(CaptureAction::Start, Request::Start(take));
    }

    fn finish_voice_take(&mut self, result: voice::StopResult, cx: &mut Context<Self>) {
        self.voice_takes.recording_at = None;
        if self.voice_takes.song.as_deref() == Some(result.take.song_id()) {
            a11y::announce_recording(a11y::Recording::Stopped);
            self.voice_takes.selected = Some(result.take.take_id().into());
            self.voice_takes.focused = false;
            self.list_takes(None, cx);
        }
    }

    fn recover_voice_take(&mut self, id: String, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() || self.voice_takes.editing() {
            return;
        }
        let Some(song) = self.voice_takes.song.clone() else {
            return;
        };
        let Some(backend) = &self.backend else {
            return;
        };
        match backend.recover_voice_take(song, id) {
            Ok(receiver) => self.voice_takes.recovery = Some(receiver),
            Err(error) => self.take_error(error.to_string(), "player.voice.errGeneric"),
        }
        cx.notify();
    }

    pub(super) fn poll_voice_takes(&mut self, cx: &mut Context<Self>) {
        let epoch = self
            .backend
            .as_ref()
            .map_or(0, integration::Backend::current_epoch);
        let mut changed = false;
        if self.screen != Screen::Player || self.loading || self.desktop_exit.is_some() {
            changed |= self.cancel_pending_voice_capture();
        }
        if epoch != self.voice_takes.epoch {
            let takes = &mut self.voice_takes;
            takes.cancel_work();
            takes.epoch = epoch;
            takes.song = None;
            takes.library = Library::default();
            takes.selected = None;
            takes.focused = false;
            takes.peaks = Arc::default();
            takes.lane = LaneState::Idle;
            takes.native_lane = None;
            takes.lane_reply = None;
            takes.recovery = None;
            takes.waiting_for_play = None;
            takes.recording_at = None;
            if takes.capture.as_ref().is_some_and(|(action, _)| {
                matches!(action, CaptureAction::Start | CaptureAction::Stop)
            }) {
                takes.capture = None;
            }
            takes.error = None;
            takes.strip.reset_for_song();
            changed = true;
        }

        if !self.loading && self.native_epoch == epoch && self.voice_takes.song.is_none() {
            if let Some(directory) = self
                .project
                .as_ref()
                .and_then(|project| project.dir.to_str())
            {
                self.voice_takes.song =
                    Some(voice::song_id::stable_song_id(directory, Some(directory)));
                self.voice_takes.strip.reset_for_song();
                self.refresh_voice_inputs(false);
                self.list_takes(None, cx);
                changed = true;
            }
        }
        if let Some(result) = self.voice.rearmed.take() {
            if let Err(error) = result {
                self.voice_takes.armed = None;
                self.take_error(error, "player.voice.errGeneric");
            }
            changed = true;
        }
        if let Some((song, _)) = self.voice.interrupted.take() {
            // The input went away mid-take: what was kept is named in the message (errDeviceLost).
            let kept = self.voice_takes.recording_at.map(|start| (self.playhead.position() - start).max(0.));
            self.voice_takes.recording_at = None;
            self.voice_takes.strip.kept_sec = kept.unwrap_or(0.);
            self.voice_takes.strip.record_failed = true;
            // Only a take in progress has anything "kept"; an armed input that went away just has no input.
            self.voice_takes.error = Some(model::failure_key(if kept.is_some() { Failure::DeviceLost } else { Failure::NoInput }));
            if self.voice_takes.song.as_ref() == Some(&song) {
                self.list_takes(None, cx);
            }
            changed = true;
        }
        if let Some(error) = self.voice.error.take() {
            if !matches!(
                self.voice_takes.error,
                Some(key) if key == model::failure_key(Failure::DeviceLost) || key == model::failure_key(Failure::NoInput)
            ) {
                self.take_error(error, "player.voice.errGeneric");
            }
            changed = true;
        }
        if let Some(result) = self.voice.last_take.take() {
            if self
                .voice_takes
                .capture
                .as_ref()
                .is_some_and(|(action, _)| *action == CaptureAction::Start)
            {
                self.voice_takes.capture = None;
            }
            self.finish_voice_take(result, cx);
            changed = true;
        }
        changed |= self.poll_take_capture(cx);
        let was_waiting = self.voice_takes.waiting_for_play.is_some();
        self.advance_voice_record();
        changed |= was_waiting != self.voice_takes.waiting_for_play.is_some();
        changed |= self.poll_take_files(cx);
        changed |= self.poll_take_lane(cx);
        if let Some(status) = &self.transport_flight.timing_status {
            if let LaneState::Ready(revision) = self.voice_takes.lane {
                if status.lane_revision > revision
                    && !status.lane_ids.iter().any(|id| id == voice::TAKE_LANE)
                    && !self.voice_takes.capture_busy()
                    && !self.voice_takes.editing()
                {
                    self.prepare_take(cx);
                    changed = true;
                }
            }
        }
        if self.voice_takes.lane == LaneState::Idle
            && self.voice_takes.selected.is_some()
            && !self.voice_takes.capture_busy()
            && !self.voice_takes.editing()
            && self.audio_available()
            && self.duration > 0.
        {
            self.prepare_take(cx);
            changed = true;
        }
        let monitor_on = self.settings.read(cx).voice_on();
        changed |= self.poll_voice_strip(monitor_on, cx);
        changed |= self.pump_take_mix();
        if changed {
            cx.notify();
        }
    }

    fn poll_take_capture(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((action, receiver)) = &self.voice_takes.capture else {
            return false;
        };
        let action = *action;
        let Some(result) = receive(receiver) else {
            return false;
        };
        self.voice_takes.capture = None;
        if action == CaptureAction::Arm {
            self.voice_takes.finish_arm(matches!(&result, Ok(Response::Armed(_))));
        }
        match (action, result) {
            (CaptureAction::Arm, Ok(Response::Armed(_))) => {
                a11y::announce(i18n::t("player.voice.announceArmed"));
            }
            (CaptureAction::Disarm, Ok(Response::Done)) => {
                self.voice_takes.armed = None;
                a11y::announce(i18n::t("player.voice.announceDisarmed"));
            }
            (CaptureAction::Start, Ok(Response::Done)) => {
                self.voice_takes.recording_at = Some(self.playhead.position());
                a11y::announce(i18n::t("player.voice.announceRecording"));
            }
            (CaptureAction::Stop, Ok(Response::Finished(result))) => {
                self.finish_voice_take(result, cx)
            }
            (_, result) => {
                self.voice_takes.waiting_for_play = None;
                if action == CaptureAction::Stop {
                    self.voice_takes.recording_at = None;
                }
                self.take_error(
                    result
                        .err()
                        .unwrap_or_else(|| "Unexpected capture receipt".into()),
                    "player.voice.errGeneric",
                );
            }
        }
        true
    }

    fn poll_take_files(&mut self, cx: &mut Context<Self>) -> bool {
        if let Some(result) = self.voice_takes.recovery.as_ref().and_then(receive) {
            self.voice_takes.recovery = None;
            match result {
                Ok(Response::Recovered(_)) => self.list_takes(None, cx),
                Err(error) => self.take_error(error, "player.voice.errGeneric"),
                _ => self.take_error(
                    "Unexpected recovery receipt".into(),
                    "player.voice.errGeneric",
                ),
            }
            return true;
        }
        let Some(job) = &self.voice_takes.job else {
            return false;
        };
        let result = match job.receiver.try_recv() {
            Ok(result) => result,
            Err(std::sync::mpsc::TryRecvError::Empty) => return false,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                Err(anyhow::anyhow!("Voice file job stopped"))
            }
        };
        let job = self.voice_takes.job.take().unwrap();
        match result {
            Ok(Work::Listed(library, conformer)) => {
                if std::mem::take(&mut self.voice_takes.strip.discard_announce) {
                    a11y::announce(i18n::t("player.voice.announceDiscarded"));
                }
                if conformer.is_some() {
                    self.voice_takes.conformer = conformer;
                }
                self.voice_takes.library = library;
                if self.voice_takes.selected().is_none() {
                    self.voice_takes.selected = self
                        .voice_takes
                        .library
                        .takes
                        .first()
                        .map(|take| take.take_id.clone());
                }
                self.prepare_take(cx);
            }
            Ok(Work::Prepared(source, peaks)) => {
                #[cfg(feature = "ui-tests")]
                {
                    self.voice_takes.conformed_path = Some(source.path.clone());
                }
                // A fresh token fences the queued actor swap once the file
                // worker's own job and cancellation token retire.
                let cancellation = Cancellation::default();
                self.voice_takes.swap = Some(cancellation.clone());
                self.voice_takes.peaks = Arc::new(peaks);
                let mix = self.voice_takes.want_mix;
                self.request_take_lane(
                    LaneReply::Install(mix),
                    Request::TakeLane {
                        song: self.voice_takes.song.clone().unwrap(),
                        source: Some(source),
                        cancellation,
                        mix,
                    },
                );
            }
            Err(error) => {
                // A delete whose file job failed was not discarded: nothing to announce later.
                self.voice_takes.strip.discard_announce = false;
                self.voice_takes.lane = LaneState::Error;
                self.take_error(error.to_string(), "player.voice.laneFailed");
            }
        }
        drop(job);
        true
    }

    fn poll_take_lane(&mut self, cx: &mut Context<Self>) -> bool {
        let Some((_, receiver)) = &self.voice_takes.lane_reply else {
            return false;
        };
        let Some(result) = receive(receiver) else {
            return false;
        };
        let (action, _) = self.voice_takes.lane_reply.take().unwrap();
        self.voice_takes.swap = None;
        match (action, result) {
            (LaneReply::Install(mix), Ok(Response::Lane(omission, revision))) => {
                self.voice_takes.lane =
                    omission.map_or(LaneState::Ready(revision), LaneState::Omitted);
                self.voice_takes.mix = mix;
            }
            (LaneReply::Delete(id), Ok(Response::Lane(None, _))) => {
                self.voice_takes.strip.discard_announce = true;
                self.list_takes(Some((id, Edit::Delete)), cx)
            }
            (LaneReply::Mix(mix), Ok(Response::Done)) => self.voice_takes.mix = mix,
            (_, result) => {
                self.voice_takes.lane = LaneState::Error;
                self.take_error(
                    result
                        .err()
                        .unwrap_or_else(|| "Unexpected take lane receipt".into()),
                    "player.voice.laneFailed",
                );
            }
        }
        true
    }
}

fn take_waveform(peaks: Arc<Vec<f32>>, color: u32) -> impl IntoElement {
    let scale = crate::waveform::peak_scale(&peaks);
    canvas(
        |_, _, _| (),
        move |bounds, (), w, _| {
            let width = f32::from(bounds.size.width).max(1.);
            for (index, peak) in peaks.iter().enumerate() {
                let x = width * index as f32 / peaks.len() as f32;
                let height = ((f64::from(*peak) * scale).min(1.) as f32 * 14.).max(1.);
                w.paint_quad(fill(
                    Bounds::new(
                        point(bounds.left() + px(x), bounds.bottom() - px(height)),
                        size(px(1.), px(height)),
                    ),
                    rgb(color).alpha(0.4),
                ));
            }
        },
    )
    .absolute()
    .inset_0()
}

fn voice_helper() -> std::path::PathBuf {
    gated_env!("SINGZ_GPUI_AUDIO_HELPER")
        .map(Into::into)
        .unwrap_or_else(|| {
            std::env::current_exe()
                .unwrap_or_default()
                .with_file_name(if cfg!(windows) {
                    "singz-gpui-audio.exe"
                } else {
                    "singz-gpui-audio"
                })
        })
}

fn receive<T>(
    receiver: &std::sync::mpsc::Receiver<Result<T, String>>,
) -> Option<Result<T, String>> {
    match receiver.try_recv() {
        Ok(result) => Some(result),
        Err(std::sync::mpsc::TryRecvError::Empty) => None,
        Err(std::sync::mpsc::TryRecvError::Disconnected) => {
            Some(Err("Voice request stopped".into()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Takes;

    #[test]
    fn refused_rearm_forgets_the_closed_input_and_request() {
        let cx = gpui_kit::TestAppContext::single();
        let mut takes = cx.update(Takes::new);
        takes.requested_arm = Some(("builtin".into(), 0));
        takes.finish_arm(true);
        assert_eq!(takes.armed, Some(("builtin".into(), 0)));
        takes.requested_arm = Some(("busy input".into(), 0));
        takes.finish_arm(false);
        assert_eq!(takes.armed, None, "the failed replacement closed the built-in input");
        assert_eq!(takes.requested_arm, None, "no arm is pending after the refusal");
    }
}
