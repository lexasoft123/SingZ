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
                .border(px(1.5))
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
                .child(a11y::text_region("file-drop-hint", label.clone())
                    .child(singz_uikit::tracked_label(label, 0.01))),
        )
        .id("desktop-drag-overlay")
        .with_animation("desktop-drag-fade", Animation::new(std::time::Duration::from_millis(150)), |overlay, t| {
            overlay.opacity(crate::shell_motion::cubic_bezier(t, [0.25, 0.1, 0.25, 1.]))
        })
}
