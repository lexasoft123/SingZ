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
use std::{collections::HashMap, time::Duration};

#[path = "voice_lane_ui.rs"]
pub(crate) mod lane_ui;
pub(super) use lane_ui::RecordControl;
use lane_ui::{LiveWave, scale_voice_peak, take_song_span};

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
    visuals: HashMap<String, TakeVisual>,
    next_take_number: usize,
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
    Listed(Library, Option<Conformer>, bool),
    Prepared(Conformed, Option<Arc<Vec<f32>>>),
}

pub(super) struct Takes {
    epoch: u64,
    song: Option<String>,
    library: Library,
    selected: Option<String>,
    focused: bool,
    clip_hint_suspended: bool,
    clip_focus: HashMap<String, FocusHandle>,
    lane_focus: HashMap<&'static str, FocusHandle>,
    clip_scroll: ScrollHandle,
    voice_targets: Rc<RefCell<Vec<Bounds<Pixels>>>>,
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
    armed_since: Option<Instant>,
    implicit_arm: bool,
    requested_arm: Option<(String, u32)>,
    capture: Option<(CaptureAction, voice::Responses)>,
    waiting_for_play: Option<Instant>,
    recording_at: Option<f64>,
    recovery: Option<voice::Responses>,
    job: Option<Job>,
    lane_reply: Option<(LaneReply, voice::Responses)>,
    lane: LaneState,
    preparing_since: Option<Instant>,
    move_conform_due: Option<Instant>,
    native_lane: Option<(u64, u64)>,
    #[cfg(feature = "ui-tests")]
    test_lane: Option<LaneState>,
    #[cfg(feature = "ui-tests")]
    conformed_path: Option<std::path::PathBuf>,
    // Keep cancellation alive after conform, while a swap awaits admission.
    swap: Option<Cancellation>,
    conformer: Option<Conformer>,
    conformed_wave: Option<(f64, f64, Arc<Vec<f32>>)>,
    live: Option<LiveWave>,
    drag: Option<(String, Pixels, f64)>,
    deferred_move: Option<(String, f64)>,
    /// The song position a move being saved leads to.
    saving_move: Option<(String, f64)>,
    /// Clips that were removed. The next render returns their keyboard focus to the player.
    removed_focus: Vec<FocusHandle>,
    clip_bounds: Rc<Cell<Bounds<Pixels>>>,
    lane_bounds: Rc<Cell<Bounds<Pixels>>>,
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
            clip_hint_suspended: false,
            clip_focus: HashMap::new(),
            lane_focus: [
                "take-input", "take-arm", "take-monitor", "take-mute", "take-solo",
                "take-pitch", "take-reset", "take-delete", "take-retry", "take-recover",
                "take-error-retry", "take-allow-mic", "take-check-inputs", "take-clip-led",
            ].into_iter().map(|id| (id, cx.focus_handle().tab_stop(true))).collect(),
            clip_scroll: ScrollHandle::new(),
            voice_targets: Rc::default(),
            monitor_focus: cx.focus_handle().tab_stop(true),
            mix: TakeMix::default(),
            want_mix: TakeMix::default(),
            strip: Strip::new(cx),
            drag_now: px(0.),
            armed: None,
            armed_since: None,
            implicit_arm: false,
            requested_arm: None,
            capture: None,
            waiting_for_play: None,
            recording_at: None,
            recovery: None,
            job: None,
            lane_reply: None,
            lane: LaneState::Idle,
            preparing_since: None,
            move_conform_due: None,
            native_lane: None,
            #[cfg(feature = "ui-tests")]
            test_lane: None,
            #[cfg(feature = "ui-tests")]
            conformed_path: None,
            swap: None,
            conformer: None,
            conformed_wave: None,
            live: None,
            drag: None,
            deferred_move: None,
            saving_move: None,
            removed_focus: Vec::new(),
            clip_bounds: Default::default(),
            lane_bounds: Default::default(),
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
        self.armed_since = self.armed.as_ref().map(|_| Instant::now());
    }

    fn editing(&self) -> bool {
        self.job.is_some() || self.lane_reply.is_some() || self.recovery.is_some() || self.move_conform_due.is_some()
    }

    /// Where the take will be once the moves asked for so far are done.
    fn requested_start(&self, take: &Summary) -> f64 {
        [&self.deferred_move, &self.saving_move].into_iter().flatten()
            .find(|(id, _)| *id == take.take_id)
            .map_or(take.start_position_sec + take.user_offset_sec, |(_, target)| *target)
    }

    fn audible(&self) -> Option<&Summary> {
        let id = self.selected.as_deref()?;
        self.library.takes.iter().find(|take| take.take_id == id)
    }

    fn cancel_work(&mut self) {
        self.job = None;
        self.move_conform_due = None;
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

#[derive(Clone)]
struct TakeVisual {
    number: usize,
    span: f64,
    peaks: Arc<Vec<f32>>,
    silent: bool,
    /// The recording could be read. A failed read is tried again with the next list.
    read: bool,
}

fn read_library(
    store: &Store,
    song: &str,
    mut previous: HashMap<String, TakeVisual>,
    next_take_number: usize,
    token: &Cancellation,
) -> anyhow::Result<Library> {
    let interrupted = store.interrupted(song)?;
    let mut takes = store.list(song)?;
    takes.retain(|take| interrupted.binary_search(&take.take_id).is_err());
    let mut visuals = HashMap::with_capacity(takes.len());
    let mut next = next_take_number.max(1);
    for take in takes.iter().rev() {
        token.check()?;
        let known = previous.remove(&take.take_id);
        let known_number = known.as_ref().map(|visual| visual.number);
        let visual = known.filter(|visual| visual.read).unwrap_or_else(|| {
            let peaks = store.peaks(song, &take.take_id, 2000).map(|p| p.peaks);
            let read = peaks.is_ok();
            let mut peaks = peaks.unwrap_or_default();
            let silent = model::take_is_silent(&peaks);
            peaks.iter_mut().for_each(|peak| *peak = scale_voice_peak(*peak));
            let span = store.read(song, &take.take_id).ok()
                .and_then(|sidecar| take_song_span(sidecar.value(), take.duration_sec))
                .unwrap_or(take.duration_sec * take.tempo);
            let number = known_number.unwrap_or_else(|| {
                next += 1;
                next - 1
            });
            TakeVisual { number, span, peaks: Arc::new(peaks), silent, read }
        });
        visuals.insert(take.take_id.clone(), visual);
    }
    Ok(Library { takes, interrupted, visuals, next_take_number: next })
}

impl Player {
    pub(super) fn voice_capture_in_progress(&self) -> bool {
        self.voice_takes.capture_busy()
    }

    pub(super) fn relabel_voice_for_import_copy(&mut self, epoch: u64) {
        let takes = &mut self.voice_takes;
        if takes.epoch == self.native_epoch {
            // Copy relabels the existing connection; it is still recording
            // and playing back the original song until the destination opens.
            takes.epoch = epoch;
            if let Some((old_epoch, revision)) = takes.native_lane
                && old_epoch == self.native_epoch
            {
                takes.native_lane = Some((epoch, revision));
            }
        }
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn show_take_preparing_for_test(&mut self, on: bool) {
        let takes = &mut self.voice_takes;
        if on {
            takes.test_lane = Some(std::mem::replace(&mut takes.lane, LaneState::Preparing));
            takes.preparing_since = Some(Instant::now());
        } else if let Some(lane) = takes.test_lane.take() {
            takes.lane = lane;
            takes.preparing_since = None;
        }
    }

    pub(super) fn has_native_take_lane(&self) -> bool {
        self.voice_takes.native_lane == Some((self.native_epoch, self.native_lane_revision))
    }

    pub(super) fn reset_voice_lane_for_song_graph(&mut self) {
        self.voice_takes.native_lane = None;
        if self.voice_takes.lane != LaneState::Preparing {
            self.voice_takes.lane = LaneState::Idle;
        }
    }

    pub(super) fn refresh_voice_song_after_publication(&mut self) {
        // A second publication can have a new take owner within the same
        // native epoch. Reuse the song reset after the old capture has settled.
        self.voice_takes.epoch = 0;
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
    pub(super) fn voice_retry_message(&self, cx: &App) -> Option<String> {
        self.voice_status(cx).filter(|line| line.action == Some(strip_ui::StatusAction::Retry))
            .map(|line| line.text)
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn voice_take_status(&self) -> serde_json::Value {
        let takes = &self.voice_takes;
        let take = takes.audible();
        let status = self.transport_flight.timing_status.as_ref();
        let native_lane = status
            .and_then(|status| status.observed_lanes.as_array())
            .and_then(|lanes| lanes.iter().find(|lane| lane["id"] == voice::TAKE_LANE));
        serde_json::json!({
            "announced": a11y::latest_status().map(|text| text.to_string()),
            "song": takes.song, "take": takes.selected, "count": takes.library.takes.len(),
            "interrupted": takes.library.interrupted.len(), "conformed": takes.conformed_path,
            "takeStatus": take.map(|t| t.status.as_str()), "takeDuration": take.map(|t| t.duration_sec),
            "pitch": take.map(|t| pitch_label(t, self.transpose)), "shifted": take.is_some_and(|t| shifted(t, self.transpose)),
            "offset": take.map(|t| t.user_offset_sec), "playing": self.playing,
            "position": self.playhead.position(), "error": takes.error, "transpose": self.transpose,
            "editSelected": takes.focused, "dragging": takes.drag.is_some(),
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
        let takes = &mut self.voice_takes;
        if key == "escape" {
            takes.clip_hint_suspended = true;
            if takes.drag.take().is_some() {
                cx.notify();
                return true;
            }
            if takes.focused {
                takes.focused = false;
                cx.notify();
                return true;
            }
            return false;
        }
        if takes.clip_hint_suspended {
            takes.clip_hint_suspended = false;
            cx.notify();
        }
        let focused_clip = takes.clip_focus.iter().find(|(_, focus)| focus.is_focused(w)).map(|(id, _)| id.clone());
        let recording = takes.capture_busy();
        if matches!(key, "enter" | "space") && let Some(id) = focused_clip.clone() {
            if !recording && !event.is_held {
                if takes.focused && takes.selected.as_ref() == Some(&id) {
                    takes.focused = false;
                    cx.notify();
                } else {
                    self.select_take(id, cx);
                }
            }
            return true;
        }
        // Delete and the arrows belong to the selected clip itself. From any other control they must not
        // reach a take: a delete removes the recording for good.
        let Some(start) = takes.audible()
            .filter(|take| takes.focused && focused_clip.as_ref() == Some(&take.take_id))
            .map(|take| takes.requested_start(take))
        else {
            return false;
        };
        match key {
            "backspace" | "delete" => {
                if !event.is_held {
                    self.edit_take(Edit::Delete, cx);
                }
            }
            "left" | "right" => {
                let step = if modifiers.shift { 1. } else { 0.1 };
                let delta = if key == "left" { -step } else { step };
                self.move_take(start + delta, cx);
            }
            _ => return false,
        }
        true
    }

    fn take_drag_preview(&self, take: &Summary) -> Option<f64> {
        let takes = &self.voice_takes;
        let (id, origin, start) = takes.drag.as_ref()?;
        let viewport = takes.clip_bounds.get().size.width;
        let width = f64::from(f32::from(if takes.clip_scroll.max_offset().y > px(0.) {
            viewport - px(10.)
        } else {
            viewport
        }));
        let dx = f64::from(f32::from(takes.drag_now - *origin));
        if id != &take.take_id || dx.abs() < 3. || width <= 0. {
            return None;
        }
        let span = self.duration * (self.view_end - self.view_start);
        Some((start + dx * span / width).clamp(0., self.take_max_start(take)))
    }

    fn take_max_start(&self, take: &Summary) -> f64 {
        let span = self.voice_takes.library.visuals.get(&take.take_id)
            .map_or(take.duration_sec * take.tempo, |visual| visual.span);
        (self.duration - span).max(0.)
    }

    pub(super) fn track_voice_drag(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        if self.voice_takes.drag.is_some() {
            if event.pressed_button == Some(MouseButton::Left) {
                if self.voice_takes.drag_now == event.position.x { return; }
                self.voice_takes.drag_now = event.position.x;
            } else {
                self.voice_takes.drag = None;
            }
            cx.notify();
        }
    }

    pub(super) fn finish_take_drag(&mut self, x: Pixels, cx: &mut Context<Self>) {
        if self.voice_takes.drag.is_none() { return; }
        self.voice_takes.drag_now = x;
        let target = self.voice_takes.audible().and_then(|take| self.take_drag_preview(take));
        self.voice_takes.drag = None;
        if let Some(target) = target { self.move_take(target, cx); }
        cx.notify();
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn focus_take_clip(&self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let focus = self.voice_takes.clip_focus.get(id);
        focus.inspect(|focus| focus.focus(window, cx)).is_some()
    }

    /// True when the clip or clip action that had the keyboard focus was removed.
    pub(super) fn take_focus_removed(&mut self, window: &Window) -> bool {
        let takes = &mut self.voice_takes;
        let clip = takes.removed_focus.drain(..).any(|focus| focus.is_focused(window));
        let visible = takes.audible().filter(|_| takes.focused);
        clip || visible.is_none() && takes.lane_focus["take-delete"].is_focused(window)
            || visible.is_none_or(|take| take.user_offset_sec == 0.)
                && takes.lane_focus["take-reset"].is_focused(window)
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
        let previous = self.voice_takes.library.visuals.clone();
        let next_take_number = self.voice_takes.library.next_take_number;
        let moved = matches!(edit, Some((_, Edit::Move(_))));
        self.start_take_job(
            move |token| {
                let store = Store::new(directory)?;
                if let Some((id, edit)) = edit {
                    match edit {
                        Edit::Move(offset) => store.move_take(&song, &id, offset)?,
                        Edit::Effects(effects) => store.set_effects(&song, &id, &effects)?,
                        Edit::Delete => store.remove(&song, &id)?,
                    }
                }
                let library = read_library(&store, &song, previous, next_take_number, &token)?;
                Ok(Work::Listed(
                    library,
                    initialize.then(|| Conformer::new(store)),
                    moved,
                ))
            },
            cx,
        );
    }

    fn prepare_take(&mut self, cx: &mut Context<Self>) {
        let Some(take) = self.voice_takes.audible().cloned() else {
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
        self.voice_takes.preparing_since = Some(Instant::now());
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
                let first_frame = source.placement_frame.clamp(0, source.duration_frames as i64) as u64;
                // Without them the clip keeps the waveform of the recording.
                let peaks = voice::store::wav_peaks(&source.path, 2000, first_frame)
                    .map(|p| Arc::new(p.peaks.into_iter().map(scale_voice_peak).collect())).ok();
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
        self.voice_takes.clip_hint_suspended = false;
        if self.voice_takes.selected.as_ref() != Some(&id) {
            self.voice_takes.selected = Some(id);
            self.voice_takes.conformed_wave = None;
            self.prepare_take(cx);
        }
        cx.notify();
    }

    fn edit_take(&mut self, edit: Edit, cx: &mut Context<Self>) {
        if self.voice_takes.capture_busy() || self.voice_takes.editing() {
            return;
        }
        let Some(take) = self.voice_takes.audible() else {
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
        if self.voice_takes.capture_busy() { return; }
        let Some(take) = self.voice_takes.audible() else { return; };
        let target = target.clamp(0., self.take_max_start(take));
        let request = Some((take.take_id.clone(), target));
        if self.voice_takes.editing() {
            self.voice_takes.deferred_move = request;
            return;
        }
        let offset = ((target - take.start_position_sec) * 1000.).round() / 1000.;
        if (offset - take.user_offset_sec).abs() < 0.0001 { return; }
        self.voice_takes.saving_move = request;
        self.edit_take(Edit::Move(offset), cx);
    }

    fn toggle_take_pitch(&mut self, cx: &mut Context<Self>) {
        let Some(take) = self.voice_takes.audible() else {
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
        if action != CaptureAction::Disarm || !self.voice_takes.implicit_arm {
            self.voice_takes.error = None;
        }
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
        if self.voice_takes.capture.is_some() || self.voice_takes.strip.refresh.capture_pending() {
            return;
        }
        if self.voice_takes.recording_at.is_some() {
            let running = self.transport_flight.native_play.payload().copied().unwrap_or(self.playing);
            if running { self.native_command("pause".into(), cx); }
            self.request_capture(CaptureAction::Stop, Request::Stop);
        } else if self.can_start_voice_record() && self.record_block().is_none() && !self.voice_takes.editing() {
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
        // Arm, the active-clip actions and Pitch follow can lose their focus
        // stops during capture. Route the next R through the mounted player.
        self.focus_player = true;
        self.voice_takes.waiting_for_play = Some(Instant::now() + Duration::from_secs(8));
        if self.voice_takes.armed.as_ref() != Some(&self.voice_input()) {
            self.voice_takes.implicit_arm = self.voice_takes.armed.is_none();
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
        self.voice_takes.live = None;
        if self.voice_takes.song.as_deref() == Some(result.take.song_id()) {
            let take = result.take.value();
            if take["status"] == "partial-device-lost" {
                self.voice_takes.strip.kept_sec = take["durationSec"].as_f64().unwrap_or_default();
                self.take_error("device-lost".into(), "player.voice.errGeneric");
            } else {
                a11y::announce_recording(a11y::Recording::Stopped);
            }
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
            takes.clip_hint_suspended = false;
            takes.conformed_wave = None;
            takes.live = None;
            takes.drag = None;
            takes.deferred_move = None;
            takes.saving_move = None;
            takes.clip_focus.clear();
            takes.clip_scroll.set_offset(point(px(0.), px(0.)));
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
            if let Some(song) = self
                .project
                .as_ref()
                .and_then(|project| project.voice_song_id.clone())
            {
                self.voice_takes.song = Some(song);
                self.voice_takes.strip.reset_for_song();
                self.refresh_voice_inputs(false);
                self.list_takes(None, cx);
                changed = true;
            }
        }
        if let Some(result) = self.voice.rearmed.take() {
            if let Err(error) = result {
                self.voice_takes.armed = None;
                self.voice_takes.armed_since = None;
                self.take_error(error, "player.voice.errGeneric");
            }
            changed = true;
        }
        if let Some((song, _)) = self.voice.interrupted.take() {
            // The input went away mid-take: what was kept is named in the message (errDeviceLost).
            let kept = self.voice_takes.recording_at.map(|start| (self.playhead.position() - start).max(0.));
            self.voice_takes.recording_at = None;
            self.voice_takes.live = None;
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
                .is_some_and(|(action, _)| matches!(action, CaptureAction::Start | CaptureAction::Stop))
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
        if self.voice_takes.move_conform_due.is_some_and(|at| Instant::now() >= at)
            && !self.voice_takes.capture_busy()
        {
            self.voice_takes.move_conform_due = None;
            self.prepare_take(cx);
            changed = true;
        }
        if !self.voice_takes.editing() && !self.voice_takes.capture_busy()
            && let Some((id, target)) = self.voice_takes.deferred_move.take()
            && self.voice_takes.selected.as_ref() == Some(&id)
        {
            self.move_take(target, cx);
            changed = true;
        }
        if self.voice_takes.implicit_arm && !self.voice_takes.capture_busy() {
            if self.voice_takes.armed.is_some() {
                self.arm_take(false, cx);
            }
            self.voice_takes.implicit_arm = false;
            changed = true;
        }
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
                self.voice_takes.armed_since = None;
                a11y::announce(i18n::t("player.voice.announceDisarmed"));
            }
            (CaptureAction::Start, Ok(Response::Done)) => {
                self.voice_takes.recording_at = Some(self.playhead.position());
                self.voice_takes.focused = false;
                self.voice_takes.live = Some(LiveWave::start(f64::from(self.native_rate)));
                a11y::announce(i18n::t("player.voice.announceRecording"));
            }
            (CaptureAction::Stop, Ok(Response::Finished(result))) => {
                self.finish_voice_take(result, cx)
            }
            (_, result) => {
                self.voice_takes.waiting_for_play = None;
                if action == CaptureAction::Stop {
                    self.voice_takes.recording_at = None;
                    self.voice_takes.live = None;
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
        self.voice_takes.saving_move = None;
        match result {
            Ok(Work::Listed(library, conformer, moved)) => {
                if std::mem::take(&mut self.voice_takes.strip.discard_announce) {
                    a11y::announce(i18n::t("player.voice.announceDiscarded"));
                }
                if conformer.is_some() {
                    self.voice_takes.conformer = conformer;
                }
                let removed = &mut self.voice_takes.removed_focus;
                self.voice_takes.clip_focus.retain(|id, focus| {
                    let kept = library.visuals.contains_key(id);
                    if !kept { removed.push(focus.clone()); }
                    kept
                });
                for take in &library.takes {
                    self.voice_takes.clip_focus.entry(take.take_id.clone())
                        .or_insert_with(|| cx.focus_handle().tab_stop(true));
                }
                self.voice_takes.library = library;
                if self.voice_takes.audible().is_none() {
                    // The next take becomes the one to hear. Nobody selected it for editing.
                    self.voice_takes.focused = false;
                    self.voice_takes.selected = self
                        .voice_takes
                        .library
                        .takes
                        .first()
                        .map(|take| take.take_id.clone());
                }
                if moved {
                    self.voice_takes.lane = LaneState::Preparing;
                    let now = Instant::now();
                    self.voice_takes.preparing_since = Some(now);
                    self.voice_takes.move_conform_due = Some(now + Duration::from_millis(150));
                } else {
                    self.prepare_take(cx);
                }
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
                let first_frame = source.placement_frame.clamp(0, source.duration_frames as i64) as u64;
                self.voice_takes.conformed_wave = peaks.map(|peaks| (
                    first_frame as f64 / f64::from(OUTPUT_RATE),
                    (source.duration_frames - first_frame) as f64 / f64::from(OUTPUT_RATE),
                    peaks,
                ));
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
