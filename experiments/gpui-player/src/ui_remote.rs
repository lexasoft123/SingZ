//! Hidden, muted remote control for looking at any screen beside Electron's (tests/visual).
//!
//! The caller writes `request.json` ({"action": …}) and reads `receipt.json`, as in tests/perf.
//! Between requests the loop plays the display link, so animations and polls run as in a real window.
use super::*;
use std::{path::{Path, PathBuf}, time::Duration};

/// An abandoned run ends by itself.
const IDLE_LIMIT: Duration = Duration::from_secs(45 * 60);
const TICK: Duration = Duration::from_millis(8);

/// What the next file or folder panel answers; nothing means it was cancelled.
static PICK: std::sync::Mutex<Option<Vec<PathBuf>>> = std::sync::Mutex::new(None);

pub fn take_pick() -> Option<Vec<PathBuf>> {
    PICK.lock().unwrap().take()
}

fn receipt(dir: &Path, action: &str, result: anyhow::Result<serde_json::Value>) -> anyhow::Result<()> {
    let value = match result {
        Ok(detail) => serde_json::json!({"action": action, "completed": true, "detail": detail}),
        Err(error) => serde_json::json!({"action": action, "completed": false, "error": format!("{error:#}")}),
    };
    let tmp = dir.join("receipt.tmp");
    std::fs::write(&tmp, serde_json::to_vec(&value)?)?;
    std::fs::rename(tmp, dir.join("receipt.json"))?;
    Ok(())
}

fn frame(window: &mut Window, app: &mut App) -> anyhow::Result<()> {
    anyhow::ensure!(!window.is_visible() && !window.is_window_active(), "the remote-controlled window became visible");
    let pending = window.simulate_next_frame(app);
    if pending > 0 { window.refresh(); }
    if pending > 0 || window.is_dirty() { window.draw(app).clear(app); }
    Ok(())
}

fn number(command: &serde_json::Value, key: &str) -> anyhow::Result<f32> {
    let value = command[key].as_f64().ok_or_else(|| anyhow::anyhow!("missing number '{key}'"))?;
    anyhow::ensure!(value.is_finite(), "invalid number '{key}'");
    Ok(value as f32)
}

/// `probe` names a control the UI tests already track; otherwise `x` and `y` in window points.
fn target(command: &serde_json::Value, player: &Player, cx: &App) -> anyhow::Result<Point<Pixels>> {
    if let Some(probe) = command["probe"].as_str() {
        return player.track_bounds.borrow().get(probe).copied()
            .or_else(|| player.transport.read(cx).bounds(probe))
            .or_else(|| player.metronome_open.then(|| player.metronome_ui.read(cx).bounds.borrow().get(probe).copied()).flatten())
            .or_else(|| player.stem_export_open.then(|| player.stem_export_dialog.read(cx).bounds(probe)).flatten())
            .map(|b| b.center())
            .ok_or_else(|| anyhow::anyhow!("no control named '{probe}' on screen"));
    }
    Ok(point(px(number(command, "x")?), px(number(command, "y")?)))
}

fn hover(window: &mut Window, app: &mut App, position: Point<Pixels>, pressed: bool) {
    window.dispatch_event(PlatformInput::MouseMove(MouseMoveEvent {
        position, pressed_button: pressed.then_some(MouseButton::Left), modifiers: Modifiers::default(),
    }), app);
    window.draw(app).clear(app);
}

fn button(command: &serde_json::Value) -> MouseButton {
    if command["button"].as_str() == Some("right") { MouseButton::Right } else { MouseButton::Left }
}

fn press(window: &mut Window, app: &mut App, position: Point<Pixels>, button: MouseButton, click_count: usize) {
    window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { position, button, click_count, ..Default::default() }), app);
}

fn release(window: &mut Window, app: &mut App, position: Point<Pixels>, button: MouseButton, click_count: usize) {
    window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { position, button, click_count, ..Default::default() }), app);
}

fn stroke(window: &mut Window, app: &mut App, keystroke: Keystroke) {
    window.dispatch_keystroke(keystroke.clone(), app);
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), app);
}

pub fn run(handle: AnyWindowHandle, view: Entity<Player>, dir: PathBuf, cx: &mut App) {
    cx.spawn(async move |cx| {
        let result: anyhow::Result<()> = async {
            std::fs::create_dir_all(&dir)?;
            handle.update(cx, |_, window, _| window.resize(size(px(1280.), px(820.))))?;
            let mut last_request = Instant::now();
            loop {
                handle.update(cx, |_, window, app| frame(window, app))??;
                let request = dir.join("request.json");
                if !request.exists() {
                    anyhow::ensure!(last_request.elapsed() < IDLE_LIMIT, "no request for {IDLE_LIMIT:?}");
                    cx.background_executor().timer(TICK).await;
                    continue;
                }
                last_request = Instant::now();
                let command: serde_json::Value = serde_json::from_slice(&std::fs::read(&request)?)?;
                std::fs::remove_file(&request)?;
                let action = command["action"].as_str().unwrap_or("").to_owned();
                if action == "quit" {
                    receipt(&dir, &action, Ok(serde_json::json!({})))?;
                    return Ok(());
                }
                let step: anyhow::Result<serde_json::Value> = async {
                    match action.as_str() {
                        "catalog-clock" => handle.update(cx, |_, window, app| {
                            let bars = number(&command, "bars")?;
                            let entry = command["entry"].as_f64().unwrap_or(0.78) as f32;
                            view.read(app).library.clone().update(app, |library, cx| {
                                library.set_animation_time(bars, cx);
                                library.set_entry_time(entry, cx);
                            });
                            frame(window, app)?;
                            Ok(serde_json::json!({"bars": bars, "entry": entry}))
                        })?,
                        "opening-preview" => handle.update(cx, |_, window, app| {
                            let title = command["title"].as_str().ok_or_else(|| anyhow::anyhow!("missing title"))?;
                            let elapsed = Duration::try_from_secs_f32(number(&command, "elapsed")?)?;
                            let stage = match command["stage"].as_str() {
                                Some("opening") => integration::OpenStage::Opening,
                                Some("reading") => integration::OpenStage::ReadingStems,
                                Some("waveforms") => integration::OpenStage::DrawingWaveforms,
                                Some("starting") => integration::OpenStage::StartingPlayback,
                                _ => anyhow::bail!("unknown opening stage"),
                            };
                            view.update(app, |player, cx| {
                                player.loading = true;
                                player.open_title = title.to_owned().into();
                                player.open_stage = stage;
                                player.open_fraction = stage.fraction(elapsed);
                                cx.notify();
                            });
                            frame(window, app)?;
                            Ok(serde_json::json!({"fraction": stage.fraction(elapsed)}))
                        })?,
                        "shot" => handle.update(cx, |_, window, app| {
                            let path = command["path"].as_str().ok_or_else(|| anyhow::anyhow!("missing path"))?;
                            frame(window, app)?;
                            let image = window.render_to_image()?;
                            image.save(path)?;
                            Ok(serde_json::json!({"path": path, "pixels": [image.width(), image.height()], "scale": window.scale_factor()}))
                        })?,
                        "click" => handle.update(cx, |_, window, app| {
                            let at = target(&command, view.read(app), app)?;
                            let (button, count) = (button(&command), command["count"].as_u64().unwrap_or(1) as usize);
                            hover(window, app, at, false);
                            for n in 1..=count.max(1) {
                                press(window, app, at, button, n);
                                window.draw(app).clear(app);
                                release(window, app, at, button, n);
                            }
                            Ok(serde_json::json!({"at": [f32::from(at.x), f32::from(at.y)]}))
                        })?,
                        "hover" => handle.update(cx, |_, window, app| {
                            let at = target(&command, view.read(app), app)?;
                            hover(window, app, at, false);
                            Ok(serde_json::json!({"at": [f32::from(at.x), f32::from(at.y)]}))
                        })?,
                        // Press, move in steps, and release unless `hold` keeps the button down for a screenshot.
                        "drag" => {
                            let from = handle.update(cx, |_, _, app| target(&command, view.read(app), app))??;
                            let to = point(px(number(&command, "toX")?), px(number(&command, "toY")?));
                            handle.update(cx, |_, window, app| { hover(window, app, from, false); press(window, app, from, MouseButton::Left, 1); })?;
                            for n in 1..=12 {
                                let t = n as f32 / 12.;
                                let at = point(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
                                handle.update(cx, |_, window, app| hover(window, app, at, true))?;
                                cx.background_executor().timer(TICK).await;
                            }
                            if command["hold"].as_bool() != Some(true) {
                                handle.update(cx, |_, window, app| release(window, app, to, MouseButton::Left, 1))?;
                            }
                            Ok(serde_json::json!({}))
                        }
                        "release" => handle.update(cx, |_, window, app| {
                            let at = target(&command, view.read(app), app)?;
                            release(window, app, at, MouseButton::Left, 1);
                            Ok(serde_json::json!({}))
                        })?,
                        "scroll" => handle.update(cx, |_, window, app| {
                            let position = target(&command, view.read(app), app)?;
                            let delta = point(px(command["dx"].as_f64().unwrap_or(0.) as f32), px(-(command["dy"].as_f64().unwrap_or(0.) as f32)));
                            window.dispatch_event(PlatformInput::Scroll(ScrollEvent { position, delta: ScrollDelta::Pixels(delta), ..Default::default() }), app);
                            Ok(serde_json::json!({}))
                        })?,
                        "key" => {
                            let key = command["key"].as_str().unwrap_or("").to_owned();
                            handle.update(cx, |_, window, app| -> anyhow::Result<()> {
                                let os = app.platform_info().os;
                                stroke(window, app, Keystroke::parse_with_os(&key, os)?);
                                Ok(())
                            })??;
                            Ok(serde_json::json!({}))
                        }
                        "type" => {
                            let text = command["text"].as_str().ok_or_else(|| anyhow::anyhow!("missing text"))?;
                            for c in text.chars() {
                                let key = if c == ' ' { "space".to_owned() } else { c.to_lowercase().to_string() };
                                let keystroke = Keystroke { modifiers: Modifiers::default(), key, key_char: Some(c.to_string()) };
                                handle.update(cx, |_, window, app| { stroke(window, app, keystroke); window.draw(app).clear(app); })?;
                            }
                            Ok(serde_json::json!({}))
                        }
                        "pick" => {
                            let paths = if let Some(paths) = command["paths"].as_array() {
                                paths.iter().map(|path| path.as_str().map(PathBuf::from)
                                    .ok_or_else(|| anyhow::anyhow!("Picker paths must be strings")))
                                    .collect::<anyhow::Result<Vec<_>>>()?
                            } else {
                                command["path"].as_str().map(PathBuf::from).into_iter().collect()
                            };
                            *PICK.lock().unwrap() = (!paths.is_empty()).then_some(paths);
                            Ok(serde_json::json!({}))
                        }
                        "file-drag" => handle.update(cx, |_, window, app| {
                            let event = if let Some(path) = command["path"].as_str() {
                                let position = target(&command, view.read(app), app)?;
                                FileDropEvent::Entered { position, paths: ExternalPaths(std::iter::once(PathBuf::from(path)).collect()) }
                            } else {
                                FileDropEvent::Exited
                            };
                            window.dispatch_event(PlatformInput::FileDrop(event), app);
                            window.draw(app).clear(app);
                            Ok(serde_json::json!({}))
                        })?,
                        "resize" => {
                            let to = size(px(number(&command, "width")?), px(number(&command, "height")?));
                            handle.update(cx, |_, window, _| window.resize(to))?;
                            Ok(serde_json::json!({}))
                        }
                        "reduce-motion" => handle.update(cx, |_, _, app| {
                            app.set_reduce_motion(command["enabled"].as_bool().unwrap_or(true));
                            Ok(serde_json::json!({}))
                        })?,
                        "draw-budget" => handle.update(cx, |_, window, app| {
                            let mut samples = [0.; 120];
                            let before = alloc_probe::count();
                            for sample in &mut samples {
                                let instant = Instant::now();
                                frame(window, app)?;
                                *sample = instant.elapsed().as_secs_f64() * 1000.;
                            }
                            samples.sort_by(f64::total_cmp);
                            Ok(serde_json::json!({
                                "samples": samples.len(), "p50Ms": samples[59], "p95Ms": samples[113],
                                "maxMs": samples[119], "paintAllocations": alloc_probe::count() - before,
                            }))
                        })?,
                        "state" => handle.update(cx, |_, window, app| {
                            let player = view.read(app);
                            let mut probes: serde_json::Map<_, _> = player.track_bounds.borrow().iter().map(|(name, b)| (name.clone(), serde_json::json!(
                                [f32::from(b.left()), f32::from(b.top()), f32::from(b.size.width), f32::from(b.size.height)].map(|v| v.round() as i32)))).collect();
                            if let Some(b) = player.transport.read(app).bounds("transport-record") {
                                probes.insert("transport-record".into(), serde_json::json!([b.left(), b.top(), b.size.width, b.size.height].map(|p| f32::from(p).round() as i32)));
                            }
                            let viewport = window.viewport_size();
                            Ok(serde_json::json!({
                                "viewport": [f32::from(viewport.width), f32::from(viewport.height)], "loading": player.loading, "playing": player.playing,
                                "song": player.project.as_ref().map(|p| p.name.clone()), "position": player.playhead.position(), "duration": player.duration,
                                "view": [player.view_start, player.view_end], "waveforms": waveform::peaks_report(),
                                "waveformMetrics": waveform::metrics(),
                                "notice": player.notice, "probes": probes,
                                "voice": player.voice_take_status(),
                                "framesRequested": UI_FRAME_REQUESTS.load(std::sync::atomic::Ordering::Relaxed),
                                "frameDemand": UI_FRAME_DEMAND_BITS.load(std::sync::atomic::Ordering::Relaxed),
                                "paintAllocations": alloc_probe::count(),
                            }))
                        })?,
                        other => Err(anyhow::anyhow!("unknown action '{other}'")),
                    }
                }.await;
                // Let the click, key or resize settle on screen before answering.
                let settle = Duration::from_millis(command["waitMs"].as_u64().unwrap_or(if action == "shot" || action == "state" { 0 } else { 150 }).min(120_000));
                let started = Instant::now();
                while started.elapsed() < settle {
                    handle.update(cx, |_, window, app| frame(window, app))??;
                    cx.background_executor().timer(TICK).await;
                }
                receipt(&dir, &action, step)?;
            }
        }.await;
        match result {
            Ok(()) => { let _ = cx.update(|cx| cx.quit()); }
            Err(error) => { eprintln!("UI_REMOTE failed: {error:#}"); std::process::exit(1); }
        }
    }).detach();
}
