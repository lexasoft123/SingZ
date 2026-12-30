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

pub(super) fn frame(window: &mut Window, app: &mut App) -> anyhow::Result<bool> {
    anyhow::ensure!(!window.is_visible() && !window.is_window_active(), "the remote-controlled window became visible");
    let pending = window.simulate_next_frame(app);
    if pending > 0 { window.refresh(); }
    let redraw = pending > 0 || window.is_dirty();
    if redraw { window.draw(app).clear(app); }
    Ok(redraw)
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
                            #[cfg(target_os = "macos")]
                            let image = window.render_to_image_at_test_scale()?;
                            #[cfg(not(target_os = "macos"))]
                            let image = window.render_to_image()?;
                            image.save(path)?;
                            Ok(serde_json::json!({"path": path, "pixels": [image.width(), image.height()], "scale": window.scale_factor()}))
                        })?,
                        #[cfg(target_os = "macos")]
                        "scale" => handle.update(cx, |_, window, _| {
                            let scale = number(&command, "scale")?;
                            anyhow::ensure!(scale == 1. || scale == 2., "expected a scale of 1 or 2");
                            window.set_scale_factor(scale);
                            Ok(serde_json::json!({"scale": scale}))
                        })?,
                        #[cfg(target_os = "macos")]
                        "blur-settings-layer" => handle.update(cx, |_, window, app| {
                            // Delete owns keyboard navigation. Use test state to
                            // exercise the renderer with both real dialogs mounted.
                            let open = command["open"].as_bool().unwrap_or(true);
                            view.update(app, |p, cx| {
                                anyhow::ensure!(p.project_delete.read(cx).is_open(), "open the fixture delete dialog first");
                                if open {
                                    p.settings.update(cx, |settings, cx| settings.on_open(cx));
                                    p.previous_screen = p.screen;
                                    p.screen = Screen::Settings;
                                } else {
                                    p.screen = p.previous_screen;
                                }
                                cx.notify();
                                Ok::<_, anyhow::Error>(())
                            })?;
                            frame(window, app)?;
                            Ok(serde_json::json!({"settings": open, "delete": true}))
                        })?,
                        #[cfg(target_os = "macos")]
                        "blur-file-drag" => handle.update(cx, |_, window, app| {
                            let entered = command["open"].as_bool().unwrap_or(true);
                            let event = if entered {
                                FileDropEvent::Entered {
                                    position: point(px(450.), px(300.)),
                                    paths: ExternalPaths(vec![PathBuf::from("fixture.mp3")].into()),
                                }
                            } else {
                                FileDropEvent::Exited
                            };
                            window.dispatch_event(PlatformInput::FileDrop(event), app);
                            frame(window, app)?;
                            Ok(serde_json::json!({"fileDrag": app.active_drag_is::<ExternalPaths>()}))
                        })?,
                        #[cfg(target_os = "macos")]
                        "blur-notice" => handle.update(cx, |_, window, app| {
                            let started = Instant::now();
                            let open = command["open"].as_bool().unwrap_or(true);
                            view.update(app, |p, cx| {
                                p.notice = open.then(|| Notice::information("GPU backdrop check"));
                                cx.notify();
                            });
                            frame(window, app)?;
                            window.submit_offscreen_for_test(None);
                            Ok(serde_json::json!({"uiMs": started.elapsed().as_secs_f64() * 1000.}))
                        })?,
                        #[cfg(target_os = "macos")]
                        "blur-idle" => {
                            let started = Instant::now();
                            let mut redraws = 0;
                            let plain_panels = command["panels"].as_bool() == Some(false);
                            while started.elapsed() < Duration::from_secs(2) {
                                redraws += usize::from(handle.update(cx, |_, window, app| {
                                    crate::dialog_scrim::BENCHMARK_PLAIN_PANELS.set(plain_panels);
                                    let result = frame(window, app);
                                    crate::dialog_scrim::BENCHMARK_PLAIN_PANELS.set(false);
                                    result
                                })??);
                                cx.background_executor().timer(TICK).await;
                            }
                            Ok(serde_json::json!({"redraws": redraws, "seconds": started.elapsed().as_secs_f64()}))
                        }
                        #[cfg(target_os = "macos")]
                        "blur-animation" => {
                            assert!(!crate::dialog_scrim::BENCHMARK_PLAIN_PANELS.get());
                            let panels = command["panels"].as_bool();
                            let requested = number(&command, "fps")?;
                            anyhow::ensure!(requested == 60. || requested == 120., "expected 60 or 120 fps");
                            let interval = Duration::from_secs_f64(1. / f64::from(requested));
                            let start = Instant::now();
                            let mut ui_max_ms = 0_f64;
                            let mut missed = 0;
                            let count = requested as u32 * 2;
                            let gpu_times: Option<OffscreenGpuTimes> = command["gpu"].as_bool().unwrap_or(false)
                                .then(|| std::sync::Arc::new(std::sync::Mutex::new(Vec::with_capacity(count as usize))));
                            for index in 0..count {
                                let timestamp = start + interval * index;
                                let wait = timestamp.saturating_duration_since(Instant::now());
                                if !wait.is_zero() { cx.background_executor().timer(wait).await; }
                                let submitted = handle.update(cx, |_, window, app| {
                                    let before = Instant::now();
                                    let library = view.read(app).library.clone();
                                    if let Some(glass) = panels {
                                        crate::dialog_scrim::BENCHMARK_PLAIN_PANELS.set(!glass);
                                        window.refresh();
                                        let result = frame(window, app);
                                        crate::dialog_scrim::BENCHMARK_PLAIN_PANELS.set(false);
                                        result?;
                                    } else {
                                        library.update(app, |library, cx| library.set_animation_time(index as f32 / requested, cx));
                                        frame(window, app)?;
                                    }
                                    window.submit_offscreen_for_test(gpu_times.clone());
                                    Ok::<_, anyhow::Error>(before.elapsed().as_secs_f64() * 1000.)
                                })??;
                                ui_max_ms = ui_max_ms.max(submitted);
                                missed += usize::from(Instant::now() > timestamp + interval);
                            }
                            let elapsed = start.elapsed().as_secs_f64();
                            let gpu_ms = if let Some(times) = gpu_times {
                                let deadline = Instant::now() + Duration::from_secs(5);
                                while times.lock().unwrap().len() < count as usize {
                                    anyhow::ensure!(Instant::now() < deadline, "Metal GPU timing callbacks did not finish");
                                    cx.background_executor().timer(TICK).await;
                                }
                                let samples = std::mem::take(&mut *times.lock().unwrap());
                                Some(samples.into_iter().collect::<Option<Vec<f64>>>()
                                    .ok_or_else(|| anyhow::anyhow!("Metal GPU timestamps unavailable"))?)
                            } else {
                                None
                            };
                            Ok(serde_json::json!({
                                "requestedFps": requested, "submitted": count, "cpuDeadlineMisses": missed,
                                "elapsedSeconds": elapsed, "uiMaxMs": ui_max_ms, "gpuFrameMs": gpu_ms,
                            }))
                        }
                        #[cfg(target_os = "macos")]
                        "blur-frame" => handle.update(cx, |_, window, app| {
                            let started = Instant::now();
                            frame(window, app)?;
                            window.submit_offscreen_for_test(None);
                            Ok(serde_json::json!({"uiMs": started.elapsed().as_secs_f64() * 1000.}))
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
                                "exportScrollMax": player.stem_export_open.then(|| player.stem_export_dialog.read(app).state(window, app)["scrollMax"].clone()),
                                "lyricsScrollMax": player.lyrics_editor_open.then(|| player.lyrics_editor.read(app).state(window, app)["scrollMax"].clone()),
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
