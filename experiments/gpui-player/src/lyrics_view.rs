//! Shaped-line and glow-band caches for the lyric canvas (C-72 a1).
//!
//! Lyric paint asks for the same (text, colour, scale) shapes every frame. The
//! old cache keyed a `HashMap` by an owned `String`, so every lookup, hit or
//! miss, allocated. Here the outer map is keyed by the word text and looked up
//! as `&str`, and the inner map by the plain (colour, scale) bits, so a hit
//! allocates nothing. Both caches are bounded and cleared on project change.
use crate::gpui::{Font, Hsla, RenderImage, ShapedLine, TextRun, Window, px};
use std::{
    collections::HashMap,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};

/// Evaluate the CSS cubic by solving its x coordinate for elapsed time.
fn cubic_ease(time: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    if time <= 0. || time >= 1. {
        return time.clamp(0., 1.);
    }
    let at = |t: f32, a: f32, b: f32| {
        let v = 1. - t;
        t * (3. * v * (a * v + b * t) + t * t)
    };
    let (mut lo, mut hi) = (0., 1.);
    for _ in 0..14 {
        let mid = (lo + hi) / 2.;
        if at(mid, x1, x2) < time { lo = mid; } else { hi = mid; }
    }
    at((lo + hi) / 2., y1, y2)
}

pub(crate) fn css_ease(time: f32) -> f32 {
    cubic_ease(time, 0.25, 0.1, 0.25, 1.)
}

pub(crate) fn panel_ease(time: f32) -> f32 {
    cubic_ease(time, 0.2, 0.7, 0.2, 1.)
}

#[derive(Clone, Copy)]
pub(crate) struct Centering {
    from: f32,
    pub to: f32,
    started: std::time::Instant,
    seconds: f32,
}

impl Centering {
    pub fn new(from: f32, to: f32, started: std::time::Instant) -> Self {
        // Chromium's smooth-scroll curve, measured against the hidden Electron
        // reference for distances from 80 to 1000 logical pixels.
        let seconds = (2. * (to - from).abs()).sqrt() / 60.;
        Self { from, to, started, seconds }
    }

    pub fn at(self, now: std::time::Instant) -> (f32, bool) {
        let fraction = now.saturating_duration_since(self.started).as_secs_f32() / self.seconds;
        if self.seconds == 0. || fraction >= 1. {
            return (self.to, false);
        }
        let eased = cubic_ease(fraction, 0.4, 0., 0., 1.);
        (self.from + (self.to - self.from) * eased, true)
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct RowTransition {
    incoming: Option<usize>,
    outgoing: Option<usize>,
    started: Option<std::time::Instant>,
    from_in: f32,
    from_out: f32,
}

impl RowTransition {
    fn progress(self, now: std::time::Instant, seconds: f32) -> f32 {
        self.started.map_or(1., |start| {
            css_ease(now.saturating_duration_since(start).as_secs_f32() / seconds)
        })
    }

    pub fn sample(&mut self, row: Option<usize>, now: std::time::Instant, seconds: f32, snap: bool) -> f32 {
        if self.incoming != row {
            let progress = self.progress(now, seconds);
            let outgoing = self.incoming.or(self.outgoing);
            self.from_in = row.map_or(0., |i| self.level(i, progress));
            self.from_out = outgoing.map_or(0., |i| self.level(i, progress));
            self.outgoing = outgoing;
            self.incoming = row;
            self.started = Some(now);
        }
        let progress = if snap { 1. } else { self.progress(now, seconds) };
        if progress == 1. {
            self.outgoing = None;
            self.started = None;
        }
        progress
    }

    pub fn level(self, row: usize, progress: f32) -> f32 {
        if self.incoming == Some(row) {
            self.from_in + (1. - self.from_in) * progress
        } else if self.outgoing == Some(row) {
            self.from_out * (1. - progress)
        } else {
            0.
        }
    }
}

/// Interpolate the glyph advances and line geometry using the two cached
/// raster sizes. The transition never creates a new set of atlas sizes per tick.
pub(crate) fn paint_word(
    line: &ShapedLine,
    color: Hsla,
    origin: gpui_kit::Point<gpui_kit::Pixels>,
    scale: f32,
    raster_scale: f32,
    w: &mut Window,
    cx: &mut gpui_kit::App,
) {
    use gpui_kit::{TextAlign, point};
    let line_height = px(25.375 * scale);
    if scale == raster_scale {
        let _ = line.paint(origin, line_height, TextAlign::Left, None, w, cx);
        return;
    }
    let baseline = origin + point(px(0.), w.text_baseline(line.ascent, line.descent, line_height));
    let ratio = scale / raster_scale;
    for run in &line.runs {
        for glyph in &run.glyphs {
            let origin = baseline + glyph.position * ratio;
            if glyph.is_emoji {
                let _ = w.paint_emoji(origin, run.font_id, glyph.id, line.font_size);
            } else {
                let _ = w.paint_glyph(origin, run.font_id, glyph.id, line.font_size, color);
            }
        }
    }
}

/// Upper bound on cached shaped lines. A fully played 800-word song needs about
/// 15 per word (three inactive/measure shapes, the active amber layer and the
/// twelve feather slices); past the bound the cache starts over rather than
/// growing without limit.
const MAX_SHAPES: usize = 24_576;
/// Glow band sets held here are shared `Arc`s from `project_lyrics::GlowCache`,
/// which keeps at most 32 words and 32 MB. This memo only avoids cloning the
/// band vector every frame, so it holds fewer words than that cache does and
/// adds at most the images of those words when the cache has moved on.
const MAX_GLOW_WORDS: usize = 24;

static SHAPE_MISSES: AtomicU64 = AtomicU64::new(0);
static ADVANCING_WORDS: AtomicU64 = AtomicU64::new(0);
static GLOW_DRAWS: AtomicU64 = AtomicU64::new(0);
static COUNTDOWN_PAINTS: AtomicU64 = AtomicU64::new(0);
static COUNTDOWN_REQUESTS: AtomicU64 = AtomicU64::new(0);

/// One advancing (partially filled) word painted this frame.
pub(crate) fn note_advancing_word() {
    ADVANCING_WORDS.fetch_add(1, Ordering::Relaxed);
}
/// One successful advancing-halo image draw (12 per advancing word).
pub(crate) fn note_glow_draw() {
    GLOW_DRAWS.fetch_add(1, Ordering::Relaxed);
}
/// One countdown sprite painted.
pub(crate) fn note_countdown_paint() {
    COUNTDOWN_PAINTS.fetch_add(1, Ordering::Relaxed);
}
/// (advancing words, glow draws, countdown sprites painted, UIKit sprite requests) since launch.
#[cfg(feature = "ui-tests")]
pub(crate) fn paint_counts() -> (u64, u64, u64, u64) {
    (
        ADVANCING_WORDS.load(Ordering::Relaxed),
        GLOW_DRAWS.load(Ordering::Relaxed),
        COUNTDOWN_PAINTS.load(Ordering::Relaxed),
        COUNTDOWN_REQUESTS.load(Ordering::Relaxed),
    )
}

/// Lyric shape-cache misses since launch (test counter).
#[cfg(feature = "ui-tests")]
pub(crate) fn shape_misses() -> u64 {
    SHAPE_MISSES.load(Ordering::Relaxed)
}

type Variant = ([u32; 4], u32);

#[derive(Default)]
pub(crate) struct ShapeCache {
    words: HashMap<String, HashMap<Variant, ShapedLine>>,
    entries: usize,
    bands: HashMap<String, Rc<Vec<Arc<RenderImage>>>>,
    /// Countdown caption sprites already prepared, by caption then (tracking, scale).
    sprites: HashMap<String, Vec<(u32, u32, Arc<singz_uikit::LyricCountdownSprite>)>>,
}

/// UIKit keeps at most 16 caption sprites; so does this memo.
const MAX_SPRITES: usize = 16;

impl ShapeCache {
    pub fn clear(&mut self) {
        self.words.clear();
        self.entries = 0;
        self.bands.clear();
        self.sprites.clear();
    }

    /// The prepared sprite for a countdown caption. `request_lyric_countdown_sprite`
    /// builds an owned key on every call, so a prepared sprite is retained here and
    /// only a caption that is not ready yet goes back to UIKit.
    pub fn countdown_sprite(
        &mut self,
        text: &str,
        tracking: f32,
        window: &mut Window,
        cx: &mut crate::gpui::App,
    ) -> Option<Arc<singz_uikit::LyricCountdownSprite>> {
        let (tracking, scale) = (tracking.to_bits(), window.scale_factor().to_bits());
        if let Some(found) = self
            .sprites
            .get(text)
            .and_then(|list| list.iter().find(|entry| entry.0 == tracking && entry.1 == scale))
        {
            return Some(found.2.clone());
        }
        COUNTDOWN_REQUESTS.fetch_add(1, Ordering::Relaxed);
        let sprite = singz_uikit::request_lyric_countdown_sprite(text, f32::from_bits(tracking), window, cx)?;
        if self.sprites.values().map(Vec::len).sum::<usize>() >= MAX_SPRITES {
            self.sprites.clear();
        }
        self.sprites.entry(text.to_owned()).or_default().push((tracking, scale, sprite.clone()));
        Some(sprite)
    }

    #[cfg(any(test, feature = "ui-tests"))]
    pub fn len(&self) -> usize {
        self.entries
    }

    /// The shaped line for `text` in `color` at `scale`; shapes once per key.
    pub fn shape(&mut self, text: &str, color: Hsla, scale: f32, window: &Window) -> ShapedLine {
        let variant = (
            [color.h.to_bits(), color.s.to_bits(), color.l.to_bits(), color.a.to_bits()],
            scale.to_bits(),
        );
        if let Some(line) = self.words.get(text).and_then(|variants| variants.get(&variant)) {
            return line.clone();
        }
        SHAPE_MISSES.fetch_add(1, Ordering::Relaxed);
        if self.entries >= MAX_SHAPES {
            self.words.clear();
            self.entries = 0;
        }
        let line = window.text_system().shape_line(
            text.to_string().into(),
            px(17.5 * scale),
            &[TextRun {
                len: text.len(),
                font: Font { family: "SingZ Display 650".into(), ..Default::default() },
                color,
                background_color: None,
                underline: None,
                strikethrough: None,
            }],
            None,
        );
        self.entries += 1;
        self.words.entry(text.to_owned()).or_default().insert(variant, line.clone());
        line
    }

    /// The glow bands for `text`, baked by `bake` on first use. The baked
    /// vector is shared, so a hit clones one `Rc`, not the vector.
    pub fn glow_bands(
        &mut self,
        text: &str,
        bake: impl FnOnce() -> Vec<Arc<RenderImage>>,
    ) -> Rc<Vec<Arc<RenderImage>>> {
        if let Some(bands) = self.bands.get(text) {
            return bands.clone();
        }
        if self.bands.len() >= MAX_GLOW_WORDS {
            self.bands.clear();
        }
        let bands = Rc::new(bake());
        self.bands.insert(text.to_owned(), bands.clone());
        bands
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bands() -> Vec<Arc<RenderImage>> {
        vec![Arc::new(RenderImage::new(vec![image::Frame::new(image::RgbaImage::new(1, 1))]))]
    }

    #[test]
    fn glow_bands_are_baked_once_and_shared() {
        let mut cache = ShapeCache::default();
        let mut baked = 0;
        let first = cache.glow_bands("word", || { baked += 1; bands() });
        let second = cache.glow_bands("word", || { baked += 1; bands() });
        assert_eq!(baked, 1, "a hit must not bake again");
        assert!(Rc::ptr_eq(&first, &second), "a hit shares the baked vector instead of cloning it");
    }

    #[test]
    fn glow_bands_stay_bounded_and_clear_with_the_project() {
        let mut cache = ShapeCache::default();
        for word in 0..MAX_GLOW_WORDS * 4 {
            cache.glow_bands(&format!("word{word}"), bands);
            assert!(cache.bands.len() <= MAX_GLOW_WORDS);
        }
        cache.clear();
        assert!(cache.bands.is_empty() && cache.len() == 0);
    }
}


#[cfg(test)]
mod motion_tests {
    use super::{Centering, RowTransition};
    use std::time::{Duration, Instant};

    #[test]
    fn centering_matches_blink_at_fixed_times_and_stops_at_its_target() {
        let start = Instant::now();
        let center = Centering::new(0., 700., start);
        let sample = |millis| center.at(start + Duration::from_millis(millis));
        assert!((sample(167).0 - 332.5).abs() < 1.);
        assert!((sample(250).0 - 534.).abs() < 1.5);
        assert_eq!(sample(625), (700., false));
        // Extra samples cannot affect the same absolute time.
        for millis in (0..250).step_by(8) {
            assert!(sample(millis).1);
        }
        assert!((sample(250).0 - 534.).abs() < 1.5);
        assert_eq!(Centering::new(0., 80., start).at(start + Duration::from_millis(220)), (80., false));
    }

    #[test]
    fn row_transition_reverses_from_its_current_level_and_stops() {
        let start = Instant::now();
        let mut transition = RowTransition::default();
        let first = transition.sample(Some(5), start, 0.15, false);
        assert_eq!(transition.level(5, first), 0.);
        let middle = start + Duration::from_millis(75);
        let progress = transition.sample(Some(5), middle, 0.15, false);
        let level = transition.level(5, progress);
        assert!((0.7..0.9).contains(&level));
        let reversed = transition.sample(Some(6), middle, 0.15, false);
        assert_eq!(transition.level(5, reversed), level);
        assert_eq!(transition.level(6, reversed), 0.);
        let settled = transition.sample(Some(6), middle + Duration::from_millis(150), 0.15, false);
        assert_eq!(settled, 1.);
        assert_eq!(transition.level(5, settled), 0.);
        assert_eq!(transition.level(6, settled), 1.);
    }
}
