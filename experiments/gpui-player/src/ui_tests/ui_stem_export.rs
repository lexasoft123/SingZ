//! Actual hidden ruler export controls, chooser boundary and native worker.
use super::*;
use crate::ui_training_run::{click, draw};
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
#[cfg(target_os = "macos")]
fn assert_covered_a11y(nodes: &serde_json::Map<String, serde_json::Value>) -> anyhow::Result<()> {
    for node in nodes.values() {
        let id = node["aria"]["author_id"].as_str().unwrap_or("");
        anyhow::ensure!(!["header-", "m-", "s-", "lyrics-"].iter().any(|prefix| id.starts_with(prefix))
            && id != "add-track", "Covered control remained accessible: {id}");
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn accessibility_return(view: &Entity<Player>, w: &mut Window, cx: &mut App, out: &Path) -> anyhow::Result<()> {
    use gpui_kit::accesskit::{Action, ActionRequest, NodeId, TreeId};
    fn capture(w: &mut Window, cx: &mut App, path: &Path) -> anyhow::Result<serde_json::Value> {
        draw(w, cx);
        let raw = w.debug_a11y_tree_json().ok_or_else(|| anyhow::anyhow!("Accessibility tree missing"))?;
        std::fs::write(path, &raw)?;
        Ok(serde_json::from_str(&raw)?)
    }
    fn target(tree: &serde_json::Value, id: &str) -> anyhow::Result<NodeId> {
        let node = tree["nodes"].as_object().unwrap().values()
            .find(|node| node["aria"]["author_id"] == id)
            .ok_or_else(|| anyhow::anyhow!("Missing visible accessibility control {id}"))?;
        Ok(NodeId(node["accesskit_id"].as_str().unwrap().parse()?))
    }

    anyhow::ensure!(view.read(cx).karaoke, "Lyrics sidebar did not open for the accessibility test");
    let before = capture(w, cx, &out.join("export-a11y-before.tree.json"))?;
    let ids = ["header-settings", "m-0", "s-0", "lyrics-sidebar"];
    let targets = ids.iter().map(|id| target(&before, id)).collect::<anyhow::Result<Vec<_>>>()?;
    crate::ui_custom_tracks::press(view, w, cx, "export")?;
    let during = capture(w, cx, &out.join("export-a11y-during.tree.json"))?;
    assert_covered_a11y(during["nodes"].as_object().unwrap())?;
    let muted = view.read(cx).muted;
    let solo = view.read(cx).solo;
    for node in targets {
        w.dispatch_accessibility_action(ActionRequest {
            action: Action::Click, target_tree: TreeId::ROOT, target_node: node, data: None,
        }, cx);
    }
    let p = view.read(cx);
    anyhow::ensure!(p.screen == Screen::Player && p.stem_export_open && p.muted == muted && p.solo == solo,
        "An action for a covered accessibility node reached a player control");
    key(w, cx, "escape");
    let after = capture(w, cx, &out.join("export-a11y-after.tree.json"))?;
    for id in ids { target(&after, id)?; }
    footer_key(view, w, cx, "transport-karaoke", "enter");
    Ok(())
}

fn key(w: &mut Window, cx: &mut App, key: &'static str) {
    w.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
    draw(w, cx);
}
fn footer_key(view: &Entity<Player>, w: &mut Window, cx: &mut App, id: &str, stroke: &'static str) {
    draw(w, cx);
    view.read(cx).transport.read(cx).footer_focus(id).focus(w, cx);
    key(w, cx, stroke);
}

fn press(view: &Entity<Player>, w: &mut Window, cx: &mut App, id: &str) -> anyhow::Result<()> {
    let mut fixed_card = None;
    for _ in 0..12 {
        draw(w, cx);
        let dialog = view.read(cx).stem_export_dialog.clone();
        let b = dialog.read(cx).bounds(id);
        let card = dialog.read(cx).bounds("export-card");
        if let Some(card) = card {
            if let Some(previous) = fixed_card {
                anyhow::ensure!(
                    card == previous,
                    "Export viewport probe moved with scroll contents"
                );
            }
            fixed_card = Some(card);
        }
        if let (Some(b), Some(card)) = (b, card) {
            if b.top() >= card.top() + px(15.) && b.bottom() <= card.bottom() - px(15.) {
                click(w, cx, b.center());
                draw(w, cx);
                return Ok(());
            }
            let delta = if b.top() < card.top() + px(15.) {
                240.
            } else {
                -240.
            };
            w.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: card.center(),
                    delta: ScrollDelta::Pixels(point(px(0.), px(delta))),
                    ..Default::default()
                }),
                cx,
            );
        } else if let Some(card) = card {
            let up = id.starts_with("export-mode-")
                || id
                    .strip_prefix("export-track-")
                    .and_then(|s| s.parse::<usize>().ok())
                    .is_some_and(|i| i < 8);
            w.dispatch_event(
                PlatformInput::Scroll(ScrollEvent {
                    position: card.center(),
                    delta: ScrollDelta::Pixels(point(px(0.), px(if up { 240. } else { -240. }))),
                    ..Default::default()
                }),
                cx,
            );
        }
    }
    let dialog = view.read(cx).stem_export_dialog.clone();
    anyhow::bail!(
        "Export control not reachable: {id}; target {:?}, viewport {:?}",
        dialog.read(cx).bounds(id),
        dialog.read(cx).bounds("export-card")
    )
}
fn snapshot(
    view: &Entity<Player>,
    w: &mut Window,
    cx: &mut App,
    out: &Path,
    name: &str,
) -> anyhow::Result<()> {
    draw(w, cx);
    anyhow::ensure!(
        !w.is_visible() && !w.is_window_active(),
        "Export test activated window"
    );
    w.render_to_image()?.save(out.join(format!("{name}.png")))?;
    let p = view.read(cx);
    let state = p.stem_export_dialog.read(cx).state(w, cx);
    std::fs::write(
        out.join(format!("{name}.json")),
        serde_json::to_vec_pretty(
            &serde_json::json!({"dialog":state,"open":p.stem_export_open,"job":p.stem_export_job,"closePending":p.stem_export_close_pending,"finishedIds":p.stem_export_finished_ids,"project":p.project.as_ref().map(|p|&p.dir),"playing":p.playing,"position":p.playhead.position(),"epoch":p.native_epoch,"viewport":[f32::from(w.viewport_size().width),f32::from(w.viewport_size().height)],"scale":w.scale_factor(),"hidden":true,"liveFps":"unmeasured","productionParity":"unqualified; candidate only"}),
        )?,
    )?;
    Ok(())
}
fn queue(view: &Entity<Player>, cx: &mut App, path: Option<PathBuf>) {
    view.update(cx, |p, _| p.stem_export_picker_paths.push_back(path));
}
pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move|cx|{
        let result:anyhow::Result<()>=async{
            std::fs::create_dir_all(&out)?;let project=PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").unwrap());
            let dest=PathBuf::from(std::env::var_os("SINGZ_GPUI_STEM_EXPORT_DEST").unwrap());
            macro_rules! wait{($p:ident,$app:ident=>$condition:expr)=>{{let deadline=Instant::now()+Duration::from_secs(45);loop{cx.background_executor().timer(Duration::from_millis(25)).await;if handle.update(cx,|_,_,$app|{let $p=view.read($app);$condition})?{break;}anyhow::ensure!(Instant::now()<deadline,"Export timeout: {}",stringify!($condition));}}};}
            for (i, (width, height)) in [(1280., 800.), (1060., 640.)].into_iter().enumerate() {
                handle.update(cx, |_, w, cx| {
                    w.resize(size(px(width), px(height)));
                    if i == 0 {
                        view.update(cx, |p, cx| { p.notice = None; p.open_project(project.clone(), cx); });
                    }
                })?;
                let deadline=Instant::now()+Duration::from_secs(5);loop{if handle.update(cx,|_,w,_|w.viewport_size()==size(px(width),px(height)))?{break;}cx.background_executor().timer(Duration::from_millis(25)).await;anyhow::ensure!(Instant::now()<deadline,"Resize did not settle");}
                wait!(p,cx=>!p.loading&&p.project.as_ref().is_some_and(|p|p.lane_specs.len()==16));
                if i != 0 {
                    // Start each viewport's playback checks at the same position in the short fixture.
                    handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-restart", "enter"))?;
                    wait!(p,cx=>!p.playing && p.playhead.pending_seek().is_none() && p.playhead.position() <= 0.05);
                }
                handle.update(cx,|_,w,cx|crate::ui_custom_tracks::press(&view,w,cx,"export"))??;
                wait!(p,cx=>p.stem_export_open);
                handle.update(cx,|_,w,cx|{let dialog=view.read(cx).stem_export_dialog.clone();dialog.update(cx,|d,cx|d.set_animation_time(Some(0.25),cx));draw(w,cx);let state=dialog.read(cx).state(w,cx);anyhow::ensure!(state["mode"]=="stems"&&state["format"]=="mp3"&&state["selected"].as_array().unwrap().len()==16,"Export defaults changed");snapshot(&view,w,cx,&out,&format!("default-{}",width as u32))})??;
                // Traverse actual native handles through clipped export rows,
                // all exposed controls, and back. Covered controls are skipped.
                let (paused_at, zoomed_view) = handle.update(cx, |_, w, cx| -> anyhow::Result<_> {
                    let p = view.read(cx);
                    let dialog = p.stem_export_dialog.clone();
                    let card_stops = dialog.read(cx).focus_controls();
                    let mut stops = card_stops.clone();
                    let zoom_stops = w.tab_stops_in(&p.export_zoom_scope);
                    anyhow::ensure!(zoom_stops.len() == 2, "Zoom out and in must be reachable; Fit starts disabled");
                    stops.extend(zoom_stops);
                    let footer = p.transport.read(cx).footer_tab_stops(w);
                    anyhow::ensure!(footer.len() >= 10, "Transport controls missing from traversal");
                    stops.extend(footer);
                    anyhow::ensure!(stops[0].is_focused(w), "Export did not take initial focus");
                    for (i, expected) in stops.iter().enumerate().skip(1).chain(stops.iter().enumerate().take(1)) {
                        key(w, cx, "tab");
                        anyhow::ensure!(expected.is_focused(w), "Tab skipped exposed stop {i}");
                        if i < card_stops.len() {
                            let state = dialog.read(cx).state(w, cx);
                            anyhow::ensure!(state["focusInside"] == true && state["keyboardFocus"] == true,
                                "Tab reached the export row without keyboard focus styling");
                        }
                        if i == 19 { snapshot(&view, w, cx, &out, &format!("scrolled-{}", width as u32))?; }
                    }
                    for (i, expected) in stops.iter().enumerate().rev() {
                        key(w, cx, "shift-tab");
                        anyhow::ensure!(expected.is_focused(w), "Shift+Tab skipped exposed stop {i}");
                    }
                    snapshot(&view, w, cx, &out, &format!("keyboard-{}", width as u32))?;
                    crate::ui_custom_tracks::press(&view, w, cx, "zoom-in")?;
                    anyhow::ensure!(view.read(cx).stem_export_open
                        && view.read(cx).view_end - view.read(cx).view_start < 1., "Pointer zoom closed export or left the range unchanged");
                    let before = view.read(cx).view_end - view.read(cx).view_start;
                    key(w, cx, "enter");
                    anyhow::ensure!(view.read(cx).view_end - view.read(cx).view_start < before, "Focused zoom did not activate");
                    let before = view.read(cx).view_end - view.read(cx).view_start;
                    key(w, cx, "space");
                    anyhow::ensure!(view.read(cx).view_end - view.read(cx).view_start < before
                        && !view.read(cx).playing, "Focused zoom Space activated song transport");
                    let order = dialog.read(cx).state(w, cx)["focusOrder"].clone();
                    let checkbox = order.as_array().unwrap().iter().position(|id| id == "export-track-0").unwrap();
                    dialog.update(cx, |d, cx| d.focus_at(checkbox, w, cx));
                    let seek_count = view.read(cx).playhead.seek_count();
                    let play_serial = view.read(cx).transport_flight.native_play.serial();
                    key(w, cx, "space");
                    let p = view.read(cx);
                    anyhow::ensure!(dialog.read(cx).state(w, cx)["selected"].as_array().unwrap().len() == 15
                        && !p.playing && p.transport_flight.native_play.serial() == play_serial,
                        "Space on a stem checkbox did not toggle only the checkbox");
                    key(w, cx, "left");
                    key(w, cx, "right");
                    let p = view.read(cx);
                    anyhow::ensure!(p.playhead.seek_count() == seek_count && p.playhead.pending_seek().is_none(),
                        "Arrow keys in the export card sought the song");
                    key(w, cx, "enter");
                    anyhow::ensure!(dialog.read(cx).state(w, cx)["selected"].as_array().unwrap().len() == 16,
                        "Enter on a stem checkbox did not restore it");
                    let p = view.read(cx);
                    let zoomed_view = (p.view_start, p.view_end);
                    let position = p.playhead.position();
                    footer_key(&view, w, cx, "transport-play", "space");
                    Ok((position, zoomed_view))
                })??;
                wait!(p,cx=>p.stem_export_open && p.playing && p.playhead.position() > paused_at + 0.05);
                if i == 0 {
                    let settle = Instant::now();
                    let deadline = settle + Duration::from_secs(45);
                    loop {
                        let ready = handle.update(cx, |_, w, cx| -> anyhow::Result<bool> {
                            crate::ui_remote::frame(w, cx)?;
                            let p = view.read(cx);
                            anyhow::ensure!(p.stem_export_open && (p.view_start, p.view_end) == zoomed_view,
                                "Export or its zoomed view changed before the waveforms settled");
                            Ok(!waveform::test_work_outstanding(zoomed_view))
                        })??;
                        if ready && settle.elapsed() >= Duration::from_millis(300) { break; }
                        anyhow::ensure!(Instant::now() < deadline,
                            "Export timeout: waveform measurements and zoomed rasters did not settle");
                        cx.background_executor().timer(Duration::from_millis(16)).await;
                    }
                    let settle_seconds = settle.elapsed().as_secs_f64();
                    let before = handle.update(cx, |_, _, cx| {
                        let p = view.read(cx);
                        (p.playhead.position(), p.display_position())
                    })?;
                    let started = Instant::now();
                    let mut redraws = 0;
                    while started.elapsed() < Duration::from_secs(2) {
                        redraws += usize::from(handle.update(cx, |_, w, cx| crate::ui_remote::frame(w, cx))??);
                        cx.background_executor().timer(Duration::from_millis(16)).await;
                    }
                    let (actual, shown, playing) = handle.update(cx, |_, _, cx| {
                        let p = view.read(cx);
                        (p.playhead.position(), p.display_position(), p.playing)
                    })?;
                    anyhow::ensure!(playing && actual > before.0 + 1.5 && shown == before.1,
                        "The export backdrop did not freeze independently of playback: {before:?} -> ({actual}, {shown})");
                    std::fs::write(out.join("export-idle.json"), serde_json::to_vec_pretty(&serde_json::json!({
                        "redraws": redraws, "seconds": started.elapsed().as_secs_f64(),
                        "nativePosition": [before.0, actual], "displayedPosition": shown,
                        "waveformSettleSeconds": settle_seconds, "zoomedWaveformView": zoomed_view,
                    }))?)?;
                    anyhow::ensure!(redraws == 0, "Playback triggered {redraws} export backdrop redraws");
                }
                handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-play", "enter"))?;
                wait!(p,cx=>p.stem_export_open && !p.playing);
                handle.update(cx, |_, w, cx| {
                    let p = view.read(cx);
                    anyhow::ensure!(p.playhead.position() > p.display_position(), "Pause did not leave the frozen backdrop in place");
                    key(w, cx, "escape");
                    let p = view.read(cx);
                    anyhow::ensure!(!p.stem_export_open && (p.playhead.position() - p.display_position()).abs() < 0.001,
                        "Closing export did not immediately restore the current playhead");
                    crate::ui_custom_tracks::press(&view, w, cx, "export")?;
                    let dialog = view.read(cx).stem_export_dialog.clone();
                    dialog.update(cx, |d, cx| d.set_animation_time(Some(0.25), cx));
                    draw(w, cx);
                    Ok::<_, anyhow::Error>(())
                })??;
                let seek_count = handle.update(cx, |_, w, cx| {
                    let before = view.read(cx).playhead.seek_count();
                    footer_key(&view, w, cx, "transport-restart", "space");
                    before
                })?;
                wait!(p,cx=>p.stem_export_open && p.playhead.seek_count() > seek_count
                    && p.playhead.pending_seek().is_none() && p.playhead.position() <= 0.05 && p.display_position() <= 0.05);
                #[cfg(target_os = "macos")]
                if i == 0 {
                    let gpu_times: OffscreenGpuTimes = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
                    handle.update(cx, |_, w, cx| {
                        let focus = view.read(cx).zoom_focus[1].clone();
                        focus.focus(w, cx);
                    })?;
                    let settle = Instant::now();
                    while settle.elapsed() < Duration::from_millis(150) {
                        handle.update(cx, |_, w, cx| crate::ui_remote::frame(w, cx))??;
                        cx.background_executor().timer(Duration::from_millis(16)).await;
                    }
                    handle.update(cx, |_, w, cx| {
                        w.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
                    })?;
                    let started = Instant::now();
                    let mut redraws = 0;
                    while started.elapsed() < Duration::from_millis(350) {
                        if handle.update(cx, |_, w, cx| -> anyhow::Result<bool> {
                            let redraw = crate::ui_remote::frame(w, cx)?;
                            if redraw && redraws == 0 { w.submit_offscreen_for_test(Some(gpu_times.clone())); }
                            Ok(redraw)
                        })?? { redraws += 1; }
                        cx.background_executor().timer(Duration::from_millis(16)).await;
                    }
                    let deadline = Instant::now() + Duration::from_secs(5);
                    let gpu_ms = loop {
                        if let Some(value) = gpu_times.lock().unwrap().first().copied() { break value; }
                        anyhow::ensure!(Instant::now() < deadline, "Export repaint GPU timestamp did not arrive ({redraws} redraws)");
                        cx.background_executor().timer(Duration::from_millis(16)).await;
                    };
                    let gpu_ms = gpu_ms.ok_or_else(|| anyhow::anyhow!("Export repaint GPU timestamp unavailable"))?;
                    std::fs::write(out.join("export-repaint-gpu.json"), serde_json::to_vec_pretty(&serde_json::json!({
                        "gpuMs": gpu_ms, "frames": redraws, "action": "zoom in", "viewport": [width,height]
                    }))?)?;
                    anyhow::ensure!(redraws == 1, "One export zoom action requested {redraws} redraws");
                }
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let play = view.read(cx).transport.read(cx).bounds("transport-play")
                        .ok_or_else(|| anyhow::anyhow!("Play missing over export"))?;
                    click(w, cx, play.center());
                    draw(w, cx);
                    Ok(())
                })??;
                wait!(p,cx=>p.stem_export_open && p.playing && p.playhead.position() > 0.05);
                handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-play", "space"))?;
                wait!(p,cx=>p.stem_export_open && !p.playing);
                handle.update(cx, |_, w, cx| {
                    // The long fixture card can overlap Output's hitbox.
                    // Its keyboard route must still open and focus the popover.
                    view.read(cx).transport.read(cx).footer_focus("transport-output").focus(w, cx);
                    key(w, cx, "enter");
                    let state = view.read(cx).transport.read(cx).keyboard_state(w, cx);
                    anyhow::ensure!(state["outputOpen"] == true && state["outputFocused"] == true,
                        "Output did not open and focus over export: {state}");
                    key(w, cx, "escape");
                    anyhow::ensure!(view.read(cx).stem_export_open
                        && !view.read(cx).transport.read(cx).has_popover(), "Escape did not dismiss output first");
                    Ok::<_, anyhow::Error>(())
                })??;
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    let before = view.read(cx).timeline_review_state()["manualInputs"].clone();
                    let zoom = view.read(cx).track_bounds.borrow().get("zoom-in").copied()
                        .ok_or_else(|| anyhow::anyhow!("Zoom probe missing"))?;
                    view.update(cx, |p, cx| { p.notice = Some(Notice::information("Cover export controls")); cx.notify(); });
                    draw(w, cx);
                    click(w, cx, zoom.center());
                    key(w, cx, "right");
                    let p = view.read(cx);
                    anyhow::ensure!(p.notice.is_some() && p.stem_export_open
                        && p.timeline_review_state()["manualInputs"] == before
                        && p.playhead.pending_seek().is_none(), "A higher modal allowed input through the export controls");
                    let play_serial = p.transport_flight.native_play.serial();
                    key(w, cx, "space");
                    let p = view.read(cx);
                    anyhow::ensure!(p.stem_export_open && !p.playing && p.transport_flight.native_play.serial() == play_serial,
                        "Space reached playback behind the notice");
                    if p.notice.is_some() { key(w, cx, "escape"); }
                    anyhow::ensure!(view.read(cx).stem_export_open, "Notice dismissal also closed export");
                    Ok(())
                })??;
                #[cfg(target_os = "macos")]
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    crate::ui_accessibility_routes::native_ax();
                    draw(w, cx);
                    let raw = w.debug_a11y_tree_json().ok_or_else(|| anyhow::anyhow!("Missing accessibility tree"))?;
                    let tree: serde_json::Value = serde_json::from_str(&raw)?;
                    let nodes = tree["nodes"].as_object().unwrap();
                    let id = |wanted| -> anyhow::Result<&str> {
                        nodes.iter().find(|(_, n)| n["aria"]["author_id"] == wanted
                            || n["element_id"].as_str().is_some_and(|id| id.contains(wanted)))
                            .map(|(key, _)| key.as_str())
                            .ok_or_else(|| anyhow::anyhow!("Missing accessibility node {wanted}"))
                    };
                    let dialog = id("export-dialog")?;
                    let card = id("export-card-content")?;
                    let zoom = id("zoom-out")?;
                    let zoom_in = id("zoom-in")?;
                    let transport = id("song-transport")?;
                    let siblings = nodes[dialog]["children"].as_array().unwrap();
                    let position = |id: &str| siblings.iter().position(|v| v == id);
                    anyhow::ensure!(position(card).zip(position(zoom)).zip(position(zoom_in)).zip(position(transport))
                        .is_some_and(|(((card, zoom), zoom_in), transport)| card < zoom && zoom < zoom_in && zoom_in < transport),
                        "Modal accessibility order is not card, zoom, transport");
                    assert_covered_a11y(nodes)?;
                    std::fs::write(out.join(format!("export-tree-{}.tree.json", width as u32)), raw)?;
                    // The framework's tree dump omits the modal flag. Check
                    // it through the real macOS adapter, as the audit does.
                    let native = crate::ui_accessibility_routes::native_ax();
                    std::fs::write(out.join(format!("export-tree-{}.native.json", width as u32)),
                        serde_json::to_vec_pretty(&native)?)?;
                    anyhow::ensure!(nodes[dialog]["aria"]["role"] == "Dialog" && native.iter().any(|node| {
                        node["id"] == "export-dialog" && node["subrole"] == "AXDialog" && node["modal"] == true
                    }), "Export has no named modal node in native macOS accessibility");
                    Ok(())
                })??;
                handle.update(cx,|_,w,cx|{queue(&view,cx,None);press(&view,w,cx,"export-run")})??;
                wait!(p,cx=>!p.stem_export_prompt&&p.stem_export_job.is_none());
                handle.update(cx,|_,w,cx|{let p=view.read(cx);anyhow::ensure!(p.stem_export_open&&p.stem_export_dialog.read(cx).state(w,cx)["busy"]==false,"Folder cancellation did not restore dialog");Ok::<_,anyhow::Error>(())})??;
                // Default MP3 exports every original source, independent of mix.
                let mp3=dest.join(format!("mp3-{}",width as u32));std::fs::create_dir_all(&mp3)?;
                handle.update(cx,|_,w,cx|{queue(&view,cx,Some(mp3.clone()));press(&view,w,cx,"export-run")})??;
                wait!(p,cx=>!p.stem_export_prompt&&p.stem_export_job.is_none());
                handle.update(cx,|_,w,cx|{anyhow::ensure!(view.read(cx).stem_export_dialog.read(cx).state(w,cx)["status"]=="Tracks exported","Default export failed");snapshot(&view,w,cx,&out,&format!("mp3-done-{}",width as u32))})??;
                let mut existing=std::collections::BTreeMap::new();for e in std::fs::read_dir(&mp3)?{let p=e?.path();existing.insert(p.clone(),project_store::fingerprint(&std::fs::read(&p)?));}
                anyhow::ensure!(existing.len()==16,"Default MP3 did not export all sources");
                handle.update(cx,|_,w,cx|{queue(&view,cx,Some(mp3.clone()));press(&view,w,cx,"export-run")})??;
                wait!(p,cx=>!p.stem_export_prompt&&p.stem_export_job.is_none());
                handle.update(cx,|_,w,cx|{let status=view.read(cx).stem_export_dialog.read(cx).state(w,cx)["status"].as_str().unwrap().to_owned();anyhow::ensure!(status.starts_with("Could not export tracks:"),"Collision did not show failure: {status}");snapshot(&view,w,cx,&out,&format!("collision-{}",width as u32))})??;
                for (p,hash) in existing{anyhow::ensure!(project_store::fingerprint(&std::fs::read(p)?)==hash,"Collision replaced an existing export");}
                // All sixteen actual checkboxes must update selection; an empty
                // set disables Start and cannot consume a queued chooser.
                handle.update(cx,|_,w,cx|->anyhow::Result<()>{for i in 0..16{press(&view,w,cx,&format!("export-track-{i}"))?;}let dialog=view.read(cx).stem_export_dialog.clone();let state=dialog.read(cx).state(w,cx);anyhow::ensure!(state["selected"].as_array().unwrap().is_empty(),"Checkboxes did not clear selection");anyhow::ensure!(!state["focusOrder"].as_array().unwrap().iter().any(|v|v=="export-run"),"Empty selection Start remained enabled");let before=view.read(cx).stem_export_picker_paths.len();press(&view,w,cx,"export-run")?;anyhow::ensure!(view.read(cx).stem_export_picker_paths.len()==before&&view.read(cx).stem_export_job.is_none(),"Disabled Start launched export");snapshot(&view,w,cx,&out,&format!("empty-selection-{}",width as u32))})??;
                let wav=dest.join(format!("wav-{}",width as u32));std::fs::create_dir_all(&wav)?;
                handle.update(cx,|_,w,cx|{press(&view,w,cx,"export-track-0")?;press(&view,w,cx,"export-track-15")?;press(&view,w,cx,"export-format-wav")?;queue(&view,cx,Some(wav.clone()));press(&view,w,cx,"export-run")})??;
                wait!(p,cx=>!p.stem_export_prompt&&p.stem_export_job.is_none());
                handle.update(cx,|_,w,cx|{anyhow::ensure!(view.read(cx).stem_export_dialog.read(cx).state(w,cx)["status"]=="Tracks exported","Selected WAV export failed");snapshot(&view,w,cx,&out,&format!("wav-selected-{}",width as u32))})??;
                let flac=dest.join(format!("karaoke-{}",width as u32));std::fs::create_dir_all(&flac)?;
                handle.update(cx,|_,w,cx|{press(&view,w,cx,"export-mode-karaoke")?;press(&view,w,cx,"export-format-flac")?;snapshot(&view,w,cx,&out,&format!("karaoke-{}",width as u32))?;queue(&view,cx,Some(flac.clone()));press(&view,w,cx,"export-run")})??;
                wait!(p,cx=>!p.stem_export_prompt&&p.stem_export_job.is_none());
                handle.update(cx,|_,w,cx|{anyhow::ensure!(view.read(cx).stem_export_dialog.read(cx).state(w,cx)["status"]=="Tracks exported","Karaoke FLAC export failed");key(w,cx,"escape");Ok::<_,anyhow::Error>(())})??;
                wait!(p,cx=>!p.stem_export_open);
                handle.update(cx, |_, w, cx| {
                    draw(w, cx);
                    anyhow::ensure!(view.read(cx).track_header_focus[1].is_focused(w), "Closing export did not restore its opener");
                    Ok::<_, anyhow::Error>(())
                })??;
                handle.update(cx,|_,w,cx|crate::ui_custom_tracks::press(&view,w,cx,"export"))??;
                wait!(p,cx=>p.stem_export_open);
                let gate=PathBuf::from(std::env::var_os("SINGZ_GPUI_STEM_EXPORT_GATE").unwrap());let ready=gate.with_extension("ready");let _=std::fs::remove_file(&ready);std::fs::write(&gate,b"hold")?;
                let cancelled=dest.join(format!("cancel-{}",width as u32));std::fs::create_dir_all(&cancelled)?;
                handle.update(cx,|_,w,cx|{draw(w,cx);queue(&view,cx,Some(cancelled.clone()));press(&view,w,cx,"export-run")})??;
                let deadline=Instant::now()+Duration::from_secs(5);while !ready.exists(){cx.background_executor().timer(Duration::from_millis(10)).await;anyhow::ensure!(Instant::now()<deadline,"Export worker gate not entered");}
                let cancel_id=handle.update(cx,|_,_,cx|view.read(cx).stem_export_job.ok_or_else(||anyhow::anyhow!("Busy export has no actual job")))??;
                handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-play", "space"))?;
                wait!(p,cx=>p.stem_export_open && p.playing && p.stem_export_job == Some(cancel_id));
                handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-play", "space"))?;
                wait!(p,cx=>!p.playing && p.stem_export_job == Some(cancel_id));
                handle.update(cx,|_,w,cx|->anyhow::Result<()>{let dialog=view.read(cx).stem_export_dialog.clone();let state=dialog.read(cx).state(w,cx);anyhow::ensure!(state["busy"]==true&&state["focusOrder"]==serde_json::json!(["export-cancel"]),"Busy controls were actionable");press(&view,w,cx,"export-format-wav")?;anyhow::ensure!(dialog.read(cx).state(w,cx)["format"]=="mp3","Busy format changed");snapshot(&view,w,cx,&out,&format!("busy-{}",width as u32))?;press(&view,w,cx,"export-cancel")?;Ok(())})??;
                // cx.emit queues an effect. Inspect Root only after that update
                // drains the real Close subscription, with a terminal receipt
                // ledger resolving the legitimate fast-cancellation race.
                handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);if p.stem_export_open {anyhow::ensure!(p.stem_export_close_pending&&p.stem_export_job==Some(cancel_id),"Actual Cancel did not request worker cancellation");}else{anyhow::ensure!(p.stem_export_job.is_none()&&p.stem_export_finished_ids.contains(&cancel_id),"Busy Cancel hid before actual worker Finished receipt");}Ok(())})??;
                wait!(p,cx=>!p.stem_export_open&&p.stem_export_job.is_none());let _=std::fs::remove_file(&gate);
                anyhow::ensure!(std::fs::read_dir(&cancelled)?.next().is_none(),"Cancelled export left partial output");
                handle.update(cx,|_,w,cx|crate::ui_custom_tracks::press(&view,w,cx,"export"))??;wait!(p,cx=>p.stem_export_open);
                cx.background_executor().timer(Duration::from_millis(100)).await;
                handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                    draw(w, cx);
                    let state = view.read(cx).stem_export_dialog.read(cx).state(w, cx);
                    anyhow::ensure!(state["busy"] == false && state["status"] == "" && state["mode"] == "stems"
                        && state["format"] == "mp3", "Old cancellation receipt polluted reopened session");
                    snapshot(&view, w, cx, &out, &format!("reopened-{}", width as u32))?;
                    crate::ui_custom_tracks::press(&view, w, cx, "zoom-fit")?;
                    let p = view.read(cx);
                    anyhow::ensure!(p.stem_export_open && p.view_start == 0. && p.view_end == 1.,
                        "Fit closed export or left the timeline zoomed");
                    click(w, cx, point(px(5.), px(5.)));
                    draw(w, cx);
                    Ok(())
                })??;
                wait!(p,cx=>!p.stem_export_open);

            }
            #[cfg(target_os = "macos")]
            {
                if !handle.update(cx, |_, _, cx| view.read(cx).karaoke)? {
                    handle.update(cx, |_, w, cx| footer_key(&view, w, cx, "transport-karaoke", "enter"))?;
                }
                wait!(p,cx=>p.karaoke);
                handle.update(cx, |_, w, cx| accessibility_return(&view, w, cx, &out))??;
            }
            std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"twoSizes":true,"actualRulerButton":true,"defaultMp3All":true,"selectedWav":true,"karaokeFlac":true,"emptySelectionDisabled":true,"folderCancel":true,"collisionPreserved":true,"busyCancelWaitedForWorker":true,"staleReceiptFence":true,"nativeWorker":true,"hidden":true,"chooserPresentation":"not exercised","productionParity":"unqualified"}))?)?;Ok(())
        }.await;
        match result{Ok(())=>{eprintln!("STEM_EXPORT passed");let _=cx.update(|cx|cx.quit());},Err(error)=>{let _=std::fs::write(out.join("failure.txt"),format!("{error:#}"));let _=handle.update(cx,|_,w,cx|snapshot(&view,w,cx,&out,"failure"));eprintln!("STEM_EXPORT failed: {error:#}");let _=view.update(cx,|p,_|{p.backend.take();p.microphone.take();});std::process::exit(1);}}
    }).detach();
}

pub(super) async fn source_actions(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    out: &Path,
    project: PathBuf,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    macro_rules! wait {
        ($predicate:expr) => {{
            let deadline = Instant::now() + Duration::from_secs(25);
            loop {
                cx.background_executor().timer(Duration::from_millis(25)).await;
                let ready = handle.update(cx, |_, _, cx| -> anyhow::Result<bool> {
                    let p = view.read(cx);
                    anyhow::ensure!(p.notice.is_none(), "Export action produced a notice: {:?}", p.notice);
                    Ok(($predicate)(p))
                })??;
                if ready { break; }
                anyhow::ensure!(Instant::now() < deadline, "Export action timeout: {}", stringify!($predicate));
            }
        }};
    }
    handle.update(cx, |_, w, cx| {
        w.resize(size(px(1280.), px(800.)));
        view.update(cx, |p, cx| p.open_project(project.clone(), cx));
    })?;
    wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.original)
        && p.voice_take_status()["fake"] == true && p.voice_take_status()["song"].is_string());
    crate::ui_training_run::settle_whats_new(handle, view, cx).await?;
    handle.update(cx, |_, w, cx| {
        crate::ui_custom_tracks::press(view, w, cx, "export")?;
        let dialog = view.read(cx).stem_export_dialog.clone();
        dialog.update(cx, |d, cx| d.set_animation_time(Some(0.25), cx));
        Ok::<_, anyhow::Error>(())
    })??;
    wait!(|p: &Player| p.stem_export_open && p.stem_export_sources_ready());
    let gate = PathBuf::from(std::env::var_os("SINGZ_GPUI_STEM_EXPORT_GATE").unwrap());
    let ready = gate.with_extension("ready");
    std::fs::write(&gate, b"hold the real encode")?;
    let destination = gate.with_extension("output");
    std::fs::create_dir(&destination)?;
    handle.update(cx, |_, w, cx| {
        queue(view, cx, Some(destination.clone()));
        press(view, w, cx, "export-run")
    })??;
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready.exists() {
        anyhow::ensure!(Instant::now() < deadline, "The export worker did not reach encode");
        cx.background_executor().timer(Duration::from_millis(10)).await;
    }
    let export = handle.update(cx, |_, w, cx| -> anyhow::Result<_> {
        footer_key(view, w, cx, "transport-split", "enter");
        let p = view.read(cx);
        let state = p.transport.read(cx).keyboard_state(w, cx);
        anyhow::ensure!(p.stem_export_open && state["splitOpen"] == false
            && !state["focusOrder"].as_array().unwrap().iter().any(|id| id == "transport-split"),
            "Split remained actionable during encode");
        let job = p.stem_export_job.ok_or_else(|| anyhow::anyhow!("No running export"))?;
        view.update(cx, |p, cx| p.native_transport(
            transport::TransportEvent::Split(source_jobs::Mode::Combined), cx));
        anyhow::ensure!(view.read(cx).source_job.is_none(), "An already queued Split bypassed the encode guard");
        Ok(job)
    })??;

    handle.update(cx, |_, w, cx| {
        footer_key(view, w, cx, "transport-met", "enter");
    })?;
    wait!(|p: &Player| p.metronome_open);
    handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
        view.update(cx, |p, cx| -> anyhow::Result<()> {
            let mut met = p.metronome.clone();
            met.volume = 0.61;
            p.apply_metronome(met, p.beats.clone(), cx);
            anyhow::ensure!(p.metronome_flight.metronome.is_some(), "Metronome command did not go through the native worker");
            p.save_project(cx);
            anyhow::ensure!(p.metronome_flight.metronome_save_requested, "Save did not queue behind metronome acceptance");
            Ok(())
        })
    })??;
    wait!(|p: &Player| p.stem_export_open && p.stem_export_job == Some(export)
        && !p.metronome_flight.metronome_save_requested && !p.metronome_flight.metronome_save_waiting
        && p.saved_seq > 0 && p.saved_seq == p.edit_seq && (p.metronome.volume - 0.61).abs() < 1e-9);
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(project.join("project.json"))?)?;
    anyhow::ensure!(saved["settings"]["metronome"]["volume"] == 0.61, "Queued Save did not persist metronome");
    handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
    wait!(|p: &Player| p.stem_export_open && !p.metronome_open);
    handle.update(cx, |_, w, cx| footer_key(view, w, cx, "transport-tempo-up", "space"))?;
    wait!(|p: &Player| p.stem_export_open && !p.rate_busy() && p.tempo > 1.);
    handle.update(cx, |_, w, cx| footer_key(view, w, cx, "transport-transpose-up", "enter"))?;
    wait!(|p: &Player| p.stem_export_open && !p.rate_busy() && p.transpose == 1);
    handle.update(cx, |_, w, cx| footer_key(view, w, cx, "transport-record", "space"))?;
    wait!(|p: &Player| p.stem_export_open && p.stem_export_job == Some(export) && p.voice_take_status()["recording"] == true);
    cx.background_executor().timer(Duration::from_millis(500)).await;
    handle.update(cx, |_, w, cx| footer_key(view, w, cx, "transport-record", "enter"))?;
    wait!(|p: &Player| p.stem_export_open && p.stem_export_job == Some(export)
        && p.voice_take_status()["recording"] == false && p.voice_take_status()["count"] == 1);

    std::fs::remove_file(gate)?;
    wait!(|p: &Player| p.stem_export_open && p.stem_export_job.is_none() && p.stem_export_finished_ids.contains(&export));
    anyhow::ensure!(destination.join("01-Original.mp3").is_file(), "Export of the original did not finish");
    let epoch = handle.update(cx, |_, w, cx| -> anyhow::Result<_> {
        footer_key(view, w, cx, "transport-split", "enter");
        anyhow::ensure!(view.read(cx).transport.read(cx).keyboard_state(w, cx)["splitOpen"] == true,
            "Split was not restored when encode finished");
        let epoch = view.read(cx).native_epoch;
        footer_key(view, w, cx, "split-combined", "enter");
        Ok(epoch)
    })??;
    wait!(|p: &Player| p.stem_export_open && p.native_epoch != epoch
        && p.source_working && p.source_split.is_none() && p.source_split_handoff.is_none()
        && p.stem_export_sources_ready()
        && p.project.as_ref().is_some_and(|p| !p.original && p.lanes.len() == 7)
        && p.stem_export_lanes.len() == 7);
    std::fs::write(out.join("export-overlay.json"),
        br#"{"save":true,"record":true,"runningExportFencedSplit":true,"splitFinishedUnderExport":true}"#)?;
    Ok(())
}
