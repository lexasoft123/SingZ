//! Hidden GPUI take journey driven through mounted controls.
use super::*;
use anyhow::{Context as _, Result, ensure};
use serde_json::{Value, json};
use std::{path::PathBuf, time::Duration};

async fn wait(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    state: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let current = handle.update(cx, |_, _, app| view.read(app).voice_take_status())?;
        if predicate(&current) {
            return Ok(current);
        }
        ensure!(Instant::now() < deadline, "Waiting for {state}: {current}");
        cx.background_executor()
            .timer(Duration::from_millis(25))
            .await;
    }
}

fn press(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    id: &str,
) -> Result<()> {
    handle.update(cx, |_, window, app| {
        ui_custom_tracks::press(view, window, app, id)
    })?
}

fn key(handle: AnyWindowHandle, cx: &mut AsyncApp, key: &'static str) -> Result<()> {
    handle.update(cx, |_, window, app| {
        window.dispatch_keystroke(Keystroke::parse(key).unwrap(), app);
    })
}

fn receipt(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    out: &std::path::Path,
    name: &str,
) -> Result<Value> {
    handle.update(cx, |_, window, app| {
        ensure!(
            !window.is_visible() && !window.is_window_active(),
            "Take driver raised its window"
        );
        {
            let mut bounds = view.read(app).track_bounds.borrow_mut();
            bounds.remove("take-pitch");
            bounds.remove("take-shifted");
        }
        ui_training_run::draw(window, app);
        let player = view.read(app);
        let state = player.voice_take_status();
        let bounds = player.track_bounds.borrow();
        ensure!(
            bounds
                .get("take-pitch")
                .is_some_and(|chip| chip.size.width > px(40.)),
            "The rendered Pitch follow chip is missing"
        );
        ensure!(
            bounds.contains_key("take-shifted") == (state["shifted"] == true),
            "The rendered shifted tag disagrees with Pitch follow"
        );
        drop(bounds);
        window
            .render_to_image()?
            .save(out.join(format!("{name}.png")))?;
        Ok(state)
    })?
}

async fn exercise(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    out: &std::path::Path,
    cx: &mut AsyncApp,
) -> Result<Value> {
    let stage = std::env::var("SINGZ_GPUI_VOICE_TAKES_STAGE")?;
    let project =
        PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").context("Missing fixture")?);
    handle.update(cx, |_, _, app| {
        view.update(app, |p, cx| p.open_source(project.clone(), cx))
    })?;
    ui_training_run::settle_whats_new(handle, view, cx).await?;
    wait(handle, view, cx, "loaded song", |s| {
        s["song"].is_string() && s["fake"] == true
    })
    .await?;
    if stage == "graph" {
        return wait(handle, view, cx, "graph omission", |s| {
            s["omission"] == "graph-incompatible"
        })
        .await;
    }
    if stage == "restart" {
        return wait(handle, view, cx, "persisted bypass", |s| {
            s["pitch"] == "Pitch follow off" && s["ready"] == true
        })
        .await;
    }
    if stage == "locales" {
        wait(handle, view, cx, "localized take", |s| {
            s["count"] == 1 && s["ready"] == true
        })
        .await?;
        let mut rows = Vec::new();
        for (width, height) in [(1060., 640.), (1280., 800.)] {
            handle.update(cx, |_, window, _| {
                window.resize(size(px(width), px(height)))
            })?;
            for locale in i18n::Locale::ALL {
                let row = handle.update(cx, |_, window, app| -> Result<Value> {
                    ensure!(
                        !window.is_visible() && !window.is_window_active(),
                        "Locale fit activated the window"
                    );
                    i18n::set_current(locale);
                    let state = view.read(app).voice_take_status();
                    ui_training_run::draw(window, app);
                    let player = view.read(app);
                    let controls = player.track_bounds.borrow();
                    let mut widths = Vec::new();
                    for id in [
                        "take-arm",
                        "take-record",
                        "take-mute",
                        "take-solo",
                        "take-pitch",
                    ] {
                        let bounds = controls
                            .get(id)
                            .context("Localized take control is absent")?;
                        ensure!(
                            bounds.size.width > px(12.)
                                && bounds.left() >= px(0.)
                                && bounds.right() <= window.viewport_size().width,
                            "{locale:?} {id} clips: {bounds:?}"
                        );
                        widths.push(f32::from(bounds.size.width));
                    }
                    Ok(
                        json!({"locale": locale.as_str(), "viewport": [width, height],
                              "controlWidths": widths, "pitch": state["pitch"]}),
                    )
                })??;
                rows.push(row);
            }
        }
        i18n::set_current(i18n::Locale::En);
        return Ok(json!({"localizedFits": rows}));
    }
    if stage == "cancel" {
        let marker = PathBuf::from(
            std::env::var_os("SINGZ_WP6_CONFORM_MARKER").context("Missing conform marker path")?,
        );
        let deadline = Instant::now() + Duration::from_secs(12);
        let staged = loop {
            if let Ok(path) = std::fs::read_to_string(&marker) {
                let path = PathBuf::from(path);
                if path.join("output.wav").exists() {
                    break path;
                }
            }
            ensure!(Instant::now() < deadline, "Conform was never staged");
            cx.background_executor()
                .timer(Duration::from_millis(25))
                .await;
        };
        let next =
            PathBuf::from(std::env::var_os("SINGZ_WP6_NEXT_PROJECT").context("Missing next song")?);
        let before = handle.update(cx, |_, _, app| {
            view.read(app).voice_take_status()["song"].clone()
        })?;
        handle.update(cx, |_, _, app| {
            view.update(app, |p, cx| p.open_source(next, cx))
        })?;
        wait(handle, view, cx, "song switch cancelled conform", |s| {
            s["song"].is_string() && s["song"] != before
        })
        .await?;
        let deadline = Instant::now() + Duration::from_secs(5);
        while staged.exists() {
            ensure!(
                Instant::now() < deadline,
                "Cancelled conform left scratch output"
            );
            cx.background_executor()
                .timer(Duration::from_millis(25))
                .await;
        }
        return Ok(json!({"cancelled": true, "tempRemoved": true}));
    }
    if stage == "recover" {
        wait(handle, view, cx, "interrupted take", |s| {
            s["interrupted"] == 1
        })
        .await?;
        press(handle, view, cx, "take-recover")?;
        return wait(handle, view, cx, "recovered take", |s| {
            s["interrupted"] == 0 && s["count"] == 1 && s["ready"] == true
        })
        .await;
    }
    ensure!(stage == "exercise", "Unknown take test stage");
    wait(handle, view, cx, "empty take list", |s| s["busy"] == false).await?;
    press(handle, view, cx, "take-arm")?;
    wait(handle, view, cx, "armed input", |s| s["armed"] == true).await?;
    press(handle, view, cx, "take-record")?;
    wait(handle, view, cx, "recording fixture", |s| {
        s["recording"] == true
    })
    .await?;
    let click = handle.update(cx, |_, _, app| {
        view.read(app)
            .backend
            .as_ref()
            .unwrap()
            .voice(voice::Request::Native(voice::protocol::Command::TestClick(
                2500,
            )))
    })??;
    let reply = cx
        .background_executor()
        .spawn(async move { click.recv_timeout(Duration::from_secs(4)) })
        .await?;
    ensure!(
        matches!(reply, Ok(voice::Response::Native(value)) if value["ok"] == true),
        "Fake click was not scheduled"
    );
    wait(handle, view, cx, "song passed the fixture click", |s| {
        s["position"].as_f64().is_some_and(|p| p > 2.8)
    })
    .await?;
    press(handle, view, cx, "take-record")?;
    let first = wait(handle, view, cx, "first take", |s| {
        s["ready"] == true && s["count"] == 1
    })
    .await?;
    let stopped = i18n::t("a11y.announce.recordingStopped");
    ensure!(
        first["announced"].as_str().is_some_and(|text| text.trim_end_matches('\u{200b}') == stopped),
        "The end of the recording was not announced: {first}"
    );
    let path = PathBuf::from(
        first["conformed"]
            .as_str()
            .context("No first conform path")?,
    );
    let evidence = out.join("recorded-click.wav");
    cx.background_executor()
        .spawn(async move { std::fs::copy(path, evidence) })
        .await?;
    handle.update(cx, |_, _, app| {
        view.update(app, |p, cx| {
            p.native_transport(transport::TransportEvent::Play, cx)
        })
    })?;
    wait(handle, view, cx, "paused", |s| s["playing"] == false).await?;
    handle.update(cx, |_, _, app| {
        view.update(app, |p, cx| {
            p.native_transport(transport::TransportEvent::Transpose(2), cx)
        })
    })?;
    wait(handle, view, cx, "recording key of second take", |s| {
        s["transpose"] == 2
    })
    .await?;

    // The second take uses the fake input's ordinary tone, which makes the
    // enabled and bypassed offline outputs directly comparable.
    let click = handle.update(cx, |_, _, app| {
        view.read(app)
            .backend
            .as_ref()
            .unwrap()
            .voice(voice::Request::Native(voice::protocol::Command::TestClick(
                0,
            )))
    })??;
    let reply = cx
        .background_executor()
        .spawn(async move { click.recv_timeout(Duration::from_secs(4)) })
        .await?;
    ensure!(
        matches!(reply, Ok(voice::Response::Native(value)) if value["ok"] == true),
        "Fake input did not restore its tone"
    );
    press(handle, view, cx, "take-record")?;
    wait(handle, view, cx, "second recording", |s| {
        s["recording"] == true && s["suppressed"] == true
    })
    .await?;
    press(handle, view, cx, "take-pitch")?;
    let locked = handle.update(cx, |_, _, app| view.read(app).voice_take_status())?;
    ensure!(
        locked["pitch"] == "Pitch follow +2 st",
        "Pitch follow changed during recording"
    );
    cx.background_executor()
        .timer(Duration::from_millis(450))
        .await;
    handle.update(cx, |_, window, app| -> Result<()> {
        ui_custom_tracks::press(view, window, app, "take-record")?;
        ui_custom_tracks::press(view, window, app, "take-pitch")?;
        ensure!(
            view.read(app).voice_take_status()["pitch"] == "Pitch follow +2 st",
            "Pitch follow changed during finalization"
        );
        Ok(())
    })??;
    let second = wait(handle, view, cx, "second take", |s| {
        s["ready"] == true && s["count"] == 2
    })
    .await?;
    ensure!(
        first["take"] != second["take"] && first["laneRevision"] != second["laneRevision"],
        "Take lane did not swap"
    );
    press(handle, view, cx, "take-clip-1")?;
    wait(handle, view, cx, "selected first take", |s| {
        s["take"] == first["take"] && s["ready"] == true
    })
    .await?;
    press(handle, view, cx, "take-mute")?;
    wait(handle, view, cx, "muted lane", |s| s["muted"] == true).await?;
    press(handle, view, cx, "take-mute")?;
    wait(handle, view, cx, "unmuted lane", |s| {
        s["muted"] == false && s["busy"] == false
    })
    .await?;
    press(handle, view, cx, "take-solo")?;
    wait(handle, view, cx, "soloed lane", |s| s["solo"] == true).await?;
    press(handle, view, cx, "take-solo")?;
    wait(handle, view, cx, "cleared solo", |s| {
        s["solo"] == false && s["busy"] == false
    })
    .await?;

    press(handle, view, cx, "take-clip-1")?;
    key(handle, cx, "shift-right")?;
    wait(handle, view, cx, "nudged take", |s| {
        s["offset"]
            .as_f64()
            .is_some_and(|offset| (offset - 0.1).abs() < 0.0001)
            && s["ready"] == true
            && s["busy"] == false
    })
    .await?;
    press(handle, view, cx, "take-reset")?;
    wait(handle, view, cx, "reset placement", |s| {
        s["offset"] == 0. && s["busy"] == false
    })
    .await?;
    handle.update(cx, |_, window, app| -> Result<()> {
        ui_training_run::draw(window, app);
        let bounds = view
            .read(app)
            .track_bounds
            .borrow()
            .get("take-clip-1")
            .copied()
            .context("Missing selected clip for drag")?;
        let start = bounds.center();
        let end = point(start.x + px(22.), start.y);
        window.dispatch_event(
            PlatformInput::MouseDown(MouseDownEvent {
                position: start,
                button: MouseButton::Left,
                click_count: 1,
                ..Default::default()
            }),
            app,
        );
        window.dispatch_event(
            PlatformInput::MouseMove(MouseMoveEvent {
                position: end,
                pressed_button: Some(MouseButton::Left),
                modifiers: Modifiers::default(),
            }),
            app,
        );
        window.dispatch_event(
            PlatformInput::MouseUp(MouseUpEvent {
                position: end,
                button: MouseButton::Left,
                click_count: 1,
                ..Default::default()
            }),
            app,
        );
        Ok(())
    })??;
    wait(handle, view, cx, "dragged take", |s| {
        s["offset"].as_f64().is_some_and(|offset| offset > 0.1)
            && s["ready"] == true
            && s["busy"] == false
    })
    .await?;
    press(handle, view, cx, "take-delete")?;
    wait(handle, view, cx, "deleted take", |s| {
        s["ready"] == true && s["count"] == 1
    })
    .await?;

    for (transpose, present) in [(5, false), (6, true)] {
        handle.update(cx, |_, _, app| {
            view.update(app, |p, cx| {
                p.native_transport(transport::TransportEvent::Transpose(transpose), cx)
            })
        })?;
        let expected = format!("Pitch follow +{} st", transpose - 2);
        wait(handle, view, cx, "pitch indicator", |s| {
            s["pitch"] == expected && s["shifted"] == present
        })
        .await?;
        receipt(handle, view, cx, out, &format!("pitch-{}", transpose - 2))?;
    }
    press(handle, view, cx, "take-pitch")?;
    let bypassed = wait(handle, view, cx, "bypassed conform", |s| {
        s["pitch"] == "Pitch follow off" && s["ready"] == true && s["busy"] == false
    })
    .await?;
    ensure!(
        bypassed["laneRevision"] != second["laneRevision"],
        "Bypass never reached the mixer"
    );
    receipt(handle, view, cx, out, "pitch-off")?;

    handle.update(cx, |_, _, app| view.update(app, |p, cx| p.save_project(cx)))?;
    wait(handle, view, cx, "durable song save", |s| {
        s["saved"] == true
    })
    .await?;
    let directory = project.parent().unwrap().to_path_buf();
    let name = project.file_name().unwrap().to_str().unwrap().to_string();
    let spool = out.join("spool");
    let snapshot = cx
        .background_executor()
        .spawn(async move {
            std::fs::create_dir_all(&spool)?;
            let capture = drive_snapshot::capture(&directory, &name, &spool, &|| false)?;
            let files = capture
                .snapshot
                .top
                .iter()
                .chain(&capture.snapshot.stems)
                .map(|file| file.name.clone())
                .collect::<Vec<_>>();
            let doc = capture
                .snapshot
                .top
                .iter()
                .find(|file| file.name == "project.json")
                .context("No snapshot project")?;
            Ok::<_, anyhow::Error>(
                json!({"files": files, "document": std::fs::read_to_string(&doc.path)?}),
            )
        })
        .await?;
    ensure!(
        !snapshot.to_string().contains(voice::TAKE_LANE),
        "Drive snapshot contains the transient lane"
    );
    Ok(json!({"first": first, "second": second, "bypassed": bypassed, "snapshot": snapshot}))
}

pub(super) fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move |cx| {
        let result = exercise(handle, &view, &out, cx).await;
        if let Err(error) = &result {
            eprintln!("Voice take UI: {error:#}");
        }
        let payload = result.map_err(|error| format!("{error:#}"));
        let _ = std::fs::write(
            out.join("result.json"),
            serde_json::to_vec_pretty(&payload).unwrap(),
        );
        let _ = cx.update(|app| app.quit());
    })
    .detach();
}
