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

fn control_bounds(player: &Player, app: &App, id: &str) -> Option<Bounds<Pixels>> {
    player.track_bounds.borrow().get(id).copied()
        .or_else(|| player.transport.read(app).bounds(id))
}

fn press(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    cx: &mut AsyncApp,
    id: &str,
) -> Result<()> {
    handle.update(cx, |_, window, app| {
        ui_training_run::draw(window, app);
        let b = control_bounds(view.read(app), app, id).with_context(|| format!("No control {id}"))?;
        ui_training_run::click(window, app, b.center());
        Ok(())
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
        ensure!(!bounds.contains_key("take-shifted"), "Shift is described in the clip tooltip");
        let help = player.voice_clip_help().context("Missing active clip tooltip")?;
        ensure!(help.contains(&i18n::t("player.voice.voiceShifted")) == (state["shifted"] == true),
            "The active clip tooltip disagrees with Pitch follow: {help}");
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
        return wait(handle, view, cx, "graph omission and outstanding waveform scan", |s| {
            s["omission"] == "graph-incompatible" && out.join("waveform-pid.txt").is_file()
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
                    let mut widths = Vec::new();
                    for id in [
                        "take-arm",
                        "transport-record",
                        "take-mute",
                        "take-solo",
                        "take-pitch",
                    ] {
                        let bounds = control_bounds(player, app, id)
                            .context("Localized take control is absent")?;
                        ensure!(
                            bounds.size.width > px(12.)
                                && bounds.left() >= px(0.)
                                && bounds.right() <= window.viewport_size().width,
                            "{locale:?} {id} clips: {bounds:?}"
                        );
                        widths.push(f32::from(bounds.size.width));
                    }
                    view.update(app, |p, _| p.show_take_preparing_for_test(true));
                    ui_training_run::draw(window, app);
                    let clip = control_bounds(view.read(app), app, "take-clip-0")
                        .context("Take clip is absent")?;
                    let label = control_bounds(view.read(app), app, "take-preparing-0")
                        .context("Preparing message is absent")?;
                    if width < 1100. && locale == i18n::Locale::Ru {
                        window.render_to_image()?.save(out.join("preparing-ru-1060.png"))?;
                    }
                    view.update(app, |p, _| p.show_take_preparing_for_test(false));
                    ensure!(
                        label.left() >= clip.left() && label.right() <= clip.right(),
                        "{locale:?} preparing message leaves its clip: {label:?} in {clip:?}"
                    );
                    Ok(
                        json!({"locale": locale.as_str(), "viewport": [width, height],
                              "controlWidths": widths, "pitch": state["pitch"],
                              "preparing": {"clip": f32::from(clip.size.width),
                                            "label": [f32::from(label.size.width), f32::from(label.size.height)]}}),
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
    press(handle, view, cx, "transport-record")?;
    wait(handle, view, cx, "recording fixture", |s| {
        s["recording"] == true && s["position"].as_f64().is_some_and(|position| position > 0.1)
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
    match reply {
        Ok(voice::Response::Native(value)) => ensure!(value["ok"] == true, "Fake click was not scheduled: {value}"),
        Ok(_) => anyhow::bail!("Fake click got an unexpected helper response"),
        Err(error) => anyhow::bail!("Fake click was not scheduled: {error}"),
    }
    wait(handle, view, cx, "song passed the fixture click", |s| {
        s["position"].as_f64().is_some_and(|p| p > 2.8)
    })
    .await?;
    press(handle, view, cx, "transport-record")?;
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
    ensure!(first["playing"] == false && first["armed"] == true,
        "An explicit arm should survive a transport Stop, and the song should pause: {first}");
    press(handle, view, cx, "take-arm")?;
    wait(handle, view, cx, "explicit disarm before recording with R", |s| s["armed"] == false && s["busy"] == false).await?;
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
    ensure!(handle.update(cx, |_, window, app| view.read(app).voice_arm_focused(window))?,
        "The second R journey must start with focus on the mounted Arm control");
    key(handle, cx, "r")?;
    wait(handle, view, cx, "second recording", |s| {
        s["recording"] == true && s["suppressed"] == true
    })
    .await?;
    handle.update(cx, |_, window, app| -> Result<()> {
        view.read(app).track_bounds.borrow_mut().remove("take-pitch");
        ui_training_run::draw(window, app);
        ensure!(view.read(app).focus_handle.is_focused(window),
            "Recording left focus on a control that can lose keyboard dispatch");
        ensure!(control_bounds(view.read(app), app, "take-recording").is_some(), "The live take must occupy a real clip");
        ensure!(control_bounds(view.read(app), app, "take-pitch").is_none(), "Pitch follow must be hidden during capture");
        ensure!(view.read(app).voice_take_status()["pitch"] == "Pitch follow +2 st", "Pitch follow changed during recording");
        Ok(())
    })??;
    cx.background_executor().timer(Duration::from_millis(450)).await;
    key(handle, cx, "r")?;
    let second = wait(handle, view, cx, "second take", |s| {
        s["ready"] == true && s["count"] == 2
    })
    .await?;
    let after_stop = wait(handle, view, cx, "implicit capture lease released", |s| s["busy"] == false).await?;
    ensure!(after_stop["playing"] == false && after_stop["armed"] == false,
        "The second R should pause the song and release Record's implicit arm: {after_stop}");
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
            .is_some_and(|offset| (offset - 1.).abs() < 0.0001)
            && s["ready"] == true
            && s["busy"] == false
    })
    .await?;
    press(handle, view, cx, "take-reset")?;
    wait(handle, view, cx, "reset placement", |s| {
        s["offset"] == 0. && s["busy"] == false
    })
    .await?;
    handle.update(cx, |_, window, app| {
        ui_training_run::draw(window, app);
        ensure!(view.read(app).focus_handle.is_focused(window), "Reset placement left focus on its unmounted control");
        Ok::<_, anyhow::Error>(())
    })??;
    let drag = |handle: AnyWindowHandle, cx: &mut AsyncApp, cancel: bool| -> Result<()> {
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
        ensure!(view.read(app).voice_take_status()["dragging"] == true, "Clip did not start a drag");
        if cancel { window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), app); }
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
        })?
    };
    drag(handle, cx, true)?;
    let cancelled = wait(handle, view, cx, "cancelled drag idle", |s| s["busy"] == false).await?;
    ensure!(cancelled["offset"] == 0. && cancelled["editSelected"] == true && cancelled["dragging"] == false,
        "Escape must cancel the preview before pointer release and keep edit selection: {cancelled}");
    key(handle, cx, "enter")?;
    ensure!(handle.update(cx, |_, _, app| view.read(app).voice_take_status()["editSelected"] == false)?,
        "Enter did not deselect the focused take");
    key(handle, cx, "space")?;
    ensure!(handle.update(cx, |_, _, app| {
        let state = view.read(app).voice_take_status();
        state["editSelected"] == true && state["playing"] == false
    })?, "Space should select the focused clip without playing the song");
    drag(handle, cx, false)?;
    wait(handle, view, cx, "dragged take", |s| {
        s["offset"].as_f64().is_some_and(|offset| offset > 0.1)
            && s["ready"] == true
            && s["busy"] == false
    })
    .await?;
    // Two quick steps add up, also while the first one is still being saved.
    press(handle, view, cx, "take-reset")?;
    wait(handle, view, cx, "reset before chained steps", |s| s["offset"] == 0. && s["busy"] == false).await?;
    press(handle, view, cx, "take-clip-1")?;
    key(handle, cx, "right")?;
    key(handle, cx, "right")?;
    wait(handle, view, cx, "two chained steps", |s| {
        s["offset"].as_f64().is_some_and(|offset| (offset - 0.2).abs() < 0.0001)
            && s["ready"] == true && s["busy"] == false
    })
    .await?;
    // A delete is final, so it needs the selected clip itself: neither another clip nor another control.
    let focus_clip = |cx: &mut AsyncApp, id: &Value| -> Result<()> {
        let id = id.as_str().context("Take without an id")?.to_owned();
        handle.update(cx, |_, window, app| {
            ensure!(view.update(app, |p, cx| p.focus_take_clip(&id, window, cx)), "No clip {id}");
            Ok(())
        })?
    };
    let untouched = |cx: &mut AsyncApp, from: &str| -> Result<()> {
        let state = handle.update(cx, |_, _, app| view.read(app).voice_take_status())?;
        ensure!(state["count"] == 2 && state["busy"] == false && state["take"] == first["take"]
            && state["offset"].as_f64().is_some_and(|offset| (offset - 0.2).abs() < 0.0001),
            "A key on {from} changed the selected take: {state}");
        Ok(())
    };
    focus_clip(cx, &second["take"])?;
    for name in ["delete", "backspace", "right"] { key(handle, cx, name)?; }
    untouched(cx, "another clip")?;
    press(handle, view, cx, "take-mute")?;
    wait(handle, view, cx, "muted before keys", |s| s["muted"] == true && s["busy"] == false).await?;
    for name in ["delete", "backspace"] { key(handle, cx, name)?; }
    untouched(cx, "Mute")?;
    press(handle, view, cx, "take-mute")?;
    wait(handle, view, cx, "unmuted after keys", |s| s["muted"] == false && s["busy"] == false).await?;
    press(handle, view, cx, "take-clip-1")?;
    press(handle, view, cx, "take-delete")?;
    let kept = wait(handle, view, cx, "deleted take", |s| {
        s["ready"] == true && s["count"] == 1 && s["busy"] == false
    })
    .await?;
    ensure!(kept["take"] == second["take"] && kept["editSelected"] == false,
        "The take that moved up must be audible but not selected for editing: {kept}");
    handle.update(cx, |_, window, app| -> Result<()> {
        ui_training_run::draw(window, app);
        ensure!(view.read(app).focus_handle.is_focused(window), "The deleted take kept the keyboard focus");
        Ok(())
    })??;
    for name in ["delete", "backspace"] { key(handle, cx, name)?; }
    let kept = handle.update(cx, |_, _, app| view.read(app).voice_take_status())?;
    ensure!(kept["count"] == 1 && kept["busy"] == false,
        "Pressing Delete again removed a take nobody selected: {kept}");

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
