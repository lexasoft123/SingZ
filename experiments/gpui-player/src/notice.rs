#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "ui-tests", derive(serde::Serialize), serde(untagged))]
pub(super) enum Notice {
    Error(String),
    Information(String),
}

impl Notice {
    pub fn error(text: impl Into<String>) -> Self {
        Self::Error(text.into())
    }

    pub fn information(text: impl Into<String>) -> Self {
        Self::Information(text.into())
    }

    pub fn is_error(&self) -> bool {
        matches!(self, Self::Error(_))
    }

    #[cfg(feature = "ui-tests")]
    pub fn as_str(&self) -> &str {
        self
    }

    pub fn append_line(&mut self, line: &str) {
        let text = match self {
            Self::Error(text) | Self::Information(text) => text,
        };
        text.push('\n');
        text.push_str(line);
    }
}

impl std::ops::Deref for Notice {
    type Target = str;

    fn deref(&self) -> &str {
        match self {
            Self::Error(text) | Self::Information(text) => text,
        }
    }
}

impl std::fmt::Display for Notice {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self)
    }
}

use gpui_kit::{prelude::FluentBuilder, *};
use std::time::Duration;

/// Source .toast alert for recoverable rename failures.
#[derive(Default)]
pub(super) struct ErrorToast {
    message: Option<SharedString>,
    generation: u64,
    expiry: Option<Task<()>>,
}

impl ErrorToast {
    pub fn visible(&self) -> bool {
        self.message.is_some()
    }

    #[cfg(feature = "ui-tests")]
    pub fn message(&self) -> Option<&str> {
        self.message.as_deref()
    }

    pub fn show(&mut self, message: String, parent: WeakEntity<super::Player>, cx: &mut Context<Self>) {
        self.message = Some(message.into());
        self.generation = self.generation.wrapping_add(1);
        let generation = self.generation;
        self.expiry = Some(cx.spawn(async move |toast, cx| {
            cx.background_executor().timer(Duration::from_secs(7)).await;
            let _ = toast.update(cx, |toast, cx| {
                if toast.generation == generation {
                    toast.message = None;
                    cx.notify();
                    let _ = parent.update(cx, |_, cx| cx.notify());
                }
            });
        }));
        cx.notify();
    }
}

impl Render for ErrorToast {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().when_some(self.message.clone(), |root, message| {
            root.absolute().left_0().right_0().bottom(px(104.)).flex().justify_center()
                .child(div()
                    .id(("rename-error", self.generation as usize))
                    .accessibility_id("rename-error")
                    .role(gpui_kit::accesskit::Role::Alert)
                    .aria_label(message.clone())
                    .max_w(relative(0.72))
                    .bg(rgb(0x2b1c13))
                    .border_1()
                    .border_color(rgba(0xff7a5c73))
                    .text_color(rgb(0xffb9a6))
                    .px(px(18.)).py(px(11.)).rounded(px(12.))
                    .text_size(px(13.)).line_height(px(19.5))
                    .shadow(vec![BoxShadow {
                        color: rgba(0x00000080).into(),
                        offset: point(px(0.), px(12.)),
                        blur_radius: px(20.),
                        spread_radius: px(0.),
                        inset: false,
                    }])
                    .child(message)
                    .with_animation("rename-error-enter", Animation::new(Duration::from_millis(250)), |toast, t| {
                        let t = super::shell_motion::cubic_bezier(t, [0.2, 0.7, 0.2, 1.]);
                        toast.opacity(t).relative().top(px(10. * (1. - t)))
                    }))
        })
    }
}
