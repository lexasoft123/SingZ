//! The retained-project playback failure footer and its shareable diagnostic.
use super::*;
use gpui_kit::accesskit::Role;
use gpui_kit::component::tooltip::Tooltip;
use singz_uikit::tokens::{LINE, PANEL};
use singz_uikit::{ghost_pill, settings_control_with_focus, training_primary};

const RETRY: &str = "playback-retry";
const DEVICE: &str = "playback-device";
const COPY: &str = "playback-copy";
const DETAILS: &str = "playback-details";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Diagnostic {
    Transport,
    Native(integration::NativeFailureKind),
    HelperExit(Option<i32>),
    OutputRetry,
    OutputUnavailable,
}

impl Diagnostic {
    pub(super) fn recovery(error: &str) -> Self {
        if error
            .split(": ")
            .any(|part| part == "Selected native output device is unavailable")
        {
            Self::OutputUnavailable
        } else {
            Self::OutputRetry
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::Transport => "prepare-failed",
            Self::Native(kind) => kind.code,
            Self::HelperExit(_) => "provider-failure",
            Self::OutputRetry => "route-rejected",
            Self::OutputUnavailable => "no-device",
        }
    }

    pub(super) fn reason(self) -> String {
        i18n::t(match self {
            Self::Transport => "player.failure.prepare",
            Self::Native(kind) => kind.key,
            Self::HelperExit(_) => "player.failure.providerFailure",
            Self::OutputRetry => "player.failure.route",
            Self::OutputUnavailable => "player.failure.noDevice",
        })
    }

    fn technical(self) -> String {
        // Build clipboard text from controlled fields. Helper replies and error
        // chains may include commands, full paths, or device configuration.
        let detail = match self {
            Self::Transport => "Native transport lost its playback connection.".into(),
            Self::Native(kind) if kind.code == "device-lost" => "The native host reported a disconnected output device.".into(),
            Self::Native(_) => "Native playback reported a terminal failure.".into(),
            Self::HelperExit(Some(code)) => format!("Audio helper exited (OS error {code})."),
            Self::HelperExit(None) => "Audio helper exited.".into(),
            Self::OutputRetry => {
                "Native output recovery did not prepare a playable session.".into()
            }
            Self::OutputUnavailable => {
                "The selected endpoint is absent from the native output inventory.".into()
            }
        };
        format!("{}\n{detail}", self.code())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum RetryOpen {
    Source(std::path::PathBuf),
    Project(std::path::PathBuf),
}

impl RetryOpen {
    /// `input` is the file behind the song of its epoch. Another file may be opening by now; Retry
    /// must reopen the one that failed.
    pub(super) fn after_failure(
        epoch: u64,
        path: std::path::PathBuf,
        input: Option<(u64, std::path::PathBuf)>,
    ) -> Self {
        match input {
            Some((opened, input)) if opened == epoch => Self::Source(input),
            _ => Self::Project(path),
        }
    }
}

struct Failure {
    epoch: u64,
    diagnostic: Diagnostic,
    expanded: bool,
    copied: bool,
    focus_retry: bool,
    retry_open: Option<RetryOpen>,
    lane: Option<integration::FailureLane>,
    open_technical: Option<String>,
}

impl Failure {
    fn technical(&self) -> String {
        self.open_technical.clone().unwrap_or_else(|| self.diagnostic.technical())
    }
}

pub(super) struct Panel {
    failure: Option<Failure>,
    retry: FocusHandle,
    device: FocusHandle,
    copy: FocusHandle,
    details: FocusHandle,
    #[cfg(feature = "ui-tests")]
    bounds: Rc<RefCell<std::collections::BTreeMap<&'static str, Bounds<Pixels>>>>,
}

impl Panel {
    pub(super) fn new(cx: &App) -> Self {
        Self {
            failure: None,
            retry: cx.focus_handle(),
            device: cx.focus_handle(),
            copy: cx.focus_handle(),
            details: cx.focus_handle(),
            #[cfg(feature = "ui-tests")]
            bounds: Default::default(),
        }
    }

    pub(super) fn show(&mut self, epoch: u64, diagnostic: Diagnostic, user_initiated: bool) {
        if self.failure.as_ref().is_some_and(|failure| failure.epoch != epoch) {
            self.clear();
        }
        let failure = self.failure.get_or_insert(Failure {
            epoch,
            diagnostic,
            expanded: false,
            copied: false,
            focus_retry: false,
            retry_open: None,
            lane: None,
            open_technical: None,
        });
        if failure.diagnostic != diagnostic {
            failure.diagnostic = diagnostic;
            failure.copied = false;
        }
        failure.focus_retry |= user_initiated;
    }

    pub(super) fn show_failed_open(
        &mut self,
        epoch: u64,
        diagnostic: Diagnostic,
        target: RetryOpen,
        lane: Option<integration::FailureLane>,
        technical: Option<String>,
    ) {
        self.clear();
        self.show(epoch, diagnostic, true);
        let failure = self.failure.as_mut().unwrap();
        failure.retry_open = Some(target);
        failure.lane = lane;
        failure.open_technical = technical;
    }

    pub(super) fn clear_failed_open(&mut self) {
        if self.failure.as_ref().is_some_and(|failure| failure.retry_open.is_some()) {
            self.clear();
        }
    }

    pub(super) fn clear(&mut self) {
        self.failure = None;
    }

    fn failure(&self, epoch: u64) -> Option<&Failure> {
        self.failure.as_ref().filter(|failure| failure.epoch == epoch)
    }
}

#[derive(Clone, Copy)]
enum Action {
    Retry,
    Device,
    Copy,
    Details,
}

impl Player {
    fn playback_failure_visible(&self) -> bool {
        overlay_gate::may_focus_player()
            && self.playback_failure.failure(self.native_epoch).is_some_and(|failure| {
                if failure.retry_open.is_some() {
                    self.screen == Screen::Library && !self.loading && self.source_job.is_none()
                } else {
                    self.screen == Screen::Player && self.project.is_some() && self.tracks_audio_failed
                }
            })
    }

    fn playback_retry_busy(&self) -> bool {
        self.playback_recovery_pending()
    }

    fn playback_retry_blocked(&self) -> bool {
        self.source_publication.is_none() && self.project_operation_blocks_recovery()
    }

    pub(super) fn playback_failure_reason(&self) -> Option<String> {
        self.playback_failure_visible().then(|| {
            self.playback_failure
                .failure(self.native_epoch)
                .unwrap()
                .diagnostic
                .reason()
        })
    }

    fn playback_failure_action(
        &mut self,
        action: Action,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.playback_failure_visible() {
            return;
        }
        if matches!(action, Action::Retry | Action::Device) && self.playback_retry_busy() {
            return;
        }
        if matches!(action, Action::Retry) && self.playback_retry_blocked() {
            return;
        }
        let failure = self.playback_failure.failure.as_mut().unwrap();
        match action {
            Action::Retry => {
                failure.focus_retry = true;
                match failure.retry_open.clone() {
                    Some(RetryOpen::Source(path)) => self.open_source(path, cx),
                    Some(RetryOpen::Project(path)) => self.open_project(path, cx),
                    None => self.retry_output(cx),
                }
            }
            Action::Device => {
                self.open_desktop_settings(window, cx);
                if self.screen == Screen::Settings {
                    self.settings
                        .update(cx, |settings, cx| settings.request_output_focus(cx));
                }
            }
            Action::Copy => {
                cx.write_to_clipboard(ClipboardItem::new_string(failure.technical()));
                failure.copied = true;
            }
            Action::Details => failure.expanded = !failure.expanded,
        }
        cx.notify();
    }

    pub(super) fn render_playback_failure(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<Stateful<Div>> {
        #[cfg(feature = "ui-tests")]
        self.playback_failure.bounds.borrow_mut().clear();
        if !self.playback_failure_visible() {
            if let Some(failure) = &mut self.playback_failure.failure {
                failure.focus_retry = false;
            }
            if self.screen == Screen::Player
                && overlay_gate::may_focus_player()
                && self.playback_failure.has_focus(window)
            {
                self.focus_handle.focus(window, cx);
            }
            return None;
        }
        let busy = self.playback_retry_busy();
        let retry_enabled = !busy && !self.playback_retry_blocked();
        if self.transport.read(cx).contains_keyboard_focus(window, cx) {
            self.focus_handle.focus(window, cx);
        }
        let panel = &mut self.playback_failure;
        if (!retry_enabled && panel.retry.is_focused(window))
            || (busy && panel.device.is_focused(window))
        {
            self.focus_handle.focus(window, cx);
        }
        if retry_enabled && std::mem::take(&mut panel.failure.as_mut().unwrap().focus_retry) {
            panel.retry.focus(window, cx);
        }
        let failure = panel.failure.as_ref().unwrap();
        let title = i18n::t("player.failure.title");
        let retry = Self::failure_control(
            training_primary(
                RETRY,
                i18n::t(if busy {
                    "player.failure.retrying"
                } else {
                    "player.failure.retry"
                }),
            )
            .h(px(35.5)),
            panel.retry.clone(),
            retry_enabled,
            Action::Retry,
            Some("player.failure.retryHelp"),
            cx,
        );
        let retry = if busy {
            retry.a11y_synthetic_children(|builder| {
                let node = builder.parent_node();
                node.set_busy();
                node.set_disabled();
                node.remove_action(gpui_kit::accesskit::Action::Click);
                node.remove_action(gpui_kit::accesskit::Action::Focus);
            })
        } else {
            retry
        };
        let device = Self::failure_control(
            ghost_pill(DEVICE, i18n::t("player.failure.choose")),
            panel.device.clone(),
            !busy,
            Action::Device,
            Some("player.failure.chooseHelp"),
            cx,
        );
        let copy = Self::failure_control(
            ghost_pill(
                COPY,
                i18n::t(if failure.copied {
                    "player.failure.copied"
                } else {
                    "player.failure.copy"
                }),
            ),
            panel.copy.clone(),
            true,
            Action::Copy,
            Some("player.failure.copy"),
            cx,
        );
        let details_label = i18n::t("player.failure.details");
        let details = Self::failure_control(
            a11y::button(
                div()
                    .id(DETAILS)
                    .cursor_pointer()
                    .text_color(rgb(DIM))
                    .text_size(px(12.))
                    .line_height(px(14.))
                    .child(format!(
                        "{} {details_label}",
                        if failure.expanded { "▾" } else { "▸" }
                    )),
                details_label,
            )
            .aria_expanded(failure.expanded),
            panel.details.clone(),
            true,
            Action::Details,
            None,
            cx,
        );
        #[cfg(feature = "ui-tests")]
        let (retry, device, copy, details) = (
            panel.measure(RETRY, retry),
            panel.measure(DEVICE, device),
            panel.measure(COPY, copy),
            panel.measure(DETAILS, details),
        );
        let narrow = window.viewport_size().width <= px(720.);
        let reason = failure.diagnostic.reason();
        let disclosure = div()
            .flex()
            .flex_col()
            .child(details)
            .when(failure.expanded, |column| {
                let text = failure.technical();
                column.child(
                    a11y::text_region("playback-failure-technical", text.clone())
                        .font_family("SingZ Mono 400")
                        .text_size(px(12.))
                        .line_height(px(14.))
                        .child(text),
                )
            });
        Some(
            a11y::expose_id(
                div()
                    .id("playback-failure")
                    .role(Role::AlertDialog)
                    .aria_label(title.clone()),
            )
            .flex_shrink_0()
            .flex()
            .flex_col()
            .gap(px(8.))
            .px(px(28.))
            .py(px(20.))
            .bg(rgb(PANEL))
            .border_t_1()
            .border_color(rgba(LINE))
            .child(
                div()
                    .flex()
                    .gap(px(if narrow { 12. } else { 24. }))
                    .when(narrow, |row| row.flex_col())
                    .when(!narrow, |row| row.items_center())
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .flex_1()
                            .min_w_0()
                            .gap(px(8.))
                            .child(
                                a11y::heading("playback-failure-title", title.clone(), 2)
                                    .text_size(px(18.))
                                    .line_height(px(21.5))
                                    .font_family("SingZ Display 700")
                                    .child(title),
                            )
                            .child(
                                a11y::text_region("playback-failure-reason", reason.clone())
                                    .line_height(px(21.))
                                    .child(reason),
                            )
                            .when_some(failure.lane.as_ref(), |column, lane| {
                                let text = lane.copy();
                                column.child(a11y::text_region("playback-failure-lane", text.clone())
                                    .line_height(px(21.)).child(text))
                            })
                            .child(disclosure),
                    )
                    .child(
                        div()
                            .flex()
                            .flex_wrap()
                            .gap(px(10.))
                            .child(retry)
                            .child(device)
                            .child(copy),
                    ),
            ),
        )
    }

    fn failure_control(
        control: Stateful<Div>,
        focus: FocusHandle,
        enabled: bool,
        action: Action,
        help: Option<&str>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let handle = cx.entity().downgrade();
        let control = settings_control_with_focus(
            control.when(!enabled, |control| control.opacity(0.45).cursor_default()),
            focus,
            enabled,
            move |window, cx| {
                let _ = handle.update(cx, |player, cx| {
                    player.playback_failure_action(action, window, cx)
                });
            },
        );
        control.when_some(help, |control, key| {
            let label = i18n::t(key);
            control.tooltip(move |window, cx| Tooltip::new(label.clone()).build(window, cx))
        })
    }
}

impl Panel {
    fn has_focus(&self, window: &Window) -> bool {
        [&self.retry, &self.device, &self.copy, &self.details]
            .into_iter()
            .any(|focus| focus.is_focused(window))
    }

    #[cfg(feature = "ui-tests")]
    fn measure(&self, id: &'static str, control: Stateful<Div>) -> Stateful<Div> {
        let bounds = self.bounds.clone();
        control.relative().child(
            canvas(
                move |bounds_here, _, _| {
                    bounds.borrow_mut().insert(id, bounds_here);
                },
                |_, _, _, _| {},
            )
            .absolute()
            .inset_0(),
        )
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn control_bounds(&self, id: &str) -> Option<Bounds<Pixels>> {
        self.bounds.borrow().get(id).copied()
    }

    #[cfg(feature = "ui-tests")]
    pub(super) fn retry_focused(&self, window: &Window) -> bool {
        self.retry.is_focused(window)
    }
}

#[cfg(test)]
mod tests {
    use super::RetryOpen;

    #[test]
    fn retry_reopens_the_file_behind_the_song_that_failed() {
        let (working, chosen) = ("/tmp/working-copy", "/music/chosen.mp3");
        assert_eq!(RetryOpen::after_failure(7, working.into(), Some((7, chosen.into()))),
            RetryOpen::Source(chosen.into()));
        assert_eq!(RetryOpen::after_failure(7, "/songs/saved".into(), Some((6, chosen.into()))),
            RetryOpen::Project("/songs/saved".into()));
        assert_eq!(RetryOpen::after_failure(7, "/songs/saved".into(), None),
            RetryOpen::Project("/songs/saved".into()));
    }
}
