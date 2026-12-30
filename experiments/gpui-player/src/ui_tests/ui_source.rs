//! Hidden real import -> split -> seven native lanes -> Save -> reopen lifecycle.
use super::ui_training_run::{click, draw};
use super::*;
use anyhow::Context as _;
use std::{path::PathBuf, time::Duration};
#[derive(Debug)]
pub(super) struct ResumeProbe {
    pub epoch:u64,
    pub position:f64,
    pub at:Instant,
    pub initial_loop_count:u64,
    pub expected_seek_count:u64,
}
// Heard position and render loop_count are different clock domains. Compare
// adjacent heard samples modulo the actual loop, with a wall-clock bound shorter
// than one loop; never combine heard position with render loop_count.
fn forward_delta(before: &integration::Status, after: &integration::Status) -> anyhow::Result<f64> {
    anyhow::ensure!(before.loop_range == after.loop_range, "Native loop changed between receipts");
    Ok(if let Some((start, end)) = before.loop_range {
        anyhow::ensure!((start..=end).contains(&before.position) && (start..=end).contains(&after.position), "Heard position outside its loop");
        (after.position-before.position).rem_euclid(end-start)
    } else {
        after.position-before.position
    })
}
fn bounded_progress(before: &integration::Status, after: &integration::Status) -> anyhow::Result<f64> {
    anyhow::ensure!(after.sampled_at > before.sampled_at, "Native receipt is not fresh");
    let elapsed=after.sampled_at.duration_since(before.sampled_at).as_secs_f64();
    let bound=elapsed*after.rate as f64+0.05;
    anyhow::ensure!(before.loop_range.is_none_or(|(start,end)|bound<end-start), "Receipt interval spans a whole loop");
    let delta=forward_delta(before,after)?;
    anyhow::ensure!(delta>=-0.025 && delta<=bound, "Native position discontinuity: before={}, after={}, forward={delta}, elapsed={elapsed}, bound={bound}",before.position,after.position);
    Ok(delta)
}
fn button(view: &Entity<Player>, w: &mut Window, cx: &mut App, id: &str) -> anyhow::Result<()> {
    draw(w, cx);
    let player = view.read(cx);
    let b = player.transport.read(cx).bounds(id)
        .or_else(|| player.track_bounds.borrow().get(id).copied())
        .ok_or_else(|| anyhow::anyhow!("Missing {id}"))?;
    anyhow::ensure!(
        b.top() >= px(0.) && b.bottom() <= w.viewport_size().height,
        "Split action outside viewport"
    );
    eprintln!("SOURCE_BUTTON {b:?}");
    click(w, cx, b.center());
    Ok(())
}
fn observed_mix(p: &Player, gain: u8, muted: bool, solo: bool) -> bool {
    observed_lane(p, "vocals", gain, muted, solo)
}

fn observed_lane(p: &Player, id: &str, gain: u8, muted: bool, solo: bool) -> bool {
    p.last_playback_status.as_ref()
        .and_then(|status| status.observed_lanes.as_array())
        .and_then(|lanes| lanes.iter().find(|lane| lane["id"] == id))
        .is_some_and(|lane| lane["gain"].as_f64().is_some_and(|value| (value - f64::from(gain) / 100.).abs() < 0.0001)
            && lane["muted"] == muted && lane["solo"] == solo)
}

fn click_mix(view: &Entity<Player>, window: &mut Window, cx: &mut App, controls: &[&str]) -> anyhow::Result<()> {
    view.read(cx).stem_scroll_handle.set_offset(point(px(0.), px(0.)));
    draw(window, cx);
    anyhow::ensure!(!view.read(cx).modal_was_open, "First Save covered the mixer");
    for control in controls {
        super::ui_custom_tracks::press(view, window, cx, control)?;
    }
    Ok(())
}

fn observed_master(p: &Player, gain: f32) -> bool {
    (p.master_volume - gain).abs() < 0.0001 && p.last_playback_status.as_ref()
        .is_some_and(|status| status.observed_master_gain == Some(0.)
            && status.accepted_master_command.is_some_and(|actual| (actual - gain).abs() < 0.0001))
}

fn key(window: &mut Window, cx: &mut App, key: &'static str) {
    let keystroke = Keystroke::parse(key).unwrap();
    window.dispatch_event(PlatformInput::KeyDown(KeyDownEvent {
        keystroke: keystroke.clone(), is_held: false, prefer_character_input: false,
    }), cx);
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), cx);
}

fn set_master(view: &Entity<Player>, window: &mut Window, cx: &mut App, at: f32) -> anyhow::Result<()> {
    button(view, window, cx, "transport-output")?;
    draw(window, cx);
    let slider = view.read(cx).transport.read(cx).bounds("transport-output-slider")
        .context("Song output slider did not mount")?;
    click(window, cx, point(slider.left() + slider.size.width * at, slider.center().y));
    Ok(())
}

fn capture_current(window: &mut Window, cx: &mut App, path: &std::path::Path) -> anyhow::Result<()> {
    draw(window, cx);
    window.render_to_image()?.save(path)?;
    Ok(())
}

pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move|cx|{
 let result:anyhow::Result<()>=async{
 std::fs::create_dir_all(&out)?;let source=PathBuf::from(std::env::var_os("SINGZ_GPUI_SOURCE_FILE").unwrap());let fake=std::env::var_os("SINGZ_GPUI_SOURCE_CONTROL").map(PathBuf::from);
 if let Ok(project) = std::fs::read_to_string(out.join("export-overlay.fixture")) {
     return crate::ui_stem_export::source_actions(handle, &view, &out, PathBuf::from(project), cx).await;
 }
 macro_rules! wait {($predicate:expr)=>{{eprintln!("SOURCE_WAIT {}",stringify!($predicate));let deadline=Instant::now()+Duration::from_secs(if fake.is_some(){25}else{240});loop{cx.background_executor().timer(Duration::from_millis(30)).await;let ready=handle.update(cx,|_,_,cx|->anyhow::Result<bool>{let p=view.read(cx);anyhow::ensure!(p.notice.is_none(),"{:?}",p.notice);Ok(($predicate)(p))})??;if ready{eprintln!("SOURCE_READY {}",stringify!($predicate));break;}if Instant::now()>=deadline {let state=handle.update(cx,|_,_,cx|{let p=view.read(cx);format!("job={:?} loading={} working={} screen={:?} status={:?} native={:?} resume={:?} pendingSeek={:?} pausedSeek={:?}",p.source_job,p.loading,p.source_working,p.screen as u8,p.source_status,p.last_playback_status,p.source_resume_probe,p.playhead.pending_seek(),p.source_seek_receipt)})?;std::fs::write(out.join("wait-timeout.txt"),&state)?;anyhow::bail!("Source state timeout: {}: {state}",stringify!($predicate));}}}};}
 macro_rules! press {($id:expr)=>{{cx.background_executor().timer(Duration::from_millis(80)).await;handle.update(cx,|_,w,cx|button(&view,w,cx,$id))??;cx.background_executor().timer(Duration::from_millis(80)).await;}};}
 macro_rules! capture {($name:expr)=>{{cx.background_executor().timer(Duration::from_millis(1200)).await;handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);w.render_to_image()?.save(out.join($name))?;Ok(())})??}};}
 macro_rules! split {($id:expr)=>{{
     // Opening a split project can immediately schedule a detected-grid Save.
     // Split is intentionally disabled while that write is in flight.
     wait!(|p: &Player| !p.save_in_flight() && p.source_publication.is_none()
         && p.beat_job.is_none() && !p.beat_auto_save && p.metronome_flight.metronome.is_none()
         && !p.metronome_flight.metronome_save_requested && !p.metronome_flight.metronome_save_waiting);
     press!("transport-split");
     handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);w.render_to_image()?.save(out.join(format!("menu-{}.png",$id)))?;Ok(())})??;
     press!($id);
 }};}
 if std::env::var("SINGZ_GPUI_SOURCE_SAVE_EXIT_TEST").as_deref() == Ok("reopen") {
     wait!(|p: &Player| p.source_working && !p.loading && p.project.as_ref().is_some_and(|s| !s.original && s.lanes.len() == 7));
     handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
         let p = view.read(cx);
         anyhow::ensure!(p.song_title.as_str() == "Recovered snapshot" && p.gain[0] == 57 && p.muted[0]
             && (p.master_volume - 0.64).abs() < 0.001
             && p.project.as_ref().unwrap().lane_specs.iter().any(|lane| lane.custom && lane.label == "Recovered backing"),
             "Recovering the interrupted first Save lost the accepted name, mix, or track label");
         Ok(())
     })??;
     std::fs::write(out.join("reopened"), b"seven retained lanes reopened")?;
     return Ok(());
 }
 if let Some(path) = std::env::var_os("SINGZ_GPUI_SOURCE_IDENTITY_REOPEN").map(PathBuf::from) {
     let song = std::env::var("SINGZ_GPUI_SOURCE_IDENTITY_SONG")?;
     let count: u64 = std::env::var("SINGZ_GPUI_SOURCE_IDENTITY_COUNT")?.parse()?;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(path.clone(), cx)))?;
     wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.dir == path)
         && p.voice_take_status()["song"].is_string());
     anyhow::ensure!(handle.update(cx, |_, _, cx| view.read(cx).voice_take_status()["song"] == song)?,
         "Restart opened the saved folder under a different take ID");
     wait!(|p: &Player| p.voice_take_status()["count"] == count
         && (count == 0 || p.voice_take_status()["ready"] == true));
     std::fs::write(out.join("voice-identity-restarted"), b"takes survived restart")?;
     return Ok(());
 }
 if std::env::var("SINGZ_GPUI_SOURCE_SAVE_VOICE_TEST").as_deref() == Ok("copy-identity") {
     let external = source.parent().context("Missing fixture root")?.join("external/Copy song").canonicalize()?;
     let library = integration::library_root();
     let destination = library.join("Copy song");
     let renamed = library.join("Renamed copy");
     let gate = PathBuf::from(std::env::var_os("SINGZ_GPUI_IMPORT_PREPARE_GATE").context("Missing Copy gate")?);
     let original = voice::song_id::stable_song_id(external.to_str().unwrap(), external.to_str());
     let plain_copy = voice::song_id::stable_song_id(destination.to_str().unwrap(), destination.to_str());
     macro_rules! open {
         ($path:expr, $id:expr, $count:expr) => {{
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project($path.clone(), cx)))?;
             wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.dir == $path)
                 && p.voice_take_status()["fake"] == true && p.voice_take_status()["song"] == $id
                 && p.voice_take_status()["count"] == $count
                 && ($count == 0 || p.voice_take_status()["ready"] == true));
         }};
     }
     macro_rules! record {
         () => {{
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
                 p.playhead.seek(0.);
                 p.seek_native(cx);
             }))?;
             wait!(|p: &Player| p.playhead.pending_seek().is_none() && p.voice_take_status()["busy"] == false);
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.toggle_voice_record(cx)))?;
             wait!(|p: &Player| p.voice_take_status()["recording"] == true);
         }};
         ($count:expr) => {{
             record!();
             cx.background_executor().timer(Duration::from_millis(120)).await;
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.toggle_voice_record(cx)))?;
             wait!(|p: &Player| p.voice_take_status()["count"] == $count && p.voice_take_status()["ready"] == true);
         }};
     }
     macro_rules! copy {
         () => {{
             super::ui_training_run::settle_whats_new(handle, &view, cx).await?;
             wait!(|p: &Player| !p.save_in_flight() && !p.beat_auto_save && p.beat_job.is_none());
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_library_import(cx)))?;
             wait!(|p: &Player| p.library_import_open);
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.start_library_import(project_import::Mode::Copy, cx)))?;
             wait!(|p: &Player| p.import_pending.is_some() && gate.with_extension("ready").is_file());
         }};
     }
     open!(external, original, 0);
     anyhow::ensure!(!audio_devices::directory().join("voice-song-map.json").exists(), "Legacy lookup wrote a voice map");
     record!(1);
     record!(2);
     std::fs::write(&gate, b"hold Copy")?;
     copy!();
     std::fs::remove_file(&gate)?;
     wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.dir == destination)
         && p.voice_take_status()["song"] == plain_copy && p.voice_take_status()["count"] == 0);
     record!(1);
     open!(external, original, 2);
     record!(3);
     open!(destination, plain_copy, 1);
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.rename_title("Renamed copy".into(), cx)))?;
     wait!(|p: &Player| !p.loading && p.rename_pending.is_none() && p.project.as_ref().is_some_and(|p| p.dir == renamed)
         && p.voice_take_status()["song"] == plain_copy && p.voice_take_status()["count"] == 1);

     open!(external, original, 3);
     record!();
     std::fs::remove_file(gate.with_extension("ready"))?;
     std::fs::write(&gate, b"hold Copy while recording into original")?;
     copy!();
     cx.background_executor().timer(Duration::from_millis(150)).await;
     anyhow::ensure!(handle.update(cx, |_, _, cx| {
         let p = view.read(cx);
         p.voice_take_status()["song"] == original && p.voice_take_status()["recording"] == true
     })?, "Copy stopped the active take before publication");
     std::fs::remove_file(&gate)?;
     wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.dir == destination)
         && p.voice_take_status()["song"].is_string() && p.voice_take_status()["count"] == 0);
     let reused = handle.update(cx, |_, _, cx| view.read(cx).voice_take_status()["song"].clone())?;
     anyhow::ensure!(reused != plain_copy && reused != original, "Copy inherited a previous take ID");
     open!(external, original, 4);
     std::fs::write(out.join("voice-copy.json"), serde_json::to_vec_pretty(&serde_json::json!({
         "original": original, "copy": plain_copy, "reused": reused,
     }))?)?;
     return Ok(());
 }
 handle.update(cx,|_,w,cx|{w.resize(size(px(1280.),px(800.)));draw(w,cx);let at=point(px(500.),px(400.));w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Entered{position:at,paths:ExternalPaths(vec![source.clone()].into())}),cx);draw(w,cx);w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Submit{position:at}),cx);})?;
 wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.project.is_some());
 let original=handle.update(cx,|_,_,cx|->anyhow::Result<PathBuf>{let p=view.read(cx);anyhow::ensure!(p.source_working&&p.project.as_ref().unwrap().original&&p.edit_seq>p.saved_seq,"Dropped source was not an unsaved original mix");Ok(p.project.as_ref().unwrap().dir.clone())})??;
 capture!("original-1280.png");
 if std::env::var_os("SINGZ_GPUI_SOURCE_SAVE_TRAINING_TEST").is_some() {
     let writer = PathBuf::from(std::env::var_os("SINGZ_GPUI_SOURCE_SAVE_PREPARE_GATE").context("Missing training Save gate")?);
     std::fs::write(&writer, b"hold first Save until exercise cue")?;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
     wait!(|p: &Player| p.source_saving && writer.with_extension("ready").is_file());
     handle.update(cx, |_, w, cx| super::ui_training_run::header_control(&view, w, cx, "training"))??;
     wait!(|p: &Player| p.screen == Screen::Training);
     handle.update(cx, |_, w, cx| {
         view.read(cx).training.clone().update(cx, |s, cx| s.practice_fixture(true, cx));
         super::ui_training_run::button(&view, w, cx, "training-start")
     })??;
     wait!(|p: &Player| p.training_last.as_ref().is_some_and(|s| s.active && Some(s.generation) == p.training_test));
     let cue = handle.update(cx, |_, _, cx| view.read(cx).training_test.unwrap())?;
     std::fs::remove_file(&writer)?;
     wait!(|p: &Player| p.source_publication.is_some() || !p.source_working);
     let deadline = Instant::now() + Duration::from_secs(8);
     loop {
         let responding = handle.update(cx, |_, _, cx| -> anyhow::Result<bool> {
             let p = view.read(cx);
             anyhow::ensure!(p.source_working && p.source_publication.is_some() && p.audio_recovery.is_none()
                 && p.training_test == Some(cue), "Publication rebound the song before training cue {cue} finished");
             let run = p.practice.as_ref().context("Publication dropped the exercise")?;
             anyhow::ensure!(run.error.is_none(), "Publication failed the exercise: {:?}", run.error);
             Ok(run.phase == training_run::Phase::Respond
                 && p.training_last.as_ref().is_some_and(|s| s.generation == cue && !s.active))
         })??;
         if responding { break; }
         anyhow::ensure!(Instant::now() < deadline, "Training cue did not finish during deferred first Save");
         cx.background_executor().timer(Duration::from_millis(25)).await;
     }
     handle.update(cx, |_, w, cx| super::ui_training_run::button(&view, w, cx, "training-run-exit"))??;
     wait!(|p: &Player| p.practice.is_none() && !p.source_working && p.source_publication.is_none()
         && p.audio_recovery.is_none() && !p.tracks_audio_failed);
     std::fs::write(out.join("training-save.json"), br#"{"cueCompleted":true,"reboundAfterExercise":true}"#)?;
     return Ok(());
 }
 if let Ok(case) = std::env::var("SINGZ_GPUI_SOURCE_SAVE_VOICE_TEST") {
     let identity = case == "identity";
     wait!(|p: &Player| p.voice_take_status()["fake"] == true && p.voice_take_status()["song"].is_string());
     if case == "stop" || identity {
         press!("take-arm");
         wait!(|p: &Player| p.voice_take_status()["armed"] == true);
     }
     press!("transport-record");
     wait!(|p: &Player| p.voice_take_status()["recording"] == true);
     let (epoch, graph, song) = handle.update(cx, |_, _, cx| {
         let p = view.read(cx);
         (p.native_epoch, p.native_graph, p.voice_take_status()["song"].clone())
     })?;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
     wait!(|p: &Player| p.deferred_publication_save_seq().is_some() && p.voice_capture_in_progress());
     anyhow::ensure!(integration::library_root().read_dir()?.filter_map(|entry| entry.ok())
         .any(|entry| entry.path().join("project.json").is_file()), "First Save did not publish while recording");
     handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
         draw(w, cx);
         let p = view.read(cx);
         anyhow::ensure!(p.voice_take_status()["recording"] == true && p.native_graph == graph && p.native_epoch == epoch
             && p.audio_recovery.is_none(), "First Save interrupted the recording graph");
         anyhow::ensure!(p.header.read(cx).save_label_for_test() == i18n::t("app.save.saved"),
             "The completed first Save was not shown as Saved during deferred rebind");
         capture_current(w, cx, &out.join("recording-after-save.png"))
     })??;
     if case == "stop" {
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.native_transport(transport::TransportEvent::Volume(0.73), cx)))?;
         handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
             draw(w, cx);
             anyhow::ensure!(view.read(cx).header.read(cx).save_label_for_test() == i18n::t("app.save.save"),
                 "A newer mix edit was shown as saved during deferred rebind");
             capture_current(w, cx, &out.join("recording-edited-after-save.png"))
         })??;
     }
     match case.as_str() {
         "quit" => {
             std::fs::write(out.join("voice-save.json"), serde_json::to_vec_pretty(&serde_json::json!({"case": case, "song": song}))?)?;
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.request_desktop_exit(desktop_actions::DesktopExit::Quit, cx)))?;
             std::future::pending::<()>().await;
         }
         "open" => {
             let next = source.with_file_name("Successor.wav");
             std::fs::copy(&source, &next)?;
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_source(next, cx)))?;
             wait!(|p: &Player| p.native_epoch > epoch && !p.loading && p.source_publication.is_none()
                 && !p.tracks_audio_failed && p.voice_take_status()["song"].is_string() && p.voice_take_status()["song"] != song);
         }
         "input-loss" => {
             wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
             let uid = "singz:fake-new-default";
             handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().unwrap()
                 .control(epoch, "test-default alternate".into()))??;
             handle.update(cx, |_, w, cx| view.update(cx, |p, cx| -> anyhow::Result<()> {
                 anyhow::ensure!(p.last_playback_status.as_ref().unwrap().output_uid != uid,
                     "The fixture must select a different output");
                 p.open_desktop_settings(w, cx);
                 anyhow::ensure!(p.screen == Screen::Settings, "Settings was unavailable during deferred rebind");
                 p.select_output(uid.into(), cx);
                 Ok(())
             }))??;
             wait!(|p: &Player| p.voice_take_status()["recording"] == true && p.deferred_publication_save_seq().is_some()
                 && p.audio_recovery.is_none() && p.last_playback_status.as_ref().is_some_and(|s| s.output_uid != uid));
             // The voice command has a voice receipt, not a playback status.
             // A generic control request would fault playback while decoding it.
             let loss = handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().unwrap()
                 .voice(voice::Request::Native(voice::protocol::Command::TestInputLoss)))??;
             let receipt = cx.background_executor().spawn(async move { loss.recv_timeout(Duration::from_secs(4)) }).await?
                 .map_err(|error| anyhow::anyhow!(error))?;
             anyhow::ensure!(matches!(receipt, voice::Response::Native(value) if value["ok"] == true),
                 "The fake voice input did not acknowledge the loss fixture");
             wait!(|p: &Player| !p.source_working && p.source_publication.is_none() && p.audio_recovery.is_none()
                 && !p.tracks_audio_failed && p.voice_take_status()["recording"] == false
                 && p.last_playback_status.as_ref().is_some_and(|s| s.output_uid == uid && s.playing && s.audible_current));
             wait!(|p: &Player| p.voice_take_status()["takeStatus"] == "partial-device-lost");
             handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                 let p = view.read(cx);
                 let take = p.voice_take_status();
                 let duration = take["takeDuration"].as_f64().context("Missing partial take duration")?;
                 let clock = format!("{}:{:04.1}", (duration / 60.) as u64, duration % 60.);
                 let expected = i18n::tv("player.voice.errDeviceLost", &[("time", clock)]);
                 let message = p.voice_retry_message(cx).context("Missing microphone loss message and Retry")?;
                 anyhow::ensure!(message == expected,
                     "A partial take must show the localized microphone loss message: {message}");
                 let log = p.diagnostics.as_ref().context("Missing diagnostic log")?.snapshot();
                 anyhow::ensure!(log.entries.iter().any(|entry| entry.source == "voice" && entry.line == "Voice take: device-lost"),
                     "Input loss was not logged");
                 std::fs::write(out.join("input-loss-status.json"), serde_json::to_vec_pretty(&serde_json::json!({"message":message,"duration":duration}))?)?;
                 view.update(cx, |p, cx| p.toggle_desktop_settings(w, cx));
                 anyhow::ensure!(view.read(cx).screen == Screen::Player, "Settings still covers the Voice strip");
                 capture_current(w, cx, &out.join("input-loss.png"))
             })??;
         }
         _ => {
             press!("transport-record");
             wait!(|p: &Player| !p.source_working && p.audio_recovery.is_none() && !p.tracks_audio_failed
                 && p.voice_take_status()["ready"] == true && p.voice_take_status()["count"] == 1);
             // The saved-project toast contains the temporary fixture path.
             cx.background_executor().timer(Duration::from_secs(6)).await;
             handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
                 let p = view.read(cx);
                 let take = p.voice_take_status();
                 anyhow::ensure!(take["song"] == song && take["recording"] == false && take["armed"] == true
                     && p.project.as_ref().unwrap().dir != original && p.native_epoch == epoch,
                     "The rebound song lost the completed take or its armed input: {take}");
                 capture_current(w, cx, &out.join("complete-take-after-rebind.png"))
             })??;
             if !identity {
                 press!("transport-play");
                 wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current
                     && s.lane_ids.iter().any(|id| id == voice::TAKE_LANE)));
             }
         }
     }
     if identity {
         macro_rules! probe {
             () => {{
                 let reply = handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().unwrap()
                     .probe_owned_audio(epoch))??;
                 cx.background_executor().spawn(async move { reply.recv_timeout(Duration::from_secs(8)) }).await?
             }};
         }
         let saved = handle.update(cx, |_, _, cx| view.read(cx).project.as_ref().unwrap().dir.clone())?;
         let prior = probe!().map_err(anyhow::Error::msg)?;
         handle.update(cx, |_, _, cx| view.read(cx).backend.as_ref().unwrap().fail_owned_audio(epoch))??;
         wait!(|p: &Player| p.native_epoch == epoch && p.tracks_audio_failed);
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.retry_output(cx)))?;
         let deadline = Instant::now() + Duration::from_secs(10);
         loop {
             if probe!().is_ok_and(|new| new.helper_pid != prior.helper_pid) { break; }
             anyhow::ensure!(Instant::now() < deadline, "The killed helper was not replaced in the same epoch");
             cx.background_executor().timer(Duration::from_millis(30)).await;
         }
         wait!(|p: &Player| p.native_epoch == epoch && p.audio_recovery.is_none() && !p.tracks_audio_failed
             && p.voice_take_status()["song"] == song && p.voice_take_status()["ready"] == true);
         if handle.update(cx, |_, _, cx| view.read(cx).voice_take_status()["armed"] == true)? {
             press!("take-arm");
             wait!(|p: &Player| p.voice_take_status()["armed"] == false);
         }
         press!("transport-record");
         wait!(|p: &Player| p.voice_take_status()["recording"] == true);
         press!("transport-record");
         wait!(|p: &Player| p.voice_take_status()["count"] == 2 && p.voice_take_status()["ready"] == true);

         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(saved.clone(), cx)))?;
         wait!(|p: &Player| p.native_epoch != epoch && !p.loading && p.project.as_ref().is_some_and(|p| p.dir == saved)
             && p.voice_take_status()["song"] == song && p.voice_take_status()["count"] == 2
             && p.voice_take_status()["ready"] == true);
         split!("split-combined");
         wait!(|p: &Player| p.source_job.is_none() && !p.loading && p.source_working
             && p.project.as_ref().is_some_and(|p| !p.original && p.lanes.len() == 7)
             && p.voice_take_status()["song"] == song && p.voice_take_status()["count"] == 2
             && p.voice_take_status()["ready"] == true && !p.source_blocks_except_rate()
             && p.voice_take_status()["busy"] == false && p.voice_take_status()["error"].is_null());
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.toggle_voice_record(cx)))?;
         wait!(|p: &Player| p.voice_take_status()["recording"] == true);
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.toggle_voice_record(cx)))?;
         wait!(|p: &Player| p.voice_take_status()["count"] == 3 && p.voice_take_status()["ready"] == true);
         wait!(|p: &Player| p.beat_job.is_none() && !p.beat_auto_save && !p.save_in_flight());
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
         wait!(|p: &Player| !p.source_working && p.audio_recovery.is_none() && !p.tracks_audio_failed
             && p.project.as_ref().is_some_and(|p| p.dir == saved) && p.voice_take_status()["song"] == song
             && p.voice_take_status()["count"] == 3 && p.voice_take_status()["ready"] == true);

         for name in ["Open rename one", "Open rename two"] {
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.rename_title(name.into(), cx)))?;
             wait!(|p: &Player| !p.loading && p.rename_pending.is_none() && p.song_title.as_str() == name
                 && p.voice_take_status()["song"] == song && p.voice_take_status()["count"] == 3);
         }
         let before_closed = handle.update(cx, |_, _, cx| view.read(cx).project.as_ref().unwrap().dir.clone())?;
         let root = before_closed.parent().context("Missing fixture library")?.to_owned();
         // Reuse the pre-rename folder with a genuinely different project.
         std::fs::create_dir(&saved)?;
         std::fs::copy(&source, saved.join("song.wav"))?;
         std::fs::write(saved.join("project.json"), br#"{"version":1,"name":"Reused path","songFile":"song.wav"}"#)?;
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(saved.clone(), cx)))?;
         wait!(|p: &Player| !p.loading && p.song_title.as_str() == "Reused path"
             && p.voice_take_status()["song"].is_string() && p.voice_take_status()["song"] != song
             && p.voice_take_status()["count"] == 0);
         let closed = cx.background_executor().spawn(async move {
             let (_, expected) = project_store::read(&before_closed, "project.json")?;
             std::fs::create_dir(root.join("Occupied"))?;
             anyhow::ensure!(project_rename::rename(&before_closed, &expected, "Occupied", None).is_err()
                 && before_closed.join("project.json").is_file(), "Failed rename moved the project");
             let mut path = before_closed;
             for name in ["Closed rename one", "Closed rename two"] {
                 let (_, expected) = project_store::read(&path, "project.json")?;
                 path = project_rename::rename(&path, &expected, name, None)?.dir;
             }
             Ok::<_, anyhow::Error>(path)
         }).await?;
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_project(closed.clone(), cx)))?;
         wait!(|p: &Player| !p.loading && p.project.as_ref().is_some_and(|p| p.dir == closed)
             && p.voice_take_status()["song"] == song && p.voice_take_status()["count"] == 3
             && p.voice_take_status()["ready"] == true);
         std::fs::write(out.join("voice-identity.json"), serde_json::to_vec_pretty(&serde_json::json!({
             "directory": closed.file_name().and_then(|name| name.to_str()),
             "helperReplaced": true, "splitUsesOriginalTakeOwner": true,
             "openRenames": 2, "closedRenames": 2, "reusedPathIsolated": true,
         }))?)?;
     }
     std::fs::write(out.join("voice-save.json"), serde_json::to_vec_pretty(&serde_json::json!({"case": case, "song": song}))?)?;
     return Ok(());
 }
 if let Some(gate) = std::env::var_os("SINGZ_GPUI_SOURCE_REBIND_GATE").map(PathBuf::from) {
     for intent in ["pause", "catalog", "space"] {
         if intent != "pause" {
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.open_source(source.clone(), cx)))?;
             wait!(|p: &Player| p.source_job.is_none() && !p.loading && p.source_working);
         }
         if intent != "space" {
             handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.native_command("play".into(), cx)))?;
             wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
         }
         let ready = gate.with_extension("ready");
         if ready.exists() { std::fs::remove_file(&ready)?; }
         std::fs::write(&gate, b"hold native rebind")?;
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
         wait!(|p: &Player| p.audio_recovery.is_some() && ready.is_file());
         let prior = handle.update(cx, |_, _, cx| view.read(cx).transport_flight.native_play.serial())?;
         match intent {
             "pause" => press!("transport-play"),
             "catalog" => {
                 let toggle = |view: &Entity<Player>, cx: &mut App| {
                     view.read(cx).header.clone().update(cx, |_, cx| cx.emit(header::HeaderEvent::Catalog));
                 };
                 handle.update(cx, |_, _, cx| toggle(&view, cx))?;
                 wait!(|p: &Player| p.screen == Screen::Library);
                 handle.update(cx, |_, _, cx| toggle(&view, cx))?;
                 wait!(|p: &Player| p.screen == Screen::Player);
             }
             _ => handle.update(cx, |_, w, cx| {
                 view.update(cx, |p, cx| p.focus_handle.focus(w, cx));
                 key(w, cx, "space");
             })?,
         }
         let queued = handle.update(cx, |_, w, cx| -> anyhow::Result<_> {
             let p = view.read(cx);
             let serial = p.transport_flight.native_play.serial();
             anyhow::ensure!(serial > prior && p.publication_play_intent() == Some(intent == "space"),
                 "{intent} did not supersede playback while rebinding (serial {prior} → {serial}, requested {:?})",
                 p.publication_play_intent());
             capture_current(w, cx, &out.join(format!("rebind-{intent}.png")))?;
             Ok(serial)
         })??;
         std::fs::remove_file(&gate)?;
         wait!(|p: &Player| !p.tracks_audio_failed && p.audio_recovery.is_none() && !p.source_working
             && p.last_playback_status.as_ref().is_some_and(|s| s.playing == (intent == "space")));
         let serial = handle.update(cx, |_, _, cx| view.read(cx).transport_flight.native_play.serial())?;
         anyhow::ensure!((intent == "space" && serial > queued) || (intent != "space" && serial == queued),
             "A displaced playback intent ran after {intent}");
     }
     std::fs::write(out.join("rebind-test.json"), br#"{"pauseWins":true,"catalogPauseWins":true,"spacePlayWins":true}"#)?;
     return Ok(());
 }
 if let Ok(case) = std::env::var("SINGZ_GPUI_SOURCE_SAVE_EXIT_TEST") {
     let gate = if matches!(case.as_str(), "hanging-quit" | "late-quit") { "SINGZ_GPUI_SOURCE_SAVE_STAGING_GATE" }
         else { "SINGZ_GPUI_SOURCE_SAVE_PREPARE_GATE" };
     let mut writer = PathBuf::from(std::env::var_os(gate).context("Missing exit writer gate")?);
     let mut ready = writer.with_extension("ready");
     if case == "late-quit" {
         ready = writer.with_extension("publish-ready");
         writer.set_extension("publish");
     }
     let mut working = original.clone();
     let reader = PathBuf::from(std::env::var_os("SINGZ_GPUI_PUBLICATION_READ_GATE").context("Missing exit reader gate")?);
     if case == "hanging-quit" {
         split!("split-combined");
         wait!(|p: &Player| p.source_working && !p.loading && p.source_job.is_none()
             && p.project.as_ref().is_some_and(|s| !s.original && s.lanes.len() == 7));
         working = handle.update(cx, |_, w, cx| view.update(cx, |p, cx| -> anyhow::Result<PathBuf> {
             p.rename_title("Recovered snapshot".into(), cx);
             p.native_transport(transport::TransportEvent::Volume(0.64), cx);
             p.set_lane_mix(0, 57, true, false, cx);
             let project = p.project.as_ref().unwrap();
             let custom = project.lane_specs.iter().find(|lane| lane.custom).context("Missing split backing lane")?.slot;
             let path = project.dir.clone();
             p.begin_track_name(custom, w, cx);
             p.track_name_input.update(cx, |input, cx| input.set_value("Recovered backing", w, cx));
             p.commit_track_name(cx);
             Ok(path)
         }))??;
     }
     std::fs::write(&writer, b"hold exit fixture save")?;
     if case == "complete" { std::fs::write(&reader, b"hold exit fixture read")?; }
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
     wait!(|p: &Player| p.source_saving && ready.is_file());
     if case == "hanging-quit" {
         anyhow::ensure!(std::fs::read_dir(integration::library_root())?.filter_map(|entry| entry.ok())
             .any(|entry| entry.file_name().to_string_lossy().starts_with(".native-import-")
                 && entry.path().join("stems/vocals.wav").is_file()), "The held Save did not reach copied staging");
     }
     handle.update(cx, |_, w, cx| view.update(cx, |p, cx| -> anyhow::Result<()> {
         let prior = p.update_snapshot.replace(updater_host::Snapshot {
             view: updater_host::View::Ready { version: "fixture".into() }, beta: false, rolled_back: None, revision: 1,
         });
         p.activate_update(cx);
         anyhow::ensure!(p.notice.as_ref().is_some_and(|notice| notice.contains(&i18n::t("app.save.saving")))
             && p.desktop_exit.is_none() && p.source_saving, "Update activation did not refuse while the writer was held");
         p.notice = None;
         p.update_snapshot = prior;
         let exit = if case == "hanging" { desktop_actions::DesktopExit::Close(w.window_handle()) }
             else { desktop_actions::DesktopExit::Quit };
         p.request_desktop_exit(exit, cx);
         anyhow::ensure!(p.exit_after_save.is_some() && p.desktop_exit.is_none() && p.backend.is_some(),
             "Window exit retired the audio owner before Save could finish");
         Ok(())
     }))??;
     std::fs::write(out.join("result.json"), serde_json::to_vec_pretty(&serde_json::json!({
         "case": case, "updateRefused": true, "exitDeferred": true,
     }))?)?;
     if case == "complete" {
         std::fs::remove_file(&writer)?;
         wait!(|p: &Player| p.source_publication.is_some() && reader.with_extension("ready").is_file());
         handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
             let p = view.read(cx);
             anyhow::ensure!(p.exit_after_save.is_some() && p.desktop_exit.is_none(), "Quit overtook publication adoption");
             std::fs::write(out.join("read-held"), b"quit deferred through read")?;
             Ok(())
         })??;
         std::fs::remove_file(&reader)?;
     }
     if case == "late-quit" {
         wait!(|_: &Player| working.join(".singz-native-source-interrupted-save").is_file());
         // Exercise the writer-owned cleanup even when the window can no
         // longer adopt the receipt from its source job.
         handle.update(cx, |_, _, cx| view.update(cx, |p, _| {
             p.source_job = None;
             p.source_saving = false;
         }))?;
         std::fs::remove_file(&writer)?;
     }
     if case == "hanging" {
         // Closing the last window may leave a desktop app alive for reopen.
         // Quit the test process only after its requested window is gone.
         let deadline = Instant::now() + Duration::from_secs(7);
         while handle.update(cx, |_, _, _| ()).is_ok() {
             anyhow::ensure!(Instant::now() < deadline, "Close did not retire the window after the Save deadline");
             cx.background_executor().timer(Duration::from_millis(25)).await;
         }
         std::fs::write(out.join("close-complete"), b"window retired")?;
         return Ok(());
     }
     // The Quit variant must leave through the queued application action.
     std::future::pending::<()>().await;
 }
 if std::env::var_os("SINGZ_GPUI_SOURCE_PHASE_PARITY_TEST").is_some() {
  let control=fake.as_ref().context("Phase parity requires the explicit fault-injection fixture")?;
  let gate=PathBuf::from(std::env::var_os("SINGZ_GPUI_SPLIT_LOAD_GATE").context("Missing owned split load gate")?);
  // Recreate the initial cold-header state; readiness must be delivered by the
  // current discovery while its actual inference process is still held.
  handle.update(cx,|_,_,cx|view.read(cx).header.clone().update(cx,|h,cx|h.set_engine(false,cx)))?;
  std::fs::write(control,"hold")?;
  split!("split-combined");
  wait!(|p:&Player|p.source_job.is_some()&&p.source_status.busy&&p.source_status.percent>1.&&p.source_status.ready);
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.source_status.busy&&p.header.read(cx).engine_ready(),"Header remained stale until inference completion");Ok(())})??;
  capture!("ready-during-inference-1280.png");
  handle.update(cx,|_,w,cx|button(&view,w,cx,"split-cancel"))??;
  // The transport delivers its emitted click after the window update returns.
  handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);let p=view.read(cx);anyhow::ensure!(p.source_job.is_some()&&p.source_cancelling==p.source_job,"Cancel prematurely removed its owned request");anyhow::ensure!(p.transport.read(cx).bounds("split-progress").is_some()&&p.transport.read(cx).bounds("split-cancel").is_none(),"Cancelling pill or disabled cancellation admission missing");w.render_to_image()?.save(out.join("cancelling-before-retirement-1280.png"))?;Ok(())})??;
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading);
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{anyhow::ensure!(view.read(cx).project.as_ref().unwrap().dir==original,"Inference cancellation adopted its private result");Ok(())})??;

  std::fs::write(control,"fail-vocals")?;
  split!("split-combined");
  let deadline=Instant::now()+Duration::from_secs(25);
  loop {cx.background_executor().timer(Duration::from_millis(30)).await;if handle.update(cx,|_,_,cx|view.read(cx).notice.is_some())?{break;}anyhow::ensure!(Instant::now()<deadline,"Vocal failure was not delivered");}
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);let project=p.project.as_ref().context("Vocal failure discarded accepted stems")?;anyhow::ensure!(!project.original&&project.lanes.len()==6&&p.source_working&&p.edit_seq>p.saved_seq&&p.source_job.is_none()&&!p.loading,"Combined failure did not retain the six accepted dirty lanes");Ok(())})??;
  capture!("vocal-failure-retains-six-1280.png");
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.notice=None;cx.notify();}))?;
  // Combined is offered for originals only. Navigate through a fresh real file
  // drop before testing its independent stage-two cancellation path.
  let fresh=source.with_file_name("Combined cancellation original.wav");std::fs::copy(&source,&fresh)?;
  handle.update(cx,|_,w,cx|{let at=point(px(500.),px(350.));w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Entered{position:at,paths:ExternalPaths(vec![fresh.clone()].into())}),cx);draw(w,cx);w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Submit{position:at}),cx);})?;
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.project.as_ref().is_some_and(|project|project.original&&project.name=="Combined cancellation original"));
  std::fs::write(control,"hold-vocals")?;
  split!("split-combined");
  wait!(|p:&Player|p.source_split==Some(source_jobs::Mode::Vocals)&&p.source_status.busy&&p.source_status.percent>1.&&p.project.as_ref().is_some_and(|project|!project.original&&project.lanes.len()==6));
  let accepted=handle.update(cx,|_,_,cx|view.read(cx).project.as_ref().unwrap().dir.clone())?;
  capture!("accepted-stems-before-vocal-cancel-1280.png");
  press!("split-cancel");
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading);
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.project.as_ref().unwrap().dir==accepted&&p.project.as_ref().unwrap().lanes.len()==6&&p.source_working&&p.edit_seq>p.saved_seq,"Vocal cancellation rolled back the accepted stem stage");Ok(())})??;

  std::fs::write(control,"good")?;
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.native_transport(transport::TransportEvent::Volume(0.63),cx);p.playhead.seek(0.35);p.seek_native(cx);}))?;
  wait!(|p:&Player|p.playhead.pending_seek().is_none());
  std::fs::write(&gate,b"hold")?;
  let _=std::fs::remove_file(gate.with_extension("ready"));
  split!("split-stems");
  wait!(|p:&Player|p.loading&&p.source_split_loading()&&gate.with_extension("ready").exists());
  let rejected_epoch=handle.update(cx,|_,_,cx|view.read(cx).native_epoch)?;
  handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);let p=view.read(cx);anyhow::ensure!(!p.modal_was_open&&p.transport.read(cx).bounds("split-cancel").is_some(),"Split loading is hidden behind a blocking opening modal");Ok(())})??;
  capture!("loading-stems-inline-1280.png");
  handle.update(cx,|_,w,_|w.resize(size(px(1060.),px(640.))))?;
  capture!("loading-stems-inline-1060.png");
  press!("split-cancel");
  wait!(|p:&Player|!p.loading&&!p.source_split_loading()&&p.playhead.pending_seek().is_none());
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.native_epoch!=rejected_epoch&&p.project.as_ref().unwrap().dir==accepted&&p.project.as_ref().unwrap().lanes.len()==6&&p.source_working&&p.edit_seq>p.saved_seq&&(p.master_volume-0.63).abs()<0.001,"Loading cancellation lost original identity/mix/dirty state");Ok(())})??;
  std::fs::remove_file(&gate)?;
  capture!("loading-cancel-restored-six-1060.png");

  // A candidate that becomes invalid after inspection must restore the same
  // accepted project instead of applying the ordinary failed-new-Open clearing rule.
  std::fs::write(&gate,b"hold")?;let _=std::fs::remove_file(gate.with_extension("ready"));
  split!("split-stems");
  wait!(|p:&Player|p.loading&&p.source_split_loading()&&gate.with_extension("ready").exists());
  let invalid=handle.update(cx,|_,_,cx|->anyhow::Result<PathBuf>{let stems=view.read(cx).source_status.result.as_ref().unwrap().path.join("stems");["vocals.flac","vocals.wav"].into_iter().map(|name|stems.join(name)).find(|path|path.exists()).context("Candidate vocal lane missing")})??;
  std::fs::write(&invalid,b"invalid candidate after validation")?;std::fs::remove_file(&gate)?;
  let deadline=Instant::now()+Duration::from_secs(25);
  loop {cx.background_executor().timer(Duration::from_millis(30)).await;let done=handle.update(cx,|_,_,cx|{let p=view.read(cx);!p.loading&&!p.source_split_loading()&&p.notice.is_some()})?;if done {break;}anyhow::ensure!(Instant::now()<deadline,"Failed split loading did not settle its original rollback");}
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.project.as_ref().is_some_and(|project|project.dir==accepted&&project.lanes.len()==6)&&p.source_working&&p.edit_seq>p.saved_seq&&(p.master_volume-0.63).abs()<0.001,"Failed candidate load discarded accepted project or mix");Ok(())})??;
  capture!("loading-error-preserves-six-1060.png");
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.notice=None;cx.notify();}))?;

  std::fs::write(&gate,b"hold")?;let _=std::fs::remove_file(gate.with_extension("ready"));
  split!("split-stems");
  wait!(|p:&Player|p.loading&&p.source_split_loading()&&gate.with_extension("ready").exists());
  let (disowned_epoch,disowned_handoff)=handle.update(cx,|_,_,cx|{let p=view.read(cx);(p.native_epoch,p.source_split_handoff.clone())})?;
  let newer=source.with_file_name("Newer navigation.wav");std::fs::copy(&source,&newer)?;
  handle.update(cx,|_,w,cx|{let at=point(px(500.),px(350.));w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Entered{position:at,paths:ExternalPaths(vec![newer.clone()].into())}),cx);draw(w,cx);w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Submit{position:at}),cx);})?;
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.project.as_ref().is_some_and(|project|project.original&&project.name=="Newer navigation"));
  std::fs::remove_file(&gate)?;
  cx.background_executor().timer(Duration::from_millis(200)).await;
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.native_epoch!=disowned_epoch&&p.source_split_handoff.is_none()&&p.source_combined_next.is_none()&&p.project.as_ref().unwrap().original&&p.project.as_ref().unwrap().name=="Newer navigation"&&p.notice.is_none(),"A late disowned split load overwrote newer navigation");Ok(())})??;
  // Opening a library song keeps the older song's split state; it must not hold back this song's export.
  handle.update(cx,|_,_,cx|view.update(cx,|p,_|->anyhow::Result<()>{
   p.source_split_handoff=disowned_handoff;p.source_combined_next=Some((disowned_epoch,0));
   let ready=p.stem_export_sources_ready();
   p.source_split_handoff=None;p.source_combined_next=None;
   anyhow::ensure!(ready,"Another song's split state blocked the export");Ok(())
  }))??;
  capture!("newer-open-rejects-old-split-1060.png");
  handle.update(cx,|_,w,cx|ui_custom_tracks::press(&view,w,cx,"export"))??;
  let (export_session, original) = handle.update(cx,|_,_,cx| {
   let p = view.read(cx);
   (p.stem_export_session, p.project.as_ref().unwrap().dir.clone())
  })?;
  for fail in [false, true] {
   std::fs::write(&gate,b"hold")?;
   let _ = std::fs::remove_file(gate.with_extension("ready"));
   handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.split_source(source_jobs::Mode::Stems,cx)))?;
   wait!(|p:&Player|p.loading&&p.source_split_loading()&&gate.with_extension("ready").exists());
   if fail {
    let invalid = handle.update(cx,|_,_,cx|->anyhow::Result<PathBuf>{
     let stems = view.read(cx).source_status.result.as_ref().unwrap().path.join("stems");
     ["vocals.flac","vocals.wav"].into_iter().map(|name|stems.join(name)).find(|path|path.exists()).context("Candidate vocal lane missing")
    })??;
    std::fs::write(invalid,b"invalid candidate after validation")?;
    std::fs::remove_file(&gate)?;
    let deadline = Instant::now()+Duration::from_secs(25);
    loop {
     cx.background_executor().timer(Duration::from_millis(30)).await;
     let settled = handle.update(cx,|_,_,cx| {
      let p = view.read(cx);
      !p.loading && !p.source_split_loading() && p.notice.is_some()
     })?;
     if settled { break; }
     anyhow::ensure!(Instant::now()<deadline,"Failed split did not restore the song under the export card");
    }
   } else {
    handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.cancel_source(cx)))?;
    wait!(|p:&Player|!p.loading&&!p.source_split_loading());
   }
   handle.update(cx,|_,_,cx|view.update(cx,|p,cx|->anyhow::Result<()>{
    anyhow::ensure!(p.stem_export_open && p.stem_export_session == export_session
     && p.project.as_ref().is_some_and(|song|song.dir == original)
     && p.stem_export_lanes == p.project.as_ref().unwrap().lane_specs,
     "Split rollback closed or reset the export card (load failure: {fail})");
    p.notice = None;
    cx.notify();
    Ok(())
   }))??;
   if !fail { std::fs::remove_file(&gate)?; }
  }
  std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"phaseParity":true,"readinessDuringInference":true,"cancelUntilRetirement":true,"vocalFailureKeepsAcceptedStems":true,"vocalCancelKeepsAcceptedStems":true,"loadingCancelRestoresOriginal":true,"loadingErrorPreservesOriginal":true,"newerOpenRejectsLateHandoff":true,"exportSurvivesSplitRollback":true,"hidden":true,"muted":true,"realModels":false}))?)?;
  return Ok(());
 }
 press!("transport-split");
 handle.update(cx,|_,w,cx|->anyhow::Result<()>{w.dispatch_event(PlatformInput::KeyDown(KeyDownEvent{keystroke:Keystroke::parse("escape").unwrap(),is_held:false,prefer_character_input:false}),cx);anyhow::ensure!(view.read(cx).screen==Screen::Player&&!view.read(cx).transport.read(cx).has_popover(),"Escape did not dismiss the split menu");Ok(())})??;
 press!("transport-split");
 handle.update(cx,|_,w,cx|->anyhow::Result<()>{click(w,cx,point(px(500.),px(400.)));anyhow::ensure!(!view.read(cx).transport.read(cx).has_popover(),"Outside click did not dismiss the split menu");Ok(())})??;

 if let Some(control)=&fake {
  std::fs::write(control,"slow")?;split!("split-combined");wait!(|p:&Player|p.source_job.is_some()&&p.source_status.percent>1.);
  handle.update(cx,|_,_,cx|view.read(cx).transport.clone().update(cx,|t,cx|{t.progress_phase=Some(0.);cx.notify();}))?;
  capture!("splitting-cancellable-1280.png");
  press!("transport-play");wait!(|p:&Player|p.playing);press!("transport-play");wait!(|p:&Player|!p.playing);
  handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);let p=view.read(cx);let b=p.transport.read(cx).bounds("split-progress").ok_or_else(||anyhow::anyhow!("Inline progress absent"))?;anyhow::ensure!(b.top()>w.viewport_size().height-px(100.),"Split progress is not in the footer");anyhow::ensure!(!p.source_blocks_player(),"Split still blocks player");Ok(())})??;
  handle.update(cx,|_,w,cx|{w.resize(size(px(1060.),px(640.)));view.read(cx).transport.clone().update(cx,|t,cx|{t.progress_phase=Some(0.25);cx.notify();});})?;
  capture!("splitting-cancellable-1060.png");
  handle.update(cx,|_,w,_|{w.resize(size(px(1280.),px(800.)));})?;
  capture!("splitting-shimmer-1280.png");handle.update(cx,|_,w,cx|->anyhow::Result<()>{draw(w,cx);button(&view,w,cx,"split-cancel")?;Ok(())})??;
  cx.background_executor().timer(Duration::from_millis(300)).await;
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.source_job.is_none()&&p.project.as_ref().unwrap().dir==original&&p.project.as_ref().unwrap().original,"Cancelled split replaced the current song");Ok(())})??;
  std::fs::write(control,"missing")?;split!("split-combined");let deadline=Instant::now()+Duration::from_secs(20);
  loop{cx.background_executor().timer(Duration::from_millis(30)).await;if handle.update(cx,|_,_,cx|view.read(cx).notice.is_some())?{break;}anyhow::ensure!(Instant::now()<deadline,"Missing-stem failure not reported");}
  capture!("missing-stem-error-1280.png");handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{assert!(p.project.as_ref().unwrap().original);p.notice=None;cx.notify();}))?;std::fs::write(control,"good")?;
 }
 if let Some(control)=&fake {std::fs::write(control,"hold")?;}
 split!("split-combined");
 if let Some(control)=&fake {
  wait!(|p:&Player|p.source_job.is_some()&&p.source_status.percent>1.);
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.native_transport(transport::TransportEvent::Volume(0.65),cx);p.native_transport(transport::TransportEvent::Tempo(0.8),cx);p.native_transport(transport::TransportEvent::Transpose(2),cx);p.playhead.seek(0.4);p.seek_native(cx);p.native_transport(transport::TransportEvent::Loop,cx);}))?;
  press!("transport-play");wait!(|p:&Player|p.playing);
  handle.update(cx,|_,_,cx|view.read(cx).header.clone().update(cx,|_,cx|cx.emit(header::HeaderEvent::Settings)))?;
  wait!(|p:&Player|p.screen==Screen::Settings);
  std::fs::write(control,"good")?;
 }
 wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.project.as_ref().is_some_and(|s|!s.original&&s.lanes.len()==7));
 if fake.is_some() {
  // Prove the paused seek and first actual Play before the 1.2-second capture
  // delay can put this short fixture on either side of a legitimate loop wrap.
  wait!(|p:&Player|p.playing&&p.playhead.pending_seek().is_none()&&p.source_seek_receipt.is_some()&&p.last_playback_status.as_ref().is_some_and(|s|s.playing&&s.audible_current&&s.rate==0.8&&s.transpose==2&&p.source_resume_probe.as_ref().is_some_and(|probe|probe.epoch==p.native_epoch&&s.seek_count>=probe.expected_seek_count)));
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{
    let p=view.read(cx);let probe=p.source_resume_probe.as_ref().context("Missing owned split resume intent")?;
    let paused=p.source_seek_receipt.as_ref().context("Missing paused native seek receipt")?;
    let status=p.last_playback_status.as_ref().context("Missing native split resume receipt")?;
    let delta=bounded_progress(paused,status);
    std::fs::write(out.join("split-handoff-receipt.json"),serde_json::to_vec_pretty(&serde_json::json!({
        "epoch":p.native_epoch,"requestedPosition":probe.position,
        "requestElapsedSeconds":status.sampled_at.saturating_duration_since(probe.at).as_secs_f64(),
        "pausedPosition":paused.position,"pausedPlaying":paused.playing,"pausedSeekCount":paused.seek_count,
        "pausedGraph":paused.graph_generation,"pausedRate":paused.rate,"pausedTranspose":paused.transpose,
        "actualPosition":status.position,"elapsedSincePausedSeconds":status.sampled_at.saturating_duration_since(paused.sampled_at).as_secs_f64(),
        "heardForwardDelta":delta.as_ref().ok(),"progressError":delta.as_ref().err().map(ToString::to_string),
        "loopCountDiagnosticOnly":status.loop_count,"initialLoopCountDiagnosticOnly":probe.initial_loop_count,
        "seekCount":status.seek_count,"expectedSeekCount":probe.expected_seek_count,
        "rate":status.rate,"transpose":status.transpose,"loopRange":status.loop_range,"playing":status.playing,
        "audibleCurrent":status.audible_current,"pendingSeek":p.playhead.pending_seek(),"nativeGraph":status.graph_generation,
    }))?)?;
    anyhow::ensure!(!paused.playing&&!paused.counting_in&&paused.seek_count>=probe.expected_seek_count&&(paused.position-probe.position).abs()<=0.025,"Paused source seek did not retain requested position");
    anyhow::ensure!(paused.graph_generation==status.graph_generation&&paused.seek_count==status.seek_count,"Play used a different native graph or seek");
    anyhow::ensure!(paused.rate==0.8&&paused.transpose==2&&paused.loop_range==status.loop_range&&p.looping&&p.master_volume==0.65&&p.tempo==0.8&&p.transpose==2,"Split handoff lost accepted mix");
    delta?;
    anyhow::ensure!(p.screen==Screen::Settings&&p.previous_screen==Screen::Player,"Split completion dismissed settings");
    Ok(())
  })??;
  capture!("split-kept-settings-1280.png");
  handle.update(cx,|_,_,cx|view.read(cx).header.clone().update(cx,|_,cx|cx.emit(header::HeaderEvent::Settings)))?;
  wait!(|p:&Player|p.screen==Screen::Player);
  let first=handle.update(cx,|_,_,cx|view.read(cx).last_playback_status.clone().context("Missing resumed status"))??;
  wait!(|p:&Player|p.last_playback_status.as_ref().is_some_and(|s|s.playing&&s.audible_current&&s.sampled_at>first.sampled_at&&bounded_progress(&first,s).is_ok_and(|delta|delta>0.05)));
  press!("transport-play");wait!(|p:&Player|!p.playing);
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.native_transport(transport::TransportEvent::Volume(1.),cx);p.native_transport(transport::TransportEvent::Tempo(1.),cx);p.native_transport(transport::TransportEvent::Transpose(0),cx);p.native_transport(transport::TransportEvent::Loop,cx);p.playhead.seek(0.);p.seek_native(cx);}))?;
 }

 handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.source_working&&p.source_target.is_none()&&p.project.as_ref().unwrap().raw["settings"]["leadVocalSeparated"]==true,"Seven-lane result lost its working-copy identity");Ok(())})??;
 capture!("seven-lanes-top-1280.png");
 handle.update(cx,|_,w,cx|{view.read(cx).stem_scroll_handle.set_offset(point(px(0.),px(-1500.)));w.refresh();})?;
 capture!("backing-lane-1280.png");
 handle.update(cx,|_,w,cx|{w.resize(size(px(1060.),px(640.)));view.update(cx,|p,cx|{p.muted[6]=true;p.gain[6]=42;p.sync_lane(6,cx);});})?;
 cx.background_executor().timer(Duration::from_millis(150)).await;
 handle.update(cx,|_,w,cx|{w.dispatch_event(PlatformInput::Scroll(ScrollEvent{position:point(px(700.),px(350.)),delta:ScrollDelta::Pixels(point(px(0.),px(-500.))),..Default::default()}),cx);})?;
 capture!("backing-lane-1060.png");
 if let (Some(writer), Some(reader)) = (
     std::env::var_os("SINGZ_GPUI_SOURCE_SAVE_PREPARE_GATE").map(PathBuf::from),
     std::env::var_os("SINGZ_GPUI_PUBLICATION_READ_GATE").map(PathBuf::from),
 ) {
     let library = integration::library_root();
     std::fs::create_dir_all(&library)?;
     let parked = library.with_extension("before-save");
     let (working, original_gain, original_mute, original_solo, save_seq) = handle.update(cx, |_, _, cx| {
         let p = view.read(cx);
         (p.project.as_ref().unwrap().dir.clone(), p.gain[0], p.muted[0], p.solo[0], p.edit_seq)
     })?;
     let working_metadata = std::fs::read(working.join("project.json"))?;
     std::fs::rename(&library, &parked)?;
     std::fs::write(&library, b"cannot publish into a file")?;
     std::fs::write(&writer, b"hold failed publication")?;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
     wait!(|p: &Player| p.source_saving && writer.with_extension("ready").is_file());
     handle.update(cx, |_, w, cx| click_mix(&view, w, cx, &["mute-0"]))??;
     wait!(|p: &Player| p.edit_seq == save_seq + 1 && observed_mix(p, original_gain, !original_mute, original_solo));
     std::fs::remove_file(&writer)?;
     let deadline = Instant::now() + Duration::from_secs(8);
     loop {
         cx.background_executor().timer(Duration::from_millis(25)).await;
         if handle.update(cx, |_, _, cx| view.read(cx).notice.is_some())? { break; }
         anyhow::ensure!(Instant::now() < deadline, "First Save failure did not arrive");
     }
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| -> anyhow::Result<()> {
         anyhow::ensure!(p.source_working && p.source_job.is_none() && p.source_publication.is_none()
             && p.muted[0] != original_mute && p.edit_seq == save_seq + 1
             && observed_mix(p, original_gain, !original_mute, original_solo), "Failed Save lost the live mixer edit");
         p.notice = None;
         cx.notify();
         Ok(())
     }))??;
     anyhow::ensure!(std::fs::read(&library)? == b"cannot publish into a file"
         && std::fs::read(working.join("project.json"))? == working_metadata, "Failed Save changed project files");
     std::fs::remove_file(&library)?;
     std::fs::rename(&parked, &library)?;
     let spare_source = source.with_file_name("Publication spare.wav");
     std::fs::copy(&source, &spare_source)?;
     let renamed_id = "custom-backing-vocals";
     let renamed_label = "Typed during publication";
     let spare_id = tracks::new_custom(spare_source.clone(), &[])?.id;
     let added_id = tracks::new_custom(source.clone(), &[])?.id;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.add_custom_tracks(vec![spare_source], cx)))?;
     wait!(|p: &Player| p.tracks_flight.tracks_pending.is_none()
         && p.project.as_ref().unwrap().lane_specs.iter().any(|lane| lane.id == spare_id));
     std::fs::remove_file(writer.with_extension("ready"))?;
     std::fs::write(&writer, b"hold first Save writer")?;
     std::fs::write(&reader, b"hold first Save adoption")?;
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| { p.native_command("play".into(), cx); }))?;
     wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
     let (save_snapshot_seq, play_serial) = handle.update(cx, |_, w, cx| view.update(cx, |p, cx| -> anyhow::Result<_> {
         let custom = p.project.as_ref().unwrap().lane_specs.iter().find(|lane| lane.custom).context("Missing backing lane")?.slot;
         p.begin_track_name(custom, w, cx);
         p.track_name_input.update(cx, |input, cx| input.set_value("Typed before Save", w, cx));
         let (seq, serial) = (p.edit_seq + 1, p.transport_flight.native_play.serial());
         p.save_project(cx);
         anyhow::ensure!(p.track_rename.is_none() && p.source_save_seq == seq,
             "Save took its snapshot before committing the typed lane name");
         Ok((seq, serial))
     }))??;
     wait!(|p: &Player| p.source_saving && writer.with_extension("ready").is_file());
     handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
         let p = view.read(cx);
         anyhow::ensure!(p.playing && p.transport_flight.native_play.serial() == play_serial,
             "First Save paused playback before the rebind");
         Ok(())
     })??;
     let (initial_master, drums_gain, drums_mute, drums_solo, initial_loop, initial_rate, initial_pitch) =
         handle.update(cx, |_, _, cx| { let p = view.read(cx);
             (p.master_volume, p.gain[1], p.muted[1], p.solo[1], p.looping, p.tempo, p.transpose)
         })?;
     handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
         view.update(cx, |p, cx| { p.focus_handle.focus(w, cx); });
         capture_current(w, cx, &out.join("first-save-writer.png"))?;
         button(&view, w, cx, "transport-split")?;
         anyhow::ensure!(!view.read(cx).transport.read(cx).has_popover(), "Split opened during first Save");
         key(w, cx, "space");
         Ok(())
     })??;
     wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| !s.playing) && p.transport_flight.native_play.is_none());
     handle.update(cx, |_, w, cx| key(w, cx, "space"))?;
     wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
     let before_restart = handle.update(cx, |_, _, cx| view.read(cx).last_playback_status.as_ref().unwrap().seek_count)?;
     press!("transport-restart");
     wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.seek_count > before_restart));
     press!("transport-loop");
     wait!(|p: &Player| p.looping != initial_loop && !p.region_busy());
     press!("transport-tempo-up");
     wait!(|p: &Player| !p.rate_busy() && p.tempo > initial_rate);
     press!("transport-transpose-up");
     wait!(|p: &Player| !p.rate_busy() && p.transpose == initial_pitch + 1);
     press!("transport-karaoke");
     wait!(|p: &Player| p.karaoke);
     press!("transport-karaoke");
     wait!(|p: &Player| !p.karaoke);
     press!("transport-met");
     handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
         draw(w, cx);
         let p = view.read(cx);
         anyhow::ensure!(p.metronome_open, "Metronome did not open while first Save was held");
         let b = p.metronome_ui.read(cx).bounds.borrow().get("met-count-1").copied()
             .context("Metronome count-in control did not mount")?;
         click(w, cx, b.center());
         Ok(())
     })??;
     wait!(|p: &Player| p.metronome.count_in_bars == 1 && p.metronome_flight.metronome.is_none());
     handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
     let before_writer_mix = handle.update(cx, |_, _, cx| view.read(cx).edit_seq)?;
     handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
         click_mix(&view, w, cx, &["mute-1", "solo-1"])?;
         view.read(cx).stem_scroll_handle.set_offset(point(px(0.), px(0.)));
         draw(w, cx);
         let lane = view.read(cx).track_bounds.borrow().get("gain-0").copied().context("Vocal level not mounted")?;
         click(w, cx, point(lane.left() + lane.size.width * 0.3, lane.center().y));
         set_master(&view, w, cx, 0.68)
     })??;
     let (writer_gain, writer_master) = handle.update(cx, |_, _, cx| { let p = view.read(cx); (p.gain[0], p.master_volume) })?;
     anyhow::ensure!(writer_gain != original_gain && writer_master != initial_master, "Writer mixer controls did not move");
     wait!(|p: &Player| p.source_saving && p.edit_seq == before_writer_mix + 4
         && observed_mix(p, writer_gain, !original_mute, original_solo)
         && observed_lane(p, "drums", drums_gain, !drums_mute, !drums_solo) && observed_master(p, writer_master));
     handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
     std::fs::remove_file(&writer)?;
     wait!(|p: &Player| p.source_publication.is_some() && reader.with_extension("ready").is_file());
     let published = handle.update(cx, |_, _, cx| view.read(cx).source_publication_path().map(|path| path.to_path_buf()))?
         .context("Missing first Save publication path")?;
     let published_metadata = std::fs::read(published.join("project.json"))?;
     let backing_file = published.join("stems/custom-backing-vocals.wav");
     let spare_file = published.join("stems").join(format!("{spare_id}.wav"));
     let added_file = published.join("stems").join(format!("{added_id}.wav"));
     let backing_audio = std::fs::read(&backing_file)?;
     let spare_audio = std::fs::read(&spare_file)?;
     let (before_reader_mix, before, queued) = handle.update(cx, |_, w, cx| view.update(cx, |p, cx| -> anyhow::Result<_> {
         let project = p.project.as_ref().unwrap();
         let before = project.lane_specs.clone();
         let name = p.song_title.clone();
         let custom = before.iter().find(|lane| lane.id == renamed_id).context("Missing backing lane")?.slot;
         let spare = before.iter().find(|lane| lane.id == spare_id).context("Missing removable lane")?.slot;
         p.add_custom_tracks(vec![source.clone()], cx);
         anyhow::ensure!(p.tracks_flight.tracks_pending.is_none(), "Add dispatched during publication read");
         p.remove_custom_track(spare, cx);
         anyhow::ensure!(p.tracks_flight.tracks_pending.is_none(), "Remove dispatched during publication read");
         p.begin_track_name(custom, w, cx);
         anyhow::ensure!(p.track_rename.is_some(), "Lane rename did not open during publication read");
         p.track_name_input.update(cx, |input, cx| input.set_value(renamed_label, w, cx));
         p.commit_track_name(cx);
         anyhow::ensure!(p.tracks_flight.tracks_pending.is_none() && p.lane_label(custom).as_str() == renamed_label,
             "Lane rename dispatched during publication read or did not preview its label");
         use save_edits_host::TrackEdit;
         let edits: Vec<_> = p.save_edits.tracks.iter().collect();
         anyhow::ensure!(matches!(edits.as_slice(), [TrackEdit::Add(paths), TrackEdit::Remove(removed), TrackEdit::Rename { id, name, .. }]
             if paths.as_slice() == std::slice::from_ref(&source) && removed == &spare_id && id == renamed_id && name == renamed_label),
             "Publication did not queue Add, Remove and Rename in order");
         let queued = edits.len();
         p.rename_title("Blocked publication rename".into(), cx);
         anyhow::ensure!(p.rename_pending.is_none() && p.song_title == name && p.project.as_ref().unwrap().lane_specs == before,
             "Project rename or lane structure changed during publication read");
         Ok((p.edit_seq, before, queued))
     }))??;
     handle.update(cx, |_, w, cx| -> anyhow::Result<()> {
         click_mix(&view, w, cx, &["mute-0", "solo-0", "gain-0"])?;
         set_master(&view, w, cx, 0.78)
     })??;
     let (gain, master) = handle.update(cx, |_, _, cx| { let p = view.read(cx); (p.gain[0], p.master_volume) })?;
     anyhow::ensure!(gain != writer_gain && master != writer_master, "Reader mixer controls did not move");
     wait!(|p: &Player| p.source_publication.is_some() && p.edit_seq == before_reader_mix + 4
         && observed_mix(p, gain, original_mute, !original_solo) && observed_master(p, master));
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| -> anyhow::Result<()> {
         let serial = p.beat_job_serial + 1;
         p.beat_job_serial = serial;
         p.beat_job = Some((serial, p.beat_mutation, false));
         p.stage_detected_beat(beat_analysis::Output {
             epoch: p.native_epoch, revision: serial, grid: Some(beat::Beats::constant(137., 0., p.duration, 4)?),
             warnings: Vec::new(), used_ml: false,
         });
         // Mark the current detector grid replaceable, like a missing grid on a loose song.
         p.beats = None;
         p.flush_beat_detection(cx);
         Ok(())
     }))??;
     wait!(|p: &Player| p.metronome_flight.metronome.is_none() && p.beats.as_ref().is_some_and(|grid| grid.bpm == 137.));
     let reader_edit_seq = handle.update(cx, |_, _, cx| view.read(cx).edit_seq)?;
     anyhow::ensure!(reader_edit_seq == before_reader_mix + 5, "The grid was not an unsaved edit");
     handle.update(cx, |_, w, cx| capture_current(w, cx, &out.join("first-save-reader-output.png")))??;
     handle.update(cx, |_, w, cx| key(w, cx, "escape"))?;
     if !handle.update(cx, |_, _, cx| view.read(cx).playing)? {
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| { p.playhead.seek(0.); p.seek_native(cx); }))?;
         wait!(|p: &Player| p.playhead.pending_seek().is_none());
         handle.update(cx, |_, _, cx| view.update(cx, |p, cx| { p.native_command_with_origin("play-flat".into(), false, cx); }))?;
     }
     wait!(|p: &Player| p.source_publication.is_some() && p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
     handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
         let p = view.read(cx);
         anyhow::ensure!(p.tracks_flight.tracks_pending.is_none() && p.save_edits.tracks.len() == queued
             && p.project.as_ref().unwrap().lane_specs == before, "Queued edits crossed the read gate");
         Ok(())
     })??;
     std::fs::remove_file(&reader)?;
     wait!(|p: &Player| !p.source_working && p.source_publication.is_none() && p.audio_recovery.is_none()
         && !p.tracks_audio_failed && observed_mix(p, gain, original_mute, !original_solo)
         && observed_lane(p, "drums", drums_gain, !drums_mute, !drums_solo) && observed_master(p, master));
     wait!(|p: &Player| !p.has_save_edits() && p.tracks_flight.tracks_pending.is_none());
     wait!(|p: &Player| p.last_playback_status.as_ref().is_some_and(|s| s.playing && s.audible_current));
     press!("transport-play");
     wait!(|p: &Player| !p.playing);
     let reader_edit_seq = reader_edit_seq + queued as u64;
     let added_slot = handle.update(cx, |_, w, cx| -> anyhow::Result<_> {
         draw(w, cx);
         let p = view.read(cx);
         let lanes = p.project.as_ref().unwrap().custom_tracks();
         anyhow::ensure!(p.edit_seq == reader_edit_seq && p.header.read(cx).shows_unsaved_dot(),
             "Queued track edits did not each apply once and leave an unsaved change");
         anyhow::ensure!(lanes.len() == 2 && lanes.iter().any(|lane| lane.id == renamed_id && lane.label == renamed_label)
             && lanes.iter().all(|lane| lane.id != spare_id), "Publication replay lost the rename or removal");
         Ok(lanes.iter().find(|lane| lane.id == added_id).context("Publication replay lost the Add")?.slot)
     })??;
     let (saved, gap) = handle.update(cx, |_, _, cx| -> anyhow::Result<_> {
         let p = view.read(cx);
         anyhow::ensure!(p.saved_seq == save_snapshot_seq && p.edit_seq == reader_edit_seq && !p.beat_auto_save,
             "An arriving beat grid cleared newer mix edits after first Save");
         let gap = p.source_rebind_gap.and_then(|(_, gap)| gap).context("No native playback receipt after the rebind")?;
         Ok((p.project.as_ref().unwrap().dir.clone(), gap))
     })??;
     let metadata = || -> anyhow::Result<serde_json::Value> {
         Ok(serde_json::from_slice(&std::fs::read(saved.join("project.json"))?)?)
     };
     let snapshot = metadata()?;
     anyhow::ensure!(saved == published && std::fs::read(saved.join("project.json"))? == published_metadata
         && std::fs::read(&backing_file)? == backing_audio && std::fs::read(&spare_file)? == spare_audio
         && !added_file.exists(), "Replaying the track edits changed the first publication on disk");
     anyhow::ensure!(snapshot["settings"]["beat"]["bpm"] != 137., "Detected beat grid rewrote the first Save snapshot");
     anyhow::ensure!(snapshot["settings"]["custom"].as_array().is_some_and(|lanes|
         lanes.iter().any(|lane| lane["label"] == "Typed before Save")), "First Save lost the pending lane name");
     let track = &snapshot["settings"]["tracks"]["vocals"];
     anyhow::ensure!(track["muted"] == !original_mute && track["solo"] == original_solo
         && track["volume"].as_f64().is_some_and(|value| (value - f64::from(original_gain) / 100.).abs() < 0.0001),
         "First Save did not publish its captured mixer state");
     anyhow::ensure!(snapshot["settings"]["masterVolume"].as_f64().is_some_and(|value| (value - f64::from(initial_master)).abs() < 0.0001),
         "First Save altered its captured master gain");
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.save_project(cx)))?;
     wait!(|p: &Player| !p.saving && p.saved_seq == p.edit_seq && observed_mix(p, gain, original_mute, !original_solo));
     let final_mix = metadata()?;
     let saved_custom = final_mix["settings"]["custom"].as_array().context("Second Save has no custom tracks")?;
     anyhow::ensure!(saved_custom.len() == 2
         && saved_custom.iter().any(|lane| lane["id"] == renamed_id && lane["label"] == renamed_label)
         && saved_custom.iter().any(|lane| lane["id"] == added_id)
         && std::fs::read(&backing_file)? == backing_audio && !spare_file.exists()
         && std::fs::read(&added_file)? == std::fs::read(&source)?,
         "Second Save did not persist the queued track edits and only their intended audio changes");
     anyhow::ensure!(final_mix["settings"]["beat"]["bpm"] == 137., "Explicit second Save lost the accepted beat grid");
     let track = &final_mix["settings"]["tracks"]["vocals"];
     anyhow::ensure!(track["muted"] == original_mute && track["solo"] == !original_solo
         && track["volume"].as_f64().is_some_and(|value| (value - f64::from(gain) / 100.).abs() < 0.0001),
         "Second Save lost a mixer edit");
     let drums = &final_mix["settings"]["tracks"]["drums"];
     anyhow::ensure!(drums["muted"] == !drums_mute && drums["solo"] == !drums_solo
         && final_mix["settings"]["masterVolume"].as_f64().is_some_and(|value| (value - f64::from(master)).abs() < 0.0001),
         "Second Save lost the master output or drum mix");
     anyhow::ensure!(final_mix["settings"]["metronome"]["countInBars"] == 1
         && final_mix["settings"]["transpose"] == initial_pitch + 1
         && final_mix["settings"]["tempo"].as_f64().is_some_and(|rate| rate > f64::from(initial_rate))
         && final_mix["settings"]["loop"].as_bool().unwrap_or(false) != initial_loop,
         "Publication lost a transport edit");
     std::fs::write(out.join("first-save-mixer.json"), serde_json::to_vec_pretty(&serde_json::json!({
         "failedSaveRetainedMixerAndFiles": true, "editsReachedHelperDuringWriter": true,
         "editsReachedHelperDuringAdoption": true, "firstSaveSequence": save_snapshot_seq,
         "finalEditSequence": reader_edit_seq, "publicationStructuralEditsRefused": 1,
         "publicationTrackEditsQueued": queued,
         "typedLaneNameSaved": true, "beatAndLiveMixerWaitedForSecondSave": true,
         "playedThroughWriterAndReader": true, "rebindToAudibleReceiptMs": gap.as_secs_f64() * 1000.,
         "writerMaster": writer_master, "readerMaster": master, "secondSaveMaster": final_mix["settings"]["masterVolume"], "publishedSnapshot": snapshot["settings"]["tracks"]["vocals"],
         "secondSave": track
     }))?)?;
     // Return to the seven-lane fixture for the remaining source journey.
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| p.remove_custom_track(added_slot, cx)))?;
     wait!(|p: &Player| p.tracks_flight.tracks_pending.is_none()
         && p.project.as_ref().unwrap().custom_tracks().len() == 1);
     handle.update(cx, |_, _, cx| view.update(cx, |p, cx| {
         let mut met = p.metronome.clone();
         met.count_in_bars = 0;
         p.apply_metronome(met, p.beats.clone(), cx);
     }))?;
     wait!(|p: &Player| p.metronome.count_in_bars == 0 && p.metronome_flight.metronome.is_none());
 }
 handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.save_project(cx)))?;
 wait!(|p:&Player|p.source_job.is_none()&&!p.saving&&!p.loading&&!p.source_working&&!p.tracks_audio_failed&&p.audio_recovery.is_none()&&p.source_publication.is_none()&&p.project.as_ref().is_some_and(|s|s.lanes.len()==7));
 let mut saved=handle.update(cx,|_,_,cx|->anyhow::Result<PathBuf>{let p=view.read(cx);let project=p.project.as_ref().unwrap();anyhow::ensure!(project.dir.starts_with(integration::library_root().canonicalize()?)&&p.muted[6]&&p.gain[6]==42&&p.edit_seq==p.saved_seq,"Save did not publish/reopen the seventh-lane mix");Ok(project.dir.clone())})??;
 capture!("saved-seven-lanes-1060.png");
 handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.native_transport(transport::TransportEvent::Play,cx)))?;wait!(|p:&Player|p.playing);cx.background_executor().timer(Duration::from_millis(120)).await;handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.native_transport(transport::TransportEvent::Play,cx)))?;wait!(|p:&Player|!p.playing);
 if let Some(legacy)=std::env::var_os("SINGZ_GPUI_SOURCE_LEGACY_PROJECT") {
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(legacy.into(),cx)))?;
  wait!(|p:&Player|!p.loading&&p.project.as_ref().is_some_and(|s|s.lanes.len()==6&&s.lanes[0].1.extension().is_some_and(|e|e=="flac")));
  split!("split-vocals");
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.source_working&&p.project.as_ref().is_some_and(|s|s.lanes.len()==7));
  capture!("legacy-flac-backing-1060.png");
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.save_project(cx)))?;
  wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&!p.source_working&&!p.tracks_audio_failed&&p.audio_recovery.is_none()&&p.source_publication.is_none());
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{anyhow::ensure!(view.read(cx).project.as_ref().unwrap().raw["foreignLegacy"]=="preserve","Backing-only save discarded metadata");Ok(())})??;
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(saved.clone(),cx)))?;
  wait!(|p:&Player|!p.loading&&p.project.as_ref().is_some_and(|s|s.dir==saved));
 }
 if let Some(control)=&fake {
  let saved_audio:Vec<_>=integration::STEMS.iter().flat_map(|stem|["wav","flac"].map(move |ext|format!("stems/{stem}.{ext}"))).filter_map(|name|std::fs::read(saved.join(&name)).ok().map(|bytes|(name,bytes))).collect();
  std::fs::write(control,"changed")?;
  split!("split-stems");wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.source_working);
  let metadata=saved.join("project.json");let mut raw:serde_json::Value=serde_json::from_slice(&std::fs::read(&metadata)?)?;raw["externalNote"]=serde_json::json!("keep me");std::fs::write(&metadata,serde_json::to_vec_pretty(&raw)?)?;
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.save_project(cx)))?;let deadline=Instant::now()+Duration::from_secs(20);
  loop{cx.background_executor().timer(Duration::from_millis(30)).await;if handle.update(cx,|_,_,cx|view.read(cx).notice.is_some())?{break;}anyhow::ensure!(Instant::now()<deadline,"Conflicting Save was not refused");}
  handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.source_working&&p.notice.as_ref().unwrap().contains("changed during splitting"),"Unexpected conflict outcome: {:?}",p.notice);Ok(())})??;
  for (name,bytes) in &saved_audio {anyhow::ensure!(std::fs::read(saved.join(name))?==*bytes,"Conflicting Save replaced original audio: {name}");}
  std::fs::write(saved.join("notes.txt"),b"unrelated file")?;
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(saved.clone(),cx)))?;wait!(|p:&Player|!p.loading&&!p.source_working);
  split!("split-stems");wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&p.source_working);
  wait!(|p: &Player| !p.rate_busy() && !p.region_busy() && p.beat_job.is_none()
      && p.metronome_flight.metronome.is_none() && p.carry_flight.carry.is_none()
      && !p.metronome_flight.metronome_save_requested && !p.metronome_flight.metronome_save_waiting
      && !p.transport_flight.counting_in && !p.tracks_audio_failed);
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.rename_title("Renamed split result".into(),cx)))?;
  wait!(|p:&Player|!p.loading&&p.rename_pending.is_none()&&p.source_working&&p.song_title.as_str()=="Renamed split result");
  saved=handle.update(cx,|_,_,cx|->anyhow::Result<PathBuf>{let p=view.read(cx);let target=p.source_target.as_ref().ok_or_else(||anyhow::anyhow!("Rename lost working-copy destination"))?;anyhow::ensure!(target.dir.file_name().unwrap()=="Renamed split result"&&p.project.as_ref().unwrap().dir!=target.dir,"Rename replaced unsaved split with saved audio");Ok(target.dir.clone())})??;
  handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.save_project(cx)))?;wait!(|p:&Player|p.source_job.is_none()&&!p.loading&&!p.source_working&&!p.tracks_audio_failed&&p.audio_recovery.is_none()&&p.source_publication.is_none());
  anyhow::ensure!(std::fs::read(saved.join("notes.txt"))?==b"unrelated file","Split save removed unrelated files");let raw:serde_json::Value=serde_json::from_slice(&std::fs::read(saved.join("project.json"))?)?;anyhow::ensure!(raw["externalNote"]=="keep me","Split save removed foreign metadata");
  std::fs::write(control,"slow")?;split!("split-stems");wait!(|p:&Player|p.source_job.is_some()&&p.source_status.percent>1.);
 }
 std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"nativeFileDrop":true,"unsavedOriginal":true,"splitSevenLanes":true,"leadBacking":true,"saveOnlyPublishesOnRequest":true,"seventhLaneMixRestored":true,"nativePlayback":true,"inlineSplitPlayback":fake.is_some(),"splitHandoffRestored":fake.is_some(),"workingSplitRename":fake.is_some(),"settingsRetainedOnSplit":fake.is_some(),"savedProject":saved,"faultCases":fake.is_some(),"realModels":fake.is_none(),"hidden":true,"muted":true}))?)?;Ok(())
 }.await;
 match result{Ok(())=>{eprintln!("NATIVE_SOURCE passed");let _=cx.update(|cx|cx.quit());},Err(e)=>{eprintln!("NATIVE_SOURCE failed: {e:#}");let _=cx.update(|cx|cx.quit());}}
}).detach();
}
