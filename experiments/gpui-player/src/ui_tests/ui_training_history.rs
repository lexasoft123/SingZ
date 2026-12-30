//! Restart/readback of real completed native sessions through the product UI.
use super::ui_training_run::{button, click, draw};
use super::*;
use std::{path::PathBuf, time::Duration};

fn key(window: &mut Window, cx: &mut App, name: &'static str) {
    let keystroke = Keystroke::parse(name).unwrap();
    window.dispatch_keystroke(keystroke.clone(), cx);
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke }), cx);
}

async fn unreadable_profile_case(
    handle: AnyWindowHandle,
    view: &Entity<Player>,
    out: &std::path::Path,
    case: &str,
    cx: &mut AsyncApp,
) -> anyhow::Result<()> {
    let profile = audio_devices::directory();
    handle.update(cx, |_, window, cx| click(window, cx, point(px(295.), px(26.))))?;
    handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
        draw(window, cx);
        let player = view.read(cx);
        let store = player.training_store.as_ref().unwrap().snapshot();
        let screen = player.training.read(cx);
        anyhow::ensure!(player.screen == Screen::Training);
        if matches!(case, "controls" | "controls-retry") {
            anyhow::ensure!(store.available() && store.controls_error.is_some(), "{store:?}");
            anyhow::ensure!(screen.profile().1 == training_store::Controls::default(), "Invalid controls were not replaced in memory by defaults");
            anyhow::ensure!(screen.bounds("training-save-retry").is_some(), "Missing controls warning banner");
            anyhow::ensure!(
                screen.history_banner_message() == Some(crate::i18n::t("app.training.unavailableBody")),
                "Unreadable controls should show the read warning before any edits",
            );
            window.render_to_image()?.save(out.join("controls-warning.png"))?;
            button(view, window, cx, "training-exercise-0")?;
            button(view, window, cx, "training-task-2")?;
            if case == "controls-retry" {
                anyhow::ensure!(
                    view.read(cx).training.read(cx).history_banner_message()
                        == Some(crate::i18n::t("app.training.unavailableBody")),
                    "Changing exercise preferences alone should leave the controls read warning",
                );
                button(view, window, cx, "training-volume-plus")?;
                draw(window, cx);
                let screen = view.read(cx).training.read(cx);
                anyhow::ensure!(screen.profile().1.volume == 0.65 + 0.1,
                    "Volume did not change while the controls file was unreadable");
                window.render_to_image()?.save(out.join("controls-unsaved.png"))?;
                let expected = crate::i18n::tv(
                    "app.training.saveError",
                    &[("error", store.controls_error.clone().unwrap())],
                );
                let message = screen.history_banner_message();
                anyhow::ensure!(message.as_deref() == Some(expected.as_str()),
                    "Edited controls did not warn that the changes were unsaved: {message:?}");
            }
            button(view, window, cx, "training-start")?;
            return Ok(());
        }
        anyhow::ensure!(!store.available() && player.practice.is_none(), "Unreadable {case} did not block training");
        let state = screen.keyboard_state(window, cx);
        anyhow::ensure!(state["focusOrder"] == serde_json::json!(["training-save-retry"]), "Unavailable page exposed a practice control: {state}");
        anyhow::ensure!(screen.focused_control(window).is_none(), "Retry already has focus before Tab");
        key(window, cx, "tab");
        draw(window, cx);
        anyhow::ensure!(view.read(cx).training.read(cx).focused_control(window).as_deref() == Some("training-save-retry"), "Tab did not reach unavailable Retry");
        window.render_to_image()?.save(out.join("retry-focused.png"))?;
        if case == "preferences" {
            let path = profile.join("training-preferences.json");
            anyhow::ensure!(std::fs::read(&path)? == b"{");
            std::fs::write(path, std::fs::read(out.join("repair.json"))?)?;
        } else {
            let path = profile.join("training-receipts").join(format!("{}.json", "0".repeat(64)));
            anyhow::ensure!(std::fs::read(&path)? == b"{");
            std::fs::remove_file(path)?;
        }
        key(window, cx, "enter");
        Ok(())
    })??;
    if matches!(case, "controls" | "controls-retry") {
        handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
            anyhow::ensure!(view.read(cx).practice.is_some(), "Invalid controls prevented Start");
            anyhow::ensure!(std::fs::read(profile.join("training-controls.json"))? == b"{", "Start overwrote the unreadable file");
            Ok(())
        })??;
        if case == "controls-retry" {
            let path = profile.join("training-controls.json");
            let repair = std::fs::read(out.join("repair.json"))?;
            let mut expected: training_store::Controls = serde_json::from_slice(&repair)?;
            expected.volume = 0.65 + 0.1;
            std::fs::write(&path, repair)?;
            handle.update(cx, |_, window, cx| button(view, window, cx, "training-save-retry"))??;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let ready = handle.update(cx, |_, _, cx| -> anyhow::Result<bool> {
                    let player = view.read(cx);
                    let store = player.training_store.as_ref().unwrap().snapshot();
                    if store.controls_error.is_some() || player.training_store_revision != store.revision { return Ok(false); }
                    let run = player.practice.as_ref().unwrap();
                    anyhow::ensure!((run.sound, run.volume, run.tolerance) == (0, expected.volume, 10.),
                        "Retry changed the active exercise settings");
                    let controls = player.training.read(cx).profile().1;
                    anyhow::ensure!(controls == expected, "Repaired controls were not restored alongside the pre-repair edit: {controls:?}");
                    let saved: training_store::Controls = serde_json::from_slice(&std::fs::read(&path)?)?;
                    Ok(saved == expected)
                })??;
                if ready { break; }
                anyhow::ensure!(Instant::now() < deadline, "The pre-repair change was not saved over the repaired controls");
                cx.background_executor().timer(Duration::from_millis(20)).await;
            }
            handle.update(cx, |_, window, cx| button(view, window, cx, "training-run-exit"))??;
            handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                button(view, window, cx, "training-exercise-0")?;
                button(view, window, cx, "training-volume-plus")
            })??;
            expected.volume += 0.1;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let saved: training_store::Controls = serde_json::from_slice(&std::fs::read(&path)?)?;
                if saved == expected { break; }
                anyhow::ensure!(Instant::now() < deadline, "Post-Retry edit replaced repaired controls: {saved:?}");
                cx.background_executor().timer(Duration::from_millis(20)).await;
            }
            handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                draw(window, cx);
                window.render_to_image()?.save(out.join("controls-repaired.png"))?;
                Ok(())
            })??;
        }
    } else {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            cx.background_executor().timer(Duration::from_millis(20)).await;
            let restored = handle.update(cx, |_, window, cx| -> anyhow::Result<bool> {
                draw(window, cx);
                let player = view.read(cx);
                let store = player.training_store.as_ref().unwrap().snapshot();
                let state = player.training.read(cx).keyboard_state(window, cx);
                if store.available() && state["focusOrder"].as_array().is_some_and(|ids| ids.iter().any(|id| id == "training-exercise-0")) {
                    anyhow::ensure!(store.receipts.len() == 2 && player.practice.is_none());
                    window.render_to_image()?.save(out.join("retry-recovered.png"))?;
                    Ok(true)
                } else {
                    Ok(false)
                }
            })??;
            if restored { break; }
            anyhow::ensure!(Instant::now() < deadline, "Enter on Retry did not restore {case}");
        }
    }
    Ok(())
}

pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move|cx|{
        let result:anyhow::Result<()>=async{
            std::fs::create_dir_all(&out)?;
            let deadline=Instant::now()+Duration::from_secs(8);
            loop{cx.background_executor().timer(Duration::from_millis(20)).await;let ready=handle.update(cx,|_,_,cx|view.read(cx).training_store_revision>0)?;if ready{break;}anyhow::ensure!(Instant::now()<deadline,"Saved training profile did not load");}
            if let Ok(case) = std::env::var("SINGZ_GPUI_TRAINING_HISTORY_CASE") {
                return unreadable_profile_case(handle, &view, &out, &case, cx).await;
            }
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{
                let p=view.read(cx);let snapshot=p.training_store.as_ref().unwrap().snapshot();anyhow::ensure!(snapshot.error().is_none(),"{:?}",snapshot.error());
                anyhow::ensure!(snapshot.aggregate.sessions==2&&snapshot.aggregate.attempts==2&&snapshot.receipts.len()==2,"Completion receipt missing/duplicated or partial guided session counted: {:?}",snapshot.aggregate);
                let (profile,controls)=p.training.read(cx).profile();anyhow::ensure!(profile.exercise==training_domain::Kind::Interval&&profile.length==1&&profile.range.low_midi==57&&profile.range.high_midi==59&&profile.direction==training_domain::DirectionChoice::Ascending,"Saved setup not restored: {profile:?}");
                let expected_sound=if std::env::var_os("SINGZ_GPUI_EXPECT_PROGRAM").is_some(){2}else{0};
                anyhow::ensure!(controls.sound==expected_sound&&controls.tolerance==1,"Saved controls not restored");
                if expected_sound==2 {anyhow::ensure!((controls.volume-0.8).abs()<0.00001,"Final-frame preferences were not flushed on Quit");}
                if std::env::var_os("SINGZ_GPUI_EXPECT_PROGRAM").is_some(){anyhow::ensure!(controls.program.as_ref().is_some_and(|p|p.level==0),"Selected program did not survive second restart");}
                anyhow::ensure!(snapshot.receipts.iter().all(|r|!r.qualifies_day()),"Short/identify exercise earned a day");
                click(window,cx,point(px(295.),px(26.)));Ok(())
            })??;
            cx.background_executor().timer(Duration::from_millis(80)).await;
            handle.update(cx,|_,window,cx|button(&view,window,cx,"training-progress"))??;
            cx.background_executor().timer(Duration::from_millis(80)).await;
            for (width,height) in [(1280.,800.),(1060.,640.)]{
                handle.update(cx,|_,window,_|window.resize(size(px(width),px(height))))?;
                cx.background_executor().timer(Duration::from_millis(80)).await;
                handle.update(cx,|_,window,cx|->anyhow::Result<()>{draw(window,cx);anyhow::ensure!(window.viewport_size()==size(px(width),px(height))&&view.read(cx).training.read(cx).snapshot().0==training::Route::Progress,"Progress viewport/route mismatch");window.render_to_image()?.save(out.join(format!("progress-filled-{}.png",width as u32)))?;
                    window.dispatch_event(PlatformInput::Scroll(ScrollEvent {position:point(px(900.),px(450.)),delta:ScrollDelta::Pixels(point(px(0.),px(-3000.))),..Default::default()}),cx);draw(window,cx);window.render_to_image()?.save(out.join(format!("progress-bottom-{}.png",width as u32)))?;
                    window.dispatch_event(PlatformInput::Scroll(ScrollEvent {position:point(px(900.),px(450.)),delta:ScrollDelta::Pixels(point(px(0.),px(3000.))),..Default::default()}),cx);draw(window,cx);Ok(())})??;
            }
            let inject_error=std::env::var_os("SINGZ_GPUI_EXPECT_PROGRAM").is_none();
            let prefs_path=PathBuf::from(std::env::var_os("SINGZ_GPUI_CONFIG_DIR").unwrap()).join("training-preferences.json");
            if inject_error {std::fs::write(&prefs_path,b"{malformed external settings")?;}
            handle.update(cx,|_,window,cx|button(&view,window,cx,"training-level-0"))??;
            if inject_error {
                let deadline=Instant::now()+Duration::from_secs(5);
                loop {
                    cx.background_executor().timer(Duration::from_millis(20)).await;
                    let ready = handle.update(cx, |_, window, cx| {
                        draw(window, cx);
                        let player = view.read(cx);
                        player.training_store.as_ref().unwrap().snapshot().preference_error.is_some()
                            && player.training.read(cx).bounds("training-save-retry").is_some()
                    })?;
                    if ready { break; }
                    anyhow::ensure!(Instant::now() < deadline, "Corrupt profile did not surface a save error and Retry");
                }
                anyhow::ensure!(std::fs::read(&prefs_path)?==b"{malformed external settings","Malformed existing profile was overwritten");
                handle.update(cx,|_,window,cx|->anyhow::Result<()>{draw(window,cx);window.render_to_image()?.save(out.join("progress-save-error-1060.png"))?;let preferences=view.read(cx).training.read(cx).profile().0;std::fs::write(&prefs_path,serde_json::to_vec(&serde_json::json!({"formatVersion":1,"preferences":preferences}))?)?;button(&view,window,cx,"training-save-retry")})??;
            }
            let deadline=Instant::now()+Duration::from_secs(5);
            loop{cx.background_executor().timer(Duration::from_millis(20)).await;let ready=handle.update(cx,|_,_,cx|view.read(cx).training_store.as_ref().unwrap().snapshot().controls.program.as_ref().is_some_and(|p|p.level==0)&&view.read(cx).training_store.as_ref().unwrap().snapshot().error().is_none())?;if ready{break;}anyhow::ensure!(Instant::now()<deadline,"Program choice did not persist");}
            // No timer/yield before Quit: the normal 16ms poll cannot enqueue
            // this last-frame edit. The app's shutdown hook must flush it.
            if inject_error {handle.update(cx,|_,_,cx|view.read(cx).training.clone().update(cx,|s,cx|s.shutdown_fixture(cx)))?;}
            std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"restoredSessions":2,"lifetimeAttempts":2,"setupRestored":true,"programSaved":true,"shortPracticeHasNoDayCredit":true,"partialSessionNotStored":true,"saveErrorAndRetry":inject_error,"hidden":true,"hardwareInput":false}))?)?;Ok(())
        }.await;
        match result{Ok(())=>{eprintln!("TRAINING_HISTORY passed");let _=cx.update(|cx|cx.quit());},Err(error)=>{eprintln!("TRAINING_HISTORY failed: {error:#}");std::process::exit(1);}}
    }).detach();
}
