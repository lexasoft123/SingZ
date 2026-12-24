//! External SIGKILL through the real application and retained recovery snapshot.
use super::*;
use anyhow::Context as _;
use super::ui_training_run::{click,draw,header_control,settle_whats_new};
use std::{path::PathBuf,time::{Duration,Instant}};

pub fn run(handle:AnyWindowHandle,view:Entity<Player>,out:PathBuf,cx:&mut App) {
    cx.spawn(async move|cx|{
        let result:anyhow::Result<()>=async {
            let project=PathBuf::from(std::env::var_os("SINGZ_GPUI_TEST_PROJECT").context("Missing project")?).canonicalize()?;
            std::fs::create_dir_all(&out)?;
            macro_rules! wait {($p:ident,$a:ident=>$condition:expr)=>{{
                let deadline=Instant::now()+Duration::from_secs(15);
                loop {cx.background_executor().timer(Duration::from_millis(10)).await;
                    if handle.update(cx,|_,w,$a|{
                        assert!(!w.is_visible()&&!w.is_window_active());
                        let $p=view.read($a);$condition
                    })? {break;}
                    if Instant::now()>=deadline {
                        let state=handle.update(cx,|_,_,a|{let p=view.read(a);serde_json::json!({"saving":p.saving,"loading":p.loading,
                            "failed":p.tracks_audio_failed,"recovery":p.audio_recovery.is_some(),"auto":p.helper_recovery,"notice":p.notice,
                            "position":p.playhead.position(),"playing":p.playing,"epoch":p.native_epoch})})?;
                        anyhow::bail!("Project lifecycle timeout: {}; {state}",stringify!($condition));
                    }
                }
            }}}
            macro_rules! probe {()=>{{
                let receiver=handle.update(cx,|_,_,a|{let p=view.read(a);p.backend.as_ref().context("Missing backend")?.probe_owned_audio(p.native_epoch)})??;
                let deadline=Instant::now()+Duration::from_secs(8);
                loop {if let Ok(value)=receiver.try_recv(){break value.map_err(anyhow::Error::msg)?;}
                    anyhow::ensure!(Instant::now()<deadline,"Project lifecycle probe timeout");
                    cx.background_executor().timer(Duration::from_millis(10)).await;
                }
            }}}
            handle.update(cx,|_,_,a|view.update(a,|p,a|p.open_project(project,a)))?;
            wait!(p,a=>!p.loading&&p.project.is_some()&&p.duration>3.&&p.native_graph>0);
            handle.update(cx,|_,_,a|view.update(a,|p,a|{
                p.native_command("seek 1".into(),a);p.native_command("play-flat".into(),a);
            }))?;
            wait!(p,a=>p.last_playback_status.as_ref().is_some_and(|s|s.playing&&s.position>1.2));
            let before=probe!();
            let mut recovery_serial=handle.update(cx,|_,_,a|view.read(a).audio_recovery_serial)?;
            std::fs::write(out.join("ready.json"),serde_json::to_vec(&serde_json::json!({
                "pid":before.helper_pid,"position":before.status.position,"epoch":before.epoch,"playing":before.status.playing}))?)?;
            if out.join("repeat-crashes").is_file() {
                let mut pids=vec![before.helper_pid];
                for attempt in 1..=3 {
                    wait!(p,a=>out.join(format!("killed-{attempt}")).is_file()
                        &&p.audio_recovery_serial>recovery_serial&&!p.tracks_audio_failed&&p.audio_recovery.is_none()
                        &&p.last_playback_status.as_ref().is_some_and(|s|!s.playing&&s.position>=1.));
                    let recovered=probe!();
                    anyhow::ensure!(!pids.contains(&recovered.helper_pid)&&recovered.epoch==before.epoch&&!recovered.status.playing
                        &&(recovered.status.position-before.status.position).abs()<=0.03,
                        "Automatic recovery {attempt} did not retain the paused position");
                    pids.push(recovered.helper_pid);
                    recovery_serial=handle.update(cx,|_,_,a|view.read(a).audio_recovery_serial)?;
                    std::fs::write(out.join(format!("recovered-{attempt}.json")),serde_json::to_vec(&serde_json::json!({
                        "pid":recovered.helper_pid,"position":recovered.status.position,"paused":!recovered.status.playing}))?)?;
                }
                wait!(p,a=>out.join("killed-4").is_file()&&p.tracks_audio_failed&&!p.playing
                    &&p.last_playback_status.is_none()&&p.audio_recovery.is_none()&&p.helper_recovery.is_none());
                // Observe the actual host admission path through many poll turns:
                // a fourth automatic replacement must never become pending.
                let quiet=Instant::now();
                while quiet.elapsed()<Duration::from_secs(1) {
                    cx.background_executor().timer(Duration::from_millis(10)).await;
                    handle.update(cx,|_,_,a|->anyhow::Result<()> {
                        let p=view.read(a);
                        anyhow::ensure!(p.tracks_audio_failed&&!p.playing&&p.last_playback_status.is_none()
                            &&p.audio_recovery.is_none()&&p.helper_recovery.is_none(),
                            "Fourth automatic recovery was admitted after exhaustion");Ok(())
                    })??;
                }
                settle_whats_new(handle,&view,cx).await?;
                let failure=handle.update(cx,|_,w,a|->anyhow::Result<_> {
                    draw(w,a);let p=view.read(a);
                    let reason=p.playback_failure_reason().context("Exhausted recovery did not show its failure panel")?;
                    anyhow::ensure!(p.notice.is_none(), "Exhaustion reopened a modal notice over the failure panel");
                    let notice=Notice::error(format!("{reason} Your project and edits are retained. Retry the output route in Settings."));
                    let (_,_,busy,route_error)=p.settings.read(a).native_snapshot();
                    anyhow::ensure!(!busy&&route_error.as_deref()==Some(notice.as_str())&&notice.contains("retained")&&notice.contains("Settings"),
                        "Exhausted recovery did not show the existing retained-project failure state");
                    w.render_to_image()?.save(out.join("recovery-failed.png"))?;
                    Ok(serde_json::json!({"notice":notice,"routeError":route_error,"position":p.playhead.position(),
                        "tracksAudioFailed":p.tracks_audio_failed,"playing":p.playing,"epoch":p.native_epoch}))
                })??;
                handle.update(cx,|_,w,a|header_control(&view,w,a,"settings"))??;
                wait!(p,a=>p.screen==Screen::Settings);
                handle.update(cx,|_,w,a|->anyhow::Result<()> {
                    draw(w,a);let settings=view.read(a).settings.read(a);
                    let bounds=settings.field_bounds("settings-retry").context("Settings Retry is not shown")?;
                    anyhow::ensure!(bounds.top()>=px(0.)&&bounds.bottom()<=w.viewport_size().height,"Settings Retry outside viewport");
                    w.render_to_image()?.save(out.join("settings-recovery-failed.png"))?;Ok(())
                })??;
                std::fs::write(out.join("exhausted.json"),serde_json::to_vec_pretty(&serde_json::json!({
                    "automaticRecoveries":3,"automaticPids":pids,"failureState":failure,"observationMs":quiet.elapsed().as_millis()}))?)?;
                // The external driver checks four launches and zero live helpers
                // before authorizing an actual Settings Retry click.
                wait!(p,a=>out.join("retry").is_file());
                let serial=handle.update(cx,|_,_,a|view.read(a).audio_recovery_serial)?;
                handle.update(cx,|_,w,a|->anyhow::Result<()> {
                    draw(w,a);let bounds=view.read(a).settings.read(a).field_bounds("settings-retry").context("Settings Retry disappeared")?;
                    click(w,a,bounds.center());Ok(())
                })??;
                wait!(p,a=>p.audio_recovery_serial>serial&&!p.tracks_audio_failed&&p.audio_recovery.is_none()&&p.notice.is_none()
                    &&p.last_playback_status.as_ref().is_some_and(|s|!s.playing&&s.position>=1.));
                let manual=probe!();
                anyhow::ensure!(!pids.contains(&manual.helper_pid)&&manual.epoch==before.epoch&&!manual.status.playing
                    &&(manual.status.position-before.status.position).abs()<=0.03,"Settings Retry lost the paused position");
                std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({
                    "automaticRecoveries":3,"automaticPids":pids,"manualRetryPid":manual.helper_pid,
                    "beforePosition":before.status.position,"afterPosition":manual.status.position,
                    "paused":!manual.status.playing,"laneIds":manual.status.lane_ids,"epoch":manual.epoch,
                    "failureState":failure,"settingsRetryClicked":true}))?)?;
                return Ok(());
            }
            // The Python driver kills the process; no synthetic failure event
            // or Settings Retry can satisfy this production EOF path.
            wait!(p,a=>out.join("killed").is_file()&&!p.tracks_audio_failed&&p.audio_recovery.is_none()
                &&p.last_playback_status.as_ref().is_some_and(|s|!s.playing&&s.position>=1.));
            let after=probe!();
            anyhow::ensure!(after.helper_pid!=before.helper_pid&&after.epoch==before.epoch&&!after.status.playing,
                "External helper death did not restore one paused session");
            anyhow::ensure!((after.status.position-before.status.position).abs()<=0.03,
                "Crash recovery moved position: {} -> {}",before.status.position,after.status.position);
            std::fs::write(out.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({
                "oldPid":before.helper_pid,"newPid":after.helper_pid,"epoch":after.epoch,
                "beforePosition":before.status.position,"afterPosition":after.status.position,
                "paused":!after.status.playing,"laneIds":after.status.lane_ids}))?)?;
            Ok(())
        }.await;
        if let Err(error)=result {let _=std::fs::write(out.join("failure.txt"),format!("{error:#}"));}
        cx.update(|cx|cx.quit());
    }).detach();
}
