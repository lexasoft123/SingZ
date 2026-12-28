//! Source-backed song recipes, vocal capture, manual unknown-key setup and stale-load cancellation.
use super::ui_training_run::{button, click, draw};
use super::*;
use std::{path::PathBuf, time::Duration};
pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    cx.spawn(async move|cx|{
        let result:anyhow::Result<()>=async{
            std::fs::create_dir_all(&out)?;
            let started = Instant::now();
            let mut timings = Vec::new();
            let known=PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").unwrap());
            handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(known.clone(),cx)))?;
            let deadline=Instant::now()+Duration::from_secs(30);
            loop{cx.background_executor().timer(Duration::from_millis(20)).await;let ready=handle.update(cx,|_,_,cx|->anyhow::Result<bool>{let p=view.read(cx);anyhow::ensure!(p.notice.is_none(),"{:?}",p.notice);Ok(!p.loading&&p.project.is_some())})??;if ready{break;}anyhow::ensure!(Instant::now()<deadline,"Known-key project load timed out");}
            let first_source=handle.update(cx,|_,window,cx|{draw(window,cx);click(window,cx,point(px(96.),px(718.)));view.read(cx).native_epoch})?;
            let deadline=Instant::now()+Duration::from_secs(5);
            loop {
                let playing = handle.update(cx, |_, _, cx| view.read(cx).playing)?;
                if playing { break; }
                anyhow::ensure!(Instant::now() < deadline, "The known song did not start");
                cx.background_executor().timer(Duration::from_millis(8)).await;
            }
            handle.update(cx,|_,window,cx|click(window,cx,point(px(295.),px(26.))))?;
            loop {cx.background_executor().timer(Duration::from_millis(20)).await;if handle.update(cx,|_,_,cx|{let p=view.read(cx);p.screen==Screen::Training&&!p.playing})?{break;}anyhow::ensure!(Instant::now()<deadline,"Training did not acknowledge pause");}
            timings.push(serde_json::json!({"step":"known-song-paused","elapsedMs":started.elapsed().as_millis()}));
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{anyhow::ensure!(!view.read(cx).playing,"Training did not pause song");draw(window,cx);window.render_to_image()?.save(out.join("song-home-1280.png"))?;Ok(())})??;
            for (id, kind, length) in [
                ("chords", training_domain::Kind::Mixed, 6),
                ("mixed", training_domain::Kind::Mixed, 8),
                ("intervals", training_domain::Kind::Interval, 18),
                ("notes", training_domain::Kind::Degree, 6),
            ] {
                let notes = id == "notes";
                handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                    let player = view.read(cx);
                    anyhow::ensure!(player.practice.is_none() && player.mic_intent.is_none(), "Capture opened before the recipe action");
                    if notes {
                        player.training.clone().update(cx, |screen, cx| screen.preparation_range_fixture(cx));
                    }
                    button(&view, window, cx, &format!("training-prepare-{id}"))
                })??;
                handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                    let player = view.read(cx);
                    let run = player.practice.as_ref().ok_or_else(|| anyhow::anyhow!("{id} did not start directly"))?;
                    let config = run.session.config();
                    let range = if notes { (57, 58) } else { (48, 72) };
                    anyhow::ensure!(player.training.read(cx).preparation_matches(Some(first_source)), "Recipe lost song context");
                    anyhow::ensure!(config.kind == kind && config.length == length && config.tonic == 1 && config.minor
                        && config.task == training_domain::Task::Imitate && (config.low, config.high) == range,
                        "Recipe/key/transpose/range mismatch: {config:?}");
                    if id == "chords" {
                        anyhow::ensure!(training_preparation::requirements(config) == (false, true, true)
                            && config.mixed_kinds == vec![training_domain::Kind::Chord, training_domain::Kind::Arpeggio],
                            "Chords recipe contains unrelated interval controls/kinds");
                    }
                    draw(window, cx);
                    window.render_to_image()?.save(out.join(format!("recipe-{id}-1280.png")))?;
                    if !notes { button(&view, window, cx, "training-run-exit")?; }
                    Ok(())
                })??;
                timings.push(serde_json::json!({"step":id,"elapsedMs":started.elapsed().as_millis()}));
                if !notes {
                    let deadline = Instant::now() + Duration::from_millis(80);
                    loop {
                        let ended = handle.update(cx, |_, _, cx| {
                            let player = view.read(cx);
                            player.practice.is_none() && player.mic_intent.is_none()
                        })?;
                        if ended { break; }
                        anyhow::ensure!(Instant::now() < deadline, "Recipe exit did not release its intent");
                        cx.background_executor().timer(Duration::from_millis(5)).await;
                    }
                }
            }
            let scoring_started = Instant::now();
            let deadline = scoring_started + Duration::from_secs(35);
            let mut last_phase = None;
            loop {
                let (index, phase) = handle.update(cx, |_, window, cx| -> anyhow::Result<_> {
                    let player = view.read(cx);
                    let run = player.practice.as_ref().ok_or_else(|| anyhow::anyhow!("Start did not create prepared session"))?;
                    anyhow::ensure!(run.error.is_none() && player.notice.is_none(), "{:?} {:?}", run.error, player.notice);
                    let phase = (run.displayed_prompt().index, run.phase);
                    if run.phase == training_run::Phase::Respond && !run.session.results().is_empty() {
                        button(&view, window, cx, "training-run-skip")?;
                    }
                    Ok(phase)
                })??;
                if last_phase != Some((index, phase)) {
                    timings.push(serde_json::json!({"prompt":index,"phase":format!("{phase:?}"),
                        "elapsedMs":started.elapsed().as_millis(),"scoringMs":scoring_started.elapsed().as_millis()}));
                    last_phase = Some((index, phase));
                }
                if phase == training_run::Phase::Summary { break; }
                if Instant::now() >= deadline {
                    std::fs::write(out.join("timings.json"), serde_json::to_vec_pretty(&timings)?)?;
                    anyhow::bail!("Prepared note did not complete through native CREPE");
                }
                cx.background_executor().timer(Duration::from_millis(8)).await;
            }
            handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                let run = view.read(cx).practice.as_ref().unwrap();
                let results = run.session.results();
                anyhow::ensure!(run.snapshot().correct == 1 && results.len() == 6
                    && matches!(results[0].response, training_session::Response::Vocal(_))
                    && results[1..].iter().all(|result| matches!(result.response, training_session::Response::Skipped)),
                    "Prepared target was not scored or skips did not finish the six-note recipe");
                draw(window, cx);
                window.render_to_image()?.save(out.join("song-summary-1280.png"))?;
                button(&view, window, cx, "training-run-song")
            })??;
            cx.background_executor().timer(Duration::from_millis(120)).await;
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.screen==Screen::Player&&p.project.is_some()&&!p.playing&&p.practice.is_none(),"Back to song failed or resumed playback");click(window,cx,point(px(295.),px(26.)));Ok(())})??;
            handle.update(cx, |_, window, cx| -> anyhow::Result<()> {
                button(&view, window, cx, "training-exercise-1")?;
                button(&view, window, cx, "training-task-1")?;
                button(&view, window, cx, "training-back")?;
                anyhow::ensure!(view.read(cx).mic_intent.is_none(), "Selecting Find requested capture before practice");
                button(&view, window, cx, "training-prepare-notes")
            })??;
            handle.update(cx, |_, _, cx| -> anyhow::Result<()> {
                let player = view.read(cx);
                let run = player.practice.as_ref().ok_or_else(|| anyhow::anyhow!("Find recipe did not start directly"))?;
                anyhow::ensure!(run.session.config().task == training_domain::Task::Find && run.needs_microphone(), "Find recipe changed task or bypassed vocal admission");
                Ok(())
            })??;
            timings.push(serde_json::json!({"step":"direct-find","elapsedMs":started.elapsed().as_millis()}));
            let unknown=PathBuf::from(std::env::var_os("SINGZ_GPUI_UNKNOWN_PROJECT").unwrap());
            handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(unknown,cx)))?;
            let deadline=Instant::now()+Duration::from_secs(30);
            loop{cx.background_executor().timer(Duration::from_millis(20)).await;let ready=handle.update(cx,|_,_,cx|->anyhow::Result<bool>{let p=view.read(cx);anyhow::ensure!(p.notice.is_none(),"{:?}",p.notice);Ok(!p.loading&&p.project.is_some())})??;if ready{break;}anyhow::ensure!(Instant::now()<deadline,"Unknown-key project load timed out");}
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.native_epoch!=first_source&&!p.training.read(cx).preparation_matches(Some(first_source))&&p.practice.is_none(),"Project replacement retained old preparation");window.resize(size(px(1060.),px(640.)));click(window,cx,point(px(295.),px(26.)));Ok(())})??;
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{draw(window,cx);window.render_to_image()?.save(out.join("unknown-song-home-1060.png"))?;button(&view,window,cx,"training-prepare-chords")})??;
            handle.update(cx,|_,window,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.practice.is_none()&&p.training_test.is_none()&&p.mic_intent.is_none()&&p.training.read(cx).snapshot().0==training::Route::Setup,"Unknown key opened runtime instead of manual setup");draw(window,cx);window.render_to_image()?.save(out.join("unknown-song-setup-1060.png"))?;Ok(())})??;
            timings.push(serde_json::json!({"step":"unknown-key-setup","elapsedMs":started.elapsed().as_millis()}));
            std::fs::write(out.join("timings.json"), serde_json::to_vec_pretty(&timings)?)?;
            std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"recipes":4,"directImitate":true,"directFind":true,"keyStampAndTranspose":true,"rangePreserved":true,"nativePreparedScore":true,"summaryBackToPausedSong":true,"replacementInvalidatesContext":true,"unknownKeyManualSetup":true,"hidden":true,"hardwareInput":false}))?)?;Ok(())
        }.await;
        match result{Ok(())=>{eprintln!("TRAINING_PREPARATION passed");let _=cx.update(|cx|cx.quit());},Err(error)=>{eprintln!("TRAINING_PREPARATION failed: {error:#}");std::process::exit(1);}}
    }).detach();
}
