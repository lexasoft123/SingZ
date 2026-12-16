//! External SIGKILL through the real application and retained recovery snapshot.
use super::*;
use anyhow::Context as _;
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
            std::fs::write(out.join("ready.json"),serde_json::to_vec(&serde_json::json!({
                "pid":before.helper_pid,"position":before.status.position,"epoch":before.epoch,"playing":before.status.playing}))?)?;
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
