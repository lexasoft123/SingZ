/// CSS cubic-bezier easing, with the time parameter found by solving x(t).
pub(super) fn cubic_bezier(progress: f32, points: [f32; 4]) -> f32 {
    if progress <= 0. || progress >= 1. {
        return progress.clamp(0., 1.);
    }
    let curve = |t: f32, a: f32, b: f32| {
        let u = 1. - t;
        3. * u * u * t * a + 3. * u * t * t * b + t * t * t
    };
    let (mut low, mut high) = (0., 1.);
    for _ in 0..14 {
        let t = (low + high) * 0.5;
        if curve(t, points[0], points[2]) < progress {
            low = t;
        } else {
            high = t;
        }
    }
    curve((low + high) * 0.5, points[1], points[3])
}

use gpui_kit::*;
use std::time::Instant;

#[derive(Default)]
pub(super) struct SplitRail(Option<(f32, f32, Instant)>);

impl SplitRail {
    pub fn update(&mut self, target: Option<f32>) {
        let now = Instant::now();
        self.0 = target.map(|target| match self.0 {
            Some(transition) if transition.1 == target => transition,
            Some(_) => (self.value_at(now), target, now),
            None => (target, target, now),
        });
    }

    pub fn value(&self) -> f32 {
        self.value_at(Instant::now())
    }

    fn value_at(&self, now: Instant) -> f32 {
        let Some((from, to, start)) = self.0 else { return 0.; };
        let progress = now.duration_since(start).as_secs_f32() / 0.35;
        from + (to - from) * cubic_bezier(progress, [0.25, 0.1, 0.25, 1.])
    }
}

/// Focus follows the interactive range, including the thumb beyond its rail.
pub(super) fn slider_focus_ring(focus: FocusHandle, x: f32, y: f32) -> impl IntoElement {
    canvas(|_, _, _| (), move |bounds, (), window, _| {
        if focus.is_focused(window) && window.last_input_was_keyboard() {
            let footprint = Bounds::new(
                bounds.origin - point(px(x), px(y)),
                bounds.size + size(px(x * 2.), px(y * 2.)),
            );
            window.paint_quad(quad(
                footprint.dilate(px(4.)),
                px(4.),
                transparent_black(),
                px(2.),
                rgba(singz_uikit::tokens::FOCUS_RING),
                BorderStyle::Solid,
            ));
        }
    }).absolute().inset_0()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[::core::prelude::v1::test]
    fn split_rail_eases_for_350_milliseconds_and_clears_on_cancel() {
        let start = Instant::now();
        let mut rail = SplitRail(Some((0.2, 0.7, start)));
        assert_eq!(rail.value_at(start), 0.2);
        let middle = rail.value_at(start + Duration::from_millis(175));
        assert!(middle > 0.45 && middle < 0.7);
        assert_eq!(rail.value_at(start + Duration::from_millis(350)), 0.7);
        rail.update(None);
        assert_eq!(rail.value(), 0.);
        rail.update(Some(0.1));
        assert_eq!(rail.value(), 0.1);
    }

    #[::core::prelude::v1::test]
    fn css_pill_outline_resolves_oversized_radius() {
        let bounds = Bounds::new(point(px(0.), px(0.)), size(px(80.), px(32.)));
        let ring = quad(bounds, px(999.), transparent_black(), px(2.), rgb(0xffa028), BorderStyle::Solid);
        assert_eq!(ring.corner_radii, Corners::all(px(16.)));
    }
}
