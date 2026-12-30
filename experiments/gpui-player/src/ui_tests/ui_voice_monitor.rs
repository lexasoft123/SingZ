//! Live monitoring through the Voice track and buffer sizes through Settings.
//!
//! One hidden process over a fake-host audio helper that the harness wraps in a logging proxy
//! (`SINGZ_GPUI_AUDIO_HELPER`), so the helper's stdin is a witness: the driver reads the proxy's
//! log and the harness asserts on it. Real pointer clicks drive the Speaker, the level slider
//! and the buffer select. Stages:
//!   run      - a song plays; the Speaker turns monitoring on without any `park`; the playhead
//!              keeps advancing and the playback epoch and graph generation do not change; a
//!              level change is a `monitor-gain` on the same monitor generation; turning it off
//!              sends `monitor-end`. A size change picks 256 frames and is saved; a size change
//!              during a take reports `take-recording`, the file keeps the choice, and the size
//!              applies once the take is cancelled.
//!   strip    - the player journey: Speaker and level in the voice strip, away to Settings and back,
//!              another song, then stop from the title-bar chip; one monitor generation throughout.
//!   platform - the control is disabled with the typed text and nothing is sent (the Linux and
//!              Windows run; on the Mac it forces the same branch with a test-only override).
//! The inventory is the fixture's synthetic one (16 to 4096 frames) so the choices do not depend on the fake host's own range; nothing is audible.
use super::ui_training_run::{click, settle_whats_new};
use super::*;
use serde_json::{json, Value};
use std::{path::{Path, PathBuf}, time::Duration};

const DUPLEX: &str = "singz:fake-duplex";

fn draw_settings(w: &mut Window, cx: &mut App) {
    for _ in 0..3 { w.simulate_next_frame(cx); w.refresh(); let _ = w.draw(cx); }
}
fn state(view: &Entity<Player>, cx: &App) -> Value {
    view.read(cx).settings.read(cx).voice_snapshot()
}
/// The proxy's log: one JSON line per helper start and per command line sent to it.
fn commands(log: &Path) -> Vec<String> {
    std::fs::read_to_string(log).unwrap_or_default().lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|row| row["cmd"].as_str().map(str::to_owned)).collect()
}
fn field(view: &Entity<Player>, w: &mut Window, cx: &mut App, id: &'static str) -> anyhow::Result<Bounds<Pixels>> {
    draw_settings(w, cx);
    let b = view.read(cx).settings.read(cx).field_bounds(id).ok_or_else(|| anyhow::anyhow!("Missing {id}"))?;
    w.dispatch_event(PlatformInput::Scroll(ScrollEvent { position: point(px(800.), px(400.)), delta: ScrollDelta::Pixels(point(px(0.), px(300.) - b.center().y)), ..Default::default() }), cx);
    draw_settings(w, cx);
    let b = view.read(cx).settings.read(cx).field_bounds(id).ok_or_else(|| anyhow::anyhow!("Missing scrolled {id}"))?;
    anyhow::ensure!(b.center().y > px(70.) && b.center().y < w.viewport_size().height - px(65.), "{id} is outside the modal viewport: {b:?}");
    Ok(b)
}
async fn until(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp, seconds: u64, what: &str, test: impl Fn(&Value) -> bool) -> anyhow::Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(seconds);
    loop {
        cx.background_executor().timer(Duration::from_millis(20)).await;
        let now = handle.update(cx, |_, w, cx| { draw_settings(w, cx); state(view, cx) })?;
        if test(&now) { return Ok(now); }
        anyhow::ensure!(Instant::now() < deadline, "Timed out waiting for {what}: {now}");
    }
}
/// Waits for a condition on the strip's own state (`voice_take_status`).
async fn until_take(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp, what: &str, test: impl Fn(&Value) -> bool) -> anyhow::Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        cx.background_executor().timer(Duration::from_millis(20)).await;
        let now = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).voice_take_status() })?;
        if test(&now) { return Ok(now); }
        anyhow::ensure!(Instant::now() < deadline, "Timed out waiting for {what}: {now}");
    }
}
fn playback(view: &Entity<Player>, cx: &App) -> Value {
    let p = view.read(cx);
    json!({
        "playing": p.playing, "position": p.playhead.position(), "epoch": p.native_epoch,
        "graphGeneration": p.last_playback_status.as_ref().map(|s| s.graph_generation),
        "parked": p.last_playback_status.as_ref().map(|s| s.parked),
        "notice": p.notice.is_some(),
    })
}
fn voice_control(view: &Entity<Player>, w: &mut Window, cx: &mut App, id: &str) -> anyhow::Result<Bounds<Pixels>> {
    draw_settings(w, cx);
    let bounds = view.read(cx).track_bounds.borrow().get(id).copied()
        .ok_or_else(|| anyhow::anyhow!("Missing Voice track control {id}"))?;
    anyhow::ensure!(Bounds::new(point(px(0.), px(0.)), w.viewport_size()).contains(&bounds.center()),
        "Voice track control {id} is outside the viewport: {bounds:?}");
    Ok(bounds)
}

fn close_voice_dialog(w: &mut Window, cx: &mut App) {
    let stroke = Keystroke::parse("escape").unwrap();
    w.dispatch_keystroke(stroke.clone(), cx);
    w.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx);
    draw_settings(w, cx);
}

fn open_settings(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp) -> anyhow::Result<()> {
    handle.update(cx, |_, w, cx| {
        w.resize(size(px(1280.), px(800.)));
        view.update(cx, |p, cx| {
            p.screen = Screen::Settings;
            p.notice = None;
            p.settings.update(cx, |s, cx| {
                s.on_open(cx);
                s.set_inventory(Ok(fixture_inventory()), cx);
                cx.emit(settings::SettingsEvent::InputPrefs(microphone::Prefs { input: DUPLEX.into(), ..Default::default() }));
            });
        });
        draw_settings(w, cx);
    })?;
    Ok(())
}
async fn pick_size(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp, index: usize) -> anyhow::Result<()> {
    handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
        let b = field(view, w, cx, "settings-buffer-size")?;
        click(w, cx, b.center());
        draw_settings(w, cx);
        let option = view.read(cx).settings.read(cx).option_bounds("settings-buffer-size", index).ok_or_else(|| anyhow::anyhow!("Missing size option {index}"))?;
        anyhow::ensure!(option.center().y < w.viewport_size().height - px(35.), "Size option is outside the viewport");
        click(w, cx, option.center());
        draw_settings(w, cx);
        Ok(())
    })??;
    Ok(())
}
async fn request(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp, request: voice::Request) -> anyhow::Result<voice::Response> {
    let receiver = handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().ok_or_else(|| anyhow::anyhow!("No backend"))?.voice(request))??;
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match receiver.try_recv() {
            Ok(Ok(response)) => return Ok(response),
            Ok(Err(error)) => anyhow::bail!("Voice request failed: {error}"),
            Err(std::sync::mpsc::TryRecvError::Disconnected) => anyhow::bail!("Voice reply dropped"),
            Err(std::sync::mpsc::TryRecvError::Empty) => {}
        }
        anyhow::ensure!(Instant::now() < deadline, "Voice request timed out");
        cx.background_executor().timer(Duration::from_millis(10)).await;
    }
}

/// Waits until the project named `name` is loaded and the app is idle.
async fn load_wait(handle: AnyWindowHandle, view: &Entity<Player>, cx: &mut AsyncApp, name: &str) -> anyhow::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        cx.background_executor().timer(Duration::from_millis(20)).await;
        if handle.update(cx, |_, _, cx| { let p = view.read(cx); !p.loading && p.mic_prefs_valid && p.project.as_ref().is_some_and(|project| project.name == name) })? { return Ok(()); }
        anyhow::ensure!(Instant::now() < deadline, "Project {name} did not load");
    }
}
pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move |cx| {
        let result: anyhow::Result<()> = async {
            std::fs::create_dir_all(&out)?;
            anyhow::ensure!(std::env::var("SINGZ_MUTE").as_deref() == Ok("1") && std::env::var_os("SINGZ_GPUI_CONFIG_DIR").is_some(), "Voice monitor test requires muted audio and an isolated config directory");
            let stage = std::env::var("SINGZ_GPUI_VOICE_STAGE").unwrap_or_else(|_| "run".into());
            let log = PathBuf::from(std::env::var_os("SINGZ_GPUI_VOICE_LOG").unwrap_or_default());
            let config = PathBuf::from(std::env::var_os("SINGZ_GPUI_CONFIG_DIR").unwrap());
            let total = Instant::now() + Duration::from_secs(120);
            let mut result = json!({"stage": stage, "hidden": true, "muted": true});
            if stage == "platform" {
                open_settings(handle, &view, cx)?;
                cx.background_executor().timer(Duration::from_millis(300)).await;
                let snapshot = handle.update(cx, |_, w, cx| { draw_settings(w, cx); state(&view, cx) })?;
                let size_enabled = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).settings.read(cx).field_bounds("settings-buffer-size").is_some() })?;
                result["snapshot"] = snapshot;
                result["bufferControlDrawn"] = size_enabled.into();
                result["commandsSent"] = if log.as_os_str().is_empty() { Value::Null } else { commands(&log).len().into() };
                let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("platform.png"))));
                std::fs::write(out.join("result.json"), serde_json::to_vec_pretty(&result)?)?;
                return Ok(());
            }
            if stage == "relaunch" {
                // A new process over the saved config: the helper gets the saved map by itself,
                // before Settings is ever opened, and Settings shows the saved size.
                let before = std::fs::read(config.join("audio.json"))?;
                let deadline = Instant::now() + Duration::from_secs(20);
                while !commands(&log).iter().any(|line| line.starts_with("buffers-apply")) {
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                    anyhow::ensure!(Instant::now() < deadline, "The saved sizes never reached the helper");
                }
                open_settings(handle, &view, cx)?;
                let shown = until(handle, &view, cx, 15, "saved size shown", |s| s["buffer"]["status"]["ok"] == true && s["buffer"]["busy"] == false && s["buffer"]["view"]["selected"] == 2).await?;
                let saved: Value = serde_json::from_slice(&before)?;
                let expected = saved["voiceMonitorGainDb"].as_f64();
                let loaded = shown["monitor"]["gainDb"].as_f64();
                anyhow::ensure!(expected.is_some() && loaded == expected,
                    "The saved Voice track gain did not load: saved {expected:?}, loaded {loaded:?}");
                cx.background_executor().timer(Duration::from_millis(300)).await;
                result["shown"] = shown["buffer"].clone();
                result["audioUnchanged"] = (std::fs::read(config.join("audio.json"))? == before).into();
                let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("relaunch.png"))));
                std::fs::write(out.join("result.json"), serde_json::to_vec_pretty(&result)?)?;
                return Ok(());
            }
            if stage == "strip" {
                // The singer's journey: Speaker in the player strip, level, away to Settings and back,
                // another song, then stop from the title-bar chip. One monitor generation throughout.
                let path = PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").ok_or_else(|| anyhow::anyhow!("Missing project"))?);
                let second = PathBuf::from(std::env::var_os("SINGZ_GPUI_VOICE_SECOND").ok_or_else(|| anyhow::anyhow!("Missing second project"))?);
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(path.clone(), cx)))?;
                load_wait(handle, &view, cx, "Voice monitor fixture").await?;
                settle_whats_new(handle, &view, cx).await?;
                handle.update(cx, |_, w, cx| {
                    w.resize(size(px(1280.), px(800.)));
                    view.update(cx, |p, cx| {
                        p.settings.update(cx, |s, cx| {
                            s.set_inventory(Ok(fixture_inventory()), cx);
                            cx.emit(settings::SettingsEvent::InputPrefs(microphone::Prefs { input: DUPLEX.into(), ..Default::default() }));
                        });
                    });
                    draw_settings(w, cx);
                })?;
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.native_transport(transport::TransportEvent::Play, cx)))?;
                let deadline = Instant::now() + Duration::from_secs(10);
                while !handle.update(cx, |_, _, cx| view.read(cx).playing && view.read(cx).playhead.position() > 0.3)? {
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                    anyhow::ensure!(Instant::now() < deadline, "Playback did not advance");
                }
                until(handle, &view, cx, 15, "the Speaker to be usable", |s| s["view"]["enabled"] == true).await?;
                let observe = |handle: AnyWindowHandle, cx: &mut AsyncApp, view: &Entity<Player>| -> anyhow::Result<Value> {
                    Ok(handle.update(cx, |_, w, cx| {
                        // Probed bounds outlive their control: forget them, so only what this frame drew is reported.
                        view.read(cx).track_bounds.borrow_mut().retain(|id, _| !id.starts_with("take-monitor") && id != "take-level");
                        draw_settings(w, cx);
                        let p = view.read(cx);
                        let bounds = p.track_bounds.borrow();
                        json!({
                            "voice": p.settings.read(cx).voice_snapshot(),
                            "chip": p.header.read(cx).voice_monitor_chip(),
                            "strip": {"speaker": bounds.contains_key("take-monitor"), "fader": bounds.contains_key("take-monitor-gain"), "badge": bounds.contains_key("take-monitor-badge"),
                                "input": bounds.contains_key("take-input"), "meter": bounds.contains_key("take-meter"), "clip": bounds.contains_key("take-clip-led"),
                                "level": bounds.contains_key("take-level"), "gear": bounds.contains_key("take-settings")},
                            "screen": if p.screen == Screen::Player { "player" } else if p.screen == Screen::Settings { "settings" } else { "other" },
                            "song": p.project.as_ref().map(|project| project.name.clone()),
                            "playback": playback(view, cx),
                        })
                    })?)
                };
                result["start"] = observe(handle, cx, &view)?;
                // The rest of the strip, as in Electron: the input picker, the take level, the clip light and
                // the Voice track settings. The monitor is off, so the fader is the take's level.
                let take_status = |handle: AnyWindowHandle, cx: &mut AsyncApp, view: &Entity<Player>| -> anyhow::Result<Value> {
                    Ok(handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).voice_take_status() })?)
                };
                until_take(handle, &view, cx, "the input list", |t| t["strip"]["inputs"].as_u64().unwrap_or(0) > 1).await?;
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "take-input"))??;
                until_take(handle, &view, cx, "the picker to open", |t| t["strip"]["picker"] == true).await?;
                let options = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).track_bounds.borrow().keys().filter(|id| id.starts_with("take-input-pick-")).count() })?;
                let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("strip-picker.png"))));
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "take-input-pick-1"))??;
                until_take(handle, &view, cx, "the picker to close", |t| t["strip"]["picker"] == false).await?;
                let channel = handle.update(cx, |_, _, cx| view.read(cx).settings.read(cx).input_preferences_snapshot().0.channel)?;
                result["picker"] = json!({"options": options, "channel": channel});
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let b = *view.read(cx).track_bounds.borrow().get("take-level").ok_or_else(|| anyhow::anyhow!("No take level fader"))?;
                    click(w, cx, point(b.left() + b.size.width * 0.5, b.center().y));
                    Ok(())
                })??;
                let level = until_take(handle, &view, cx, "the take level", |t| t["level"].as_u64().is_some_and(|level| level < 90)).await?;
                result["takeLevel"] = level["level"].clone();
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "take-settings"))??;
                until_take(handle, &view, cx, "the settings dialog", |t| t["strip"]["settings"] == true).await?;
                // The dialog keeps focus once it is open (the player root used to take it back): Escape then
                // closes it and nothing behind it, and the gear gets focus again.
                let focus_deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    let (dialog, _) = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).voice_focus(w, cx) })?;
                    if dialog { break; }
                    anyhow::ensure!(Instant::now() < focus_deadline, "The settings dialog never took focus");
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                }
                let _ = handle.update(cx, |_, w, cx| { draw_settings(w, cx); w.render_to_image().map(|i| i.save(out.join("strip-settings.png"))) });
                let behind = |handle: AnyWindowHandle, cx: &mut AsyncApp| handle.update(cx, |_, _, cx| {
                    let p = view.read(cx);
                    json!({"karaoke": p.karaoke, "selection": format!("{:?}", p.region_target().selection), "screen": p.screen == Screen::Player})
                });
                let before_escape = behind(handle, cx)?;
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let order = view.read(cx).voice_dialog_focus_order();
                    anyhow::ensure!(order.len() == 7, "Empty take dialog must offer both gains, three effects, Done and Speaker");
                    anyhow::ensure!(w.focused(cx).as_ref() == order.first(), "The monitor fader must receive initial focus");
                    let mut tab = |backwards| -> anyhow::Result<FocusHandle> {
                        let stroke = Keystroke::parse(if backwards { "shift-tab" } else { "tab" }).unwrap();
                        w.dispatch_keystroke(stroke.clone(), cx);
                        w.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx);
                        anyhow::ensure!(view.read(cx).voice_focus(w, cx).0, "Tab left the voice settings dialog (backwards={backwards})");
                        w.focused(cx).ok_or_else(|| anyhow::anyhow!("Tab cleared focus in the voice settings dialog"))
                    };
                    for expected in order.iter().skip(1).chain(order.first()) {
                        anyhow::ensure!(&tab(false)? == expected, "Tab did not follow the voice settings control order");
                    }
                    for expected in order.iter().rev() {
                        anyhow::ensure!(&tab(true)? == expected, "Shift+Tab did not reverse the voice settings control order");
                    }
                    w.dispatch_action(Box::new(desktop_lifecycle::DesktopSettings), cx);
                    Ok(())
                })??;
                let after_menu = behind(handle, cx)?;
                anyhow::ensure!(before_escape == after_menu, "The Settings menu changed the screen behind the dialog: {before_escape} -> {after_menu}");
                anyhow::ensure!(take_status(handle, cx, &view)?["strip"]["settings"] == true, "The Settings menu closed the voice settings dialog");
                result["dialogTabAndSettingsMenu"] = json!(true);
                handle.update(cx, |_, w, cx| { let stroke = Keystroke::parse("escape").unwrap(); w.dispatch_keystroke(stroke.clone(), cx); w.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: stroke }), cx); })?;
                until_take(handle, &view, cx, "Escape to close the settings dialog", |t| t["strip"]["settings"] == false).await?;
                let gear_deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    let (_, gear) = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).voice_focus(w, cx) })?;
                    if gear { break; }
                    anyhow::ensure!(Instant::now() < gear_deadline, "The gear did not get focus back after Escape");
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                }
                let after_escape = behind(handle, cx)?;
                anyhow::ensure!(before_escape == after_escape, "Escape changed what is behind the dialog: {before_escape} -> {after_escape}");
                result["escape"] = json!({"before": before_escape, "after": after_escape});
                // The same dialog, closed with Done: focus goes to the gear as well.
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "take-settings"))??;
                until_take(handle, &view, cx, "the settings dialog again", |t| t["strip"]["settings"] == true).await?;
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "voice-settings-done"))??;
                until_take(handle, &view, cx, "the settings dialog to close", |t| t["strip"]["settings"] == false).await?;
                let done_deadline = Instant::now() + Duration::from_secs(15);
                loop {
                    let (_, gear) = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).voice_focus(w, cx) })?;
                    if gear { break; }
                    anyhow::ensure!(Instant::now() < done_deadline, "The gear did not get focus back after Done");
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                }
                result["parity"] = take_status(handle, cx, &view)?;
                // Speaker, in the strip.
                handle.update(cx, |_, w, cx| super::ui_custom_tracks::press(&view, w, cx, "take-monitor"))??;
                until(handle, &view, cx, 15, "monitor on from the strip", |s| s["monitor"]["on"] == true).await?;
                cx.background_executor().timer(Duration::from_millis(700)).await;
                result["on"] = observe(handle, cx, &view)?;
                let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("strip-on.png"))));
                // Level, from the strip's fader.
                let before = result["on"]["voice"]["monitor"]["gainDb"].as_f64().unwrap_or(0.);
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let b = *view.read(cx).track_bounds.borrow().get("take-monitor-gain").ok_or_else(|| anyhow::anyhow!("No strip fader"))?;
                    click(w, cx, point(b.left() + b.size.width * 0.2, b.center().y));
                    Ok(())
                })??;
                until(handle, &view, cx, 15, "level from the strip", |s| s["monitor"]["on"] == true && (s["monitor"]["gainDb"].as_f64().unwrap_or(0.) - before).abs() > 3.).await?;
                cx.background_executor().timer(Duration::from_millis(300)).await;
                result["level"] = observe(handle, cx, &view)?;
                // Away to Settings and back: the monitor does not notice.
                handle.update(cx, |_, w, cx| w.dispatch_action(Box::new(desktop_lifecycle::DesktopSettings), cx))?;
                cx.background_executor().timer(Duration::from_millis(1200)).await;
                result["settings"] = observe(handle, cx, &view)?;
                handle.update(cx, |_, w, cx| { view.update(cx, |p, cx| { p.screen = Screen::Player; cx.notify(); }); draw_settings(w, cx); })?;
                cx.background_executor().timer(Duration::from_millis(700)).await;
                result["back"] = observe(handle, cx, &view)?;
                // Another song.
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(second.clone(), cx)))?;
                load_wait(handle, &view, cx, "Voice monitor second").await?;
                cx.background_executor().timer(Duration::from_millis(1200)).await;
                result["switched"] = observe(handle, cx, &view)?;
                let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("strip-switched.png"))));
                // Both pages outside the player retain the running monitor and
                // surface its stop action in the title bar.
                handle.update(cx, |_, w, cx| super::ui_training_run::header_control(&view, w, cx, "training"))??;
                let training = observe(handle, cx, &view)?;
                anyhow::ensure!(training["chip"]["visible"] == true && training["voice"]["monitor"]["on"] == true,
                    "The training page lost the running monitor: {training}");
                handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.enter_desktop_catalog(cx)))?;
                result["catalog"] = observe(handle, cx, &view)?;
                handle.update(cx, |_, w, cx| super::ui_training_run::header_control(&view, w, cx, "voice-monitor"))??;
                until(handle, &view, cx, 15, "monitor off from the chip", |s| s["monitor"]["on"] == false && s["monitor"]["stopping"] == false).await?;
                cx.background_executor().timer(Duration::from_millis(300)).await;
                result["stopped"] = observe(handle, cx, &view)?;
                anyhow::ensure!(Instant::now() < total, "Total deadline exceeded");
                result["done"] = true.into();
                std::fs::write(out.join("result.json"), serde_json::to_vec_pretty(&result)?)?;
                return Ok(());
            }
            let path = PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").ok_or_else(|| anyhow::anyhow!("Missing project"))?);
            handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(path.clone(), cx)))?;
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                cx.background_executor().timer(Duration::from_millis(20)).await;
                if handle.update(cx, |_, _, cx| view.read(cx).project.is_some() && view.read(cx).mic_prefs_valid)? { break; }
                anyhow::ensure!(Instant::now() < deadline, "Project did not load");
            }
            settle_whats_new(handle, &view, cx).await?;
            handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.native_transport(transport::TransportEvent::Play, cx)))?;
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                cx.background_executor().timer(Duration::from_millis(20)).await;
                if handle.update(cx, |_, _, cx| view.read(cx).playing && view.read(cx).playhead.position() > 0.3)? { break; }
                anyhow::ensure!(Instant::now() < deadline, "Playback did not advance");
            }
            let before = handle.update(cx, |_, _, cx| playback(&view, cx))?;
            open_settings(handle, &view, cx)?;
            // Opening Settings asks the helper whether the route can be monitored.
            let ready = until(handle, &view, cx, 15, "monitor availability", |s| s["monitor"]["availability"] == "available" && s["view"]["enabled"] == true).await?;
            result["availability"] = ready["monitor"]["availability"].clone();
            let generation_before = ready["monitor"]["generation"].clone();

            handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                view.update(cx, |p, cx| { p.screen = Screen::Player; cx.notify(); });
                let gear = voice_control(&view, w, cx, "take-settings")?;
                click(w, cx, gear.center());
                draw_settings(w, cx);
                anyhow::ensure!(view.read(cx).voice_settings_open(), "The Voice track gear did not open its settings");
                Ok(())
            })??;

            // Speaker on, while the song plays.
            handle.update(cx, |_, w, cx| -> anyhow::Result<()> { let b = voice_control(&view, w, cx, "voice-settings-speaker")?; click(w, cx, b.center()); Ok(()) })??;
            let on = until(handle, &view, cx, 15, "monitor on", |s| s["monitor"]["on"] == true).await?;
            let monitor_generation = on["monitor"]["generation"].clone();
            anyhow::ensure!(monitor_generation != generation_before || generation_before == 0, "Monitor generation was not assigned");
            cx.background_executor().timer(Duration::from_millis(700)).await;
            let during = handle.update(cx, |_, w, cx| { draw_settings(w, cx); let _ = w.render_to_image().map(|i| i.save(out.join("monitor-on.png"))); playback(&view, cx) })?;
            result["before"] = before.clone();
            result["during"] = during.clone();
            result["monitorOn"] = on.clone();
            result["viewOn"] = on["view"].clone();

            // Level: a real click on the slider; the same monitor generation answers.
            let gain_before = on["monitor"]["gainDb"].as_f64().unwrap_or(0.);
            handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let b = voice_control(&view, w, cx, "voice-settings-monitor")?;
                click(w, cx, point(b.left() + b.size.width * 0.2, b.center().y));
                Ok(())
            })??;
            let moved = until(handle, &view, cx, 15, "monitor gain", |s| s["monitor"]["on"] == true && (s["monitor"]["gainDb"].as_f64().unwrap_or(0.) - gain_before).abs() > 3.).await?;
            cx.background_executor().timer(Duration::from_millis(300)).await;
            result["gain"] = json!({"before": gain_before, "after": moved["monitor"]["gainDb"], "generationBefore": monitor_generation, "generationAfter": moved["monitor"]["generation"]});

            // The common monitor replaces the old Settings slider. Retain the
            // keyboard checks for the same control behavior on its new range.
            handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                let key = |w: &mut Window, cx: &mut App, name: &'static str| {
                    let keystroke = Keystroke::parse(name).unwrap();
                    w.dispatch_keystroke(keystroke.clone(), cx);
                    w.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), cx);
                };
                let settings = view.read(cx).settings.clone();
                let monitor = view.read(cx).voice_dialog_focus_order()[0].clone();
                for _ in 0..32 {
                    if monitor.is_focused(w) { break; }
                    key(w, cx, "tab");
                    draw_settings(w, cx);
                }
                anyhow::ensure!(monitor.is_focused(w), "Tab could not reach the live voice level");
                let gain = |cx: &App| settings.read(cx).voice_snapshot()["monitor"]["gainDb"].as_f64();
                key(w, cx, "end");
                anyhow::ensure!(gain(cx) == Some(36.), "End did not select the maximum voice level");
                for expected in [35.5, 35., 34., 33.5] {
                    key(w, cx, "left");
                    anyhow::ensure!(gain(cx) == Some(expected), "Repeated Left lost a voice level step");
                }
                key(w, cx, "home");
                anyhow::ensure!(gain(cx) == Some(-60.), "Home did not select the minimum voice level");
                Ok(())
            })??;
            let keyboard = until(handle, &view, cx, 15, "keyboard voice gain", |s| s["monitor"]["on"] == true
                && s["monitor"]["gainDb"].as_f64() == Some(-60.)).await?;
            anyhow::ensure!(keyboard["monitor"]["generation"] == monitor_generation, "Keyboard gain restarted monitoring");
            result["keyboardGain"] = true.into();

            // Speaker off.
            handle.update(cx, |_, w, cx| -> anyhow::Result<()> { let b = voice_control(&view, w, cx, "voice-settings-speaker")?; click(w, cx, b.center()); Ok(()) })??;
            let off = until(handle, &view, cx, 15, "monitor off", |s| s["monitor"]["on"] == false && s["monitor"]["stopping"] == false).await?;
            result["viewOff"] = off["view"].clone();
            result["afterOff"] = handle.update(cx, |_, _, cx| playback(&view, cx))?;
            std::fs::write(out.join("monitor.json"), serde_json::to_vec_pretty(&result)?)?;

            handle.update(cx, |_, w, cx| close_voice_dialog(w, cx))?;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let persisted = std::fs::read(config.join("audio.json")).ok()
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                    .and_then(|prefs| prefs["voiceMonitorGainDb"].as_f64());
                if persisted == Some(-60.) { break; }
                anyhow::ensure!(Instant::now() < deadline, "Voice gain was not saved: {persisted:?}");
                cx.background_executor().timer(Duration::from_millis(25)).await;
            }
            open_settings(handle, &view, cx)?;
            // Buffer size: pick 256 frames (index 4 of 16..4096).
            anyhow::ensure!(cfg!(target_os = "macos"), "The run stage needs CoreAudio semantics");
            let initial = until(handle, &view, cx, 15, "buffer status", |s| s["buffer"]["status"]["ok"] == true && s["buffer"]["busy"] == false).await?;
            pick_size(handle, &view, cx, 4).await?;
            let applied = until(handle, &view, cx, 15, "256-frame size applied", |s| s["buffer"]["saved"][DUPLEX] == 256 && s["buffer"]["busy"] == false && s["buffer"]["status"]["outputRequested"] == 256).await?;
            let audio: Value = serde_json::from_slice(&std::fs::read(config.join("audio.json"))?)?;
            result["buffer"] = json!({"initial": initial["buffer"], "applied": applied["buffer"], "audioJson": audio["bufferFrames"]});

            // A take: the size is saved at once and applies after it.
            let armed = request(handle, &view, cx, voice::Request::Arm { uid: DUPLEX.into(), channel: 0 }).await?;
            anyhow::ensure!(matches!(armed, voice::Response::Armed(_)), "The input was not armed");
            request(handle, &view, cx, voice::Request::Start(voice::Start { song_title: "Voice monitor fixture".into(), song_artist: String::new(), device_name: "Fixture".into(), channel: 0 })).await?;
            let deadline = Instant::now() + Duration::from_secs(20);
            while !commands(&log).iter().any(|line| line.starts_with("take-start")) {
                cx.background_executor().timer(Duration::from_millis(20)).await;
                anyhow::ensure!(Instant::now() < deadline, "The helper never began the take");
            }
            // 64 frames, a non-default size: the relaunch leg then proves a saved size, not the default.
            pick_size(handle, &view, cx, 2).await?;
            let pending = until(handle, &view, cx, 15, "take-recording report", |s| s["buffer"]["status"]["pending"] == true && s["buffer"]["busy"] == false).await?;
            let note = handle.update(cx, |_, w, cx| { draw_settings(w, cx); view.read(cx).settings.read(cx).field_bounds("settings-buffer-pending").is_some() })?;
            let audio_during: Value = serde_json::from_slice(&std::fs::read(config.join("audio.json"))?)?;
            let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("buffer-pending.png"))));
            result["pendingDuringTake"] = json!({"state": pending["buffer"], "noteDrawn": note, "audioJson": audio_during["bufferFrames"]});
            request(handle, &view, cx, voice::Request::Cancel).await?;
            let _ = request(handle, &view, cx, voice::Request::Disarm).await;
            let after = until(handle, &view, cx, 15, "size applied after the take", |s| s["buffer"]["status"]["pending"] == false && s["buffer"]["status"]["outputRequested"] == 64).await?;
            result["appliedAfterTake"] = after["buffer"].clone();
            let _ = handle.update(cx, |_, w, _| w.render_to_image().map(|i| i.save(out.join("buffer-applied.png"))));
            anyhow::ensure!(Instant::now() < total, "Total deadline exceeded");
            result["done"] = true.into();
            std::fs::write(out.join("result.json"), serde_json::to_vec_pretty(&result)?)?;
            Ok(())
        }
        .await;
        if let Err(error) = result {
            eprintln!("NATIVE_VOICE_MONITOR failed: {error:#}");
            let _ = std::fs::write(out.join("failure.txt"), format!("{error:#}"));
        }
        let _ = cx.update(|cx| cx.quit());
    })
    .detach();
}

pub(super) fn fixture_inventory() -> audio_devices::Inventory {
    audio_devices::Inventory {
        devices: vec![audio_devices::Device {
            uid: "singz:fake-duplex".into(),
            label: "Native muted duplex fixture".into(),
            inputs: 8,
            outputs: 8,
            input_labels: vec![],
            input_probe_busy: false,
            output_probe_busy: false,
            sample_rate: 48000.,
            buffer: crate::audio_buffer::Range { minimum: 16, maximum: 4096, fundamental: 0 },
        }],
        default_input: "singz:fake-duplex".into(),
        default_output: "singz:fake-duplex".into(),
    }
}
