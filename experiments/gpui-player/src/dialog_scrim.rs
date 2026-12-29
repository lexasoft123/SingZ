use gpui_kit::*;

pub(crate) fn modal() -> Div {
    fade(singz_uikit::modal_scrim(), 1.)
}

pub(crate) fn fade<E: Styled>(scrim: E, progress: f32) -> E {
    scrim_style(scrim, rgba(0x080603d1).into(), 0.62, 8., progress)
}

pub(crate) fn file_drop() -> Div {
    scrim_style(div(), rgba(0x0c0905bf).into(), 0.55, 7., 1.)
}

#[cfg(all(target_os = "macos", feature = "ui-tests"))]
thread_local! {
    pub(crate) static BENCHMARK_PLAIN_PANELS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(crate) fn panel_glass<E: Styled>(
    mut panel: E,
    radius: f32,
    saturation: f32,
    fallback: Hsla,
    tint: Hsla,
) -> E {
    #[cfg(all(target_os = "macos", feature = "ui-tests"))]
    if BENCHMARK_PLAIN_PANELS.get() {
        return panel.bg(fallback);
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let style = panel.style();
        style.backdrop_blur = Some(px(radius));
        style.backdrop_blur_saturation = Some(saturation);
        style.backdrop_blur_tint = Some(tint);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = (radius, saturation, tint);
    panel.bg(fallback)
}

fn scrim_style<E: Styled>(
    mut scrim: E,
    fallback: Hsla,
    blur_alpha: f32,
    radius: f32,
    progress: f32,
) -> E {
    // The fallback is an ordinary quad. The backend substitutes the lighter
    // tint only when it has a sampleable frame and prepared scratch textures.
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let style = scrim.style();
        style.backdrop_blur = Some(px(radius));
        style.backdrop_blur_opacity = Some(progress);
        style.backdrop_blur_tint = Some(Hsla {
            a: blur_alpha * progress,
            ..fallback
        });
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let _ = (blur_alpha, radius);
    scrim.bg(fallback.opacity(progress))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[::core::prelude::v1::test]
    fn plain_dims_match_uikit_and_file_drop() {
        assert_eq!(modal().style().background, Some(rgba(0x080603d1).into()));
        assert_eq!(
            file_drop().style().background,
            Some(rgba(0x0c0905bf).into())
        );
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[::core::prelude::v1::test]
    fn modal_fades_the_blur_and_both_dim_colors() {
        let mut dialog = fade(singz_uikit::modal_scrim(), 0.25);
        let style = dialog.style();
        assert_eq!(style.backdrop_blur, Some(px(8.)));
        assert_eq!(style.backdrop_blur_opacity, Some(0.25));
        assert_eq!(
            style.backdrop_blur_tint,
            Some(rgb(0x080603).alpha(0.62 * 0.25).into())
        );
        assert_eq!(
            style.background,
            Some(Hsla::from(rgba(0x080603d1)).opacity(0.25).into())
        );

        let mut drop = file_drop();
        assert_eq!(drop.style().backdrop_blur, Some(px(7.)));
        assert_eq!(
            drop.style().backdrop_blur_tint,
            Some(rgb(0x0c0905).alpha(0.55).into())
        );
    }
}
