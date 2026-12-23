use super::*;

// GPUI keeps the platform file drag active for the whole window and refreshes
// on entry, exit and drop. The overlay has no hitbox, so drop routing can still
// reach the root's ExternalPaths handler.
pub(super) fn overlay() -> impl IntoElement {
    let label = i18n::t("app.drop.release");
    div()
        .absolute()
        .inset_0()
        .bg(rgba(if cfg!(target_os = "windows") {
            0x0c0905bf
        } else {
            0x0c09058c
        }))
        .flex()
        .p(px(16.))
        .child(
            div()
                .size_full()
                .border_1()
                .border_dashed()
                .border_color(rgba(0xffaa3c99))
                .rounded(px(18.))
                .bg(rgba(0xff96280d))
                .flex()
                .items_center()
                .justify_center()
                .font_family(singz_uikit::tokens::DISPLAY_700)
                .text_size(px(24.))
                .text_color(rgb(ACCENT))
                .child(a11y::text_region("file-drop-hint", label.clone()).child(label)),
        )
}
