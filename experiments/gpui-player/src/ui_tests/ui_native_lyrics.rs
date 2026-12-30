//! Saved lyrics through the actual native session, stepped while paused.
use super::*;
use std::{path::PathBuf, time::Duration};
pub fn run(handle: AnyWindowHandle, view: Entity<Player>, out: PathBuf, cx: &mut App) {
    // Following a line takes real time; ui_lyrics_review checks that motion.
    cx.set_reduce_motion(true);
    cx.spawn(async move|cx|{
        let result:anyhow::Result<()>=async{
            std::fs::create_dir_all(&out)?;
            // Initial macOS window bounds can settle one logical pixel taller.
            // Establish the content viewport explicitly before loading/shaping.
            handle.update(cx,|_,window,_|window.resize(size(px(1280.),px(800.))))?;
            let path=std::env::var_os("SINGZ_GPUI_TEST_PROJECT").ok_or_else(||anyhow::anyhow!("Missing test project"))?;
            handle.update(cx,|_,_,cx|view.update(cx,|p,cx|p.open_project(path.into(),cx)))?;
            let deadline=Instant::now()+Duration::from_secs(40);
            loop{
                cx.background_executor().timer(Duration::from_millis(20)).await;
                let loaded=handle.update(cx,|_,_,cx|->anyhow::Result<bool>{let p=view.read(cx);anyhow::ensure!(p.notice.is_none(),"{:?}",p.notice);Ok(!p.loading&&p.project.is_some())})??;
                if loaded{break;}anyhow::ensure!(Instant::now()<deadline,"Lyrics load timed out");
            }
            // This fixture qualifies saved lyric paint, independently of the
            // normal application's persisted Karaoke preference/default.
            handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{
                if !p.karaoke {p.native_transport(transport::TransportEvent::Karaoke,cx);}
            }))?;
            let deadline=Instant::now()+Duration::from_secs(10);
            loop{
                cx.background_executor().timer(Duration::from_millis(20)).await;
                let ready=handle.update(cx,|_,_,cx|->anyhow::Result<bool>{let p=view.read(cx);
                    anyhow::ensure!(p.notice.is_none(),"{:?}",p.notice);Ok(p.karaoke)})??;
                if ready{break;}anyhow::ensure!(Instant::now()<deadline,"Explicit native Karaoke did not open the lyric paint fixture");
            }
            handle.update(cx,|_,_,cx|->anyhow::Result<()>{let p=view.read(cx);anyhow::ensure!(p.karaoke&&!p.lyric_document.lines.is_empty(),"Saved lyrics not connected");anyhow::ensure!(!p.lyric_document.masks.is_empty(),"Native glyph glow masks missing");anyhow::ensure!(p.project.as_ref().unwrap().pitch.range()==Some((45,48)),"Saved pitch notes are not bound to this project");anyhow::ensure!(p.project.as_ref().unwrap().pitch.key=="C"&&p.project.as_ref().unwrap().pitch.tempo=="96","Saved key/tempo missing");anyhow::ensure!(p.project.as_ref().unwrap().lyrics_error.is_none(),"{:?}",p.project.as_ref().unwrap().lyrics_error);Ok(())})??;
            cx.background_executor().timer(Duration::from_millis(1000)).await;
            let first=handle.update(cx,|_,_,cx|view.read(cx).lyric_document.lines[0].words[0].clone())?;
            let start=(first.start-0.15).max(0.) as f64;
            let span=((first.end-first.start) as f64).min(0.5);
            let count=(span*120.).ceil() as usize;
            let mut hashes=vec![];
            for index in 0..=count{
                let position=start+index as f64/120.;
                handle.update(cx,|_,_,cx|view.update(cx,|p,cx|{p.playhead.seek(position);p.seek_native(cx);}))?;
                let deadline=Instant::now()+Duration::from_secs(3);
                loop{
                    cx.background_executor().timer(Duration::from_millis(10)).await;
                    if handle.update(cx,|_,_,cx|view.read(cx).playhead.pending_seek().is_none()&&view.read(cx).playhead.anchor().is_some_and(|(p,_)|(p-position).abs()<0.0001))?{break;}
                    anyhow::ensure!(Instant::now()<deadline,"Native seek receipt timed out at {position}");
                }
                let (bytes,glow)=handle.update(cx,|_,window,cx|->anyhow::Result<_>{
                    view.read(cx).frame_stats.borrow_mut().advancing_glow_draws=0;
                    for _ in 0..90{window.simulate_next_frame(cx);window.refresh();let _=window.draw(cx);if !view.read(cx).lyric_scroll_active.get(){break;}}
                    anyhow::ensure!(!view.read(cx).lyric_scroll_active.get(),"Lyric scroll did not settle before the capture");
                    let image=window.render_to_image()?;
                    let scale=window.scale_factor();
                    anyhow::ensure!(window.viewport_size()==size(px(1280.),px(800.))&&image.width()==(1280.*scale) as u32&&image.height()==(800.*scale) as u32,"Lyrics capture viewport does not match the 1280×800 contract");
                    let dpr=window.scale_factor();let x=((f32::from(window.viewport_size().width)-360.)*dpr) as u32;
                    let crop=image::imageops::crop_imm(&image,x,(164.*dpr) as u32,(350.*dpr) as u32,(140.*dpr) as u32).to_image();
                    let bytes=crop.as_raw().to_vec();image.save(out.join(format!("frame-{index:03}.png")))?;
                    Ok((bytes,view.read(cx).frame_stats.borrow().advancing_glow_draws))
                })??;
                use sha2::{Digest,Sha256};let hash=Sha256::digest(&bytes).iter().map(|b|format!("{b:02x}")).collect::<String>();
                hashes.push(serde_json::json!({"position":position,"sha256":hash,"advancingGlowDraws":glow}));
                if index>2 && index<count-2{anyhow::ensure!(glow>0,"Advancing glow missing inside native word");}
            }
            anyhow::ensure!(hashes.windows(2).any(|w|w[0]["sha256"]!=w[1]["sha256"]),"Native word paint did not advance");
            std::fs::write(out.join("frames.json"),serde_json::to_vec_pretty(&hashes)?)?;
            // A cross-row drag must leave the clock alone from press through
            // release. A completed click on the same row must still seek.
            let target=handle.update(cx,|_,window,cx|->anyhow::Result<f64>{
                let (from, to, target, original)= {
                    let p=view.read(cx);
                    let rows=p.lyric_hits.borrow();
                    let bounds=|index| rows.iter().find(|(i,b)|*i==index && b.top()>=px(160.))
                        .map(|(_,b)|b.center()).ok_or_else(||anyhow::anyhow!("Lyric tap target {index} missing"));
                    (bounds(0)?, bounds(1)?, p.lyric_document.start(1), p.playhead.position())
                };
                let down=|position| PlatformInput::MouseDown(MouseDownEvent{position,button:MouseButton::Left,click_count:1,..Default::default()});
                let up=|position| PlatformInput::MouseUp(MouseUpEvent{position,button:MouseButton::Left,click_count:1,..Default::default()});
                let moved=|position,pressed_button| PlatformInput::MouseMove(MouseMoveEvent{position,pressed_button,..Default::default()});
                window.dispatch_event(moved(from,None),cx);
                window.dispatch_event(down(from),cx);
                anyhow::ensure!(view.read(cx).playhead.position()==original, "Lyric press sought before release");
                window.dispatch_event(moved(to,Some(MouseButton::Left)),cx);
                window.dispatch_event(up(to),cx);
                anyhow::ensure!(view.read(cx).playhead.position()==original, "Lyric drag sought across rows");
                // A drag that stays inside one row is no click either.
                let far=point(to.x+px(12.),to.y);
                window.dispatch_event(moved(to,None),cx);
                window.dispatch_event(down(to),cx);
                window.dispatch_event(moved(far,Some(MouseButton::Left)),cx);
                window.dispatch_event(up(far),cx);
                anyhow::ensure!(view.read(cx).playhead.position()==original, "Lyric drag sought inside its row");
                // A hand is never quite still during a click.
                let near=point(to.x+px(1.),to.y+px(1.));
                window.dispatch_event(moved(to,None),cx);
                window.dispatch_event(down(to),cx);
                window.dispatch_event(moved(near,Some(MouseButton::Left)),cx);
                window.dispatch_event(up(near),cx);
                Ok(target)
            })??;
            cx.background_executor().timer(Duration::from_millis(150)).await;
            handle.update(cx,|_,_,cx|->anyhow::Result<()>{anyhow::ensure!((view.read(cx).playhead.position()-target).abs()<0.001,"Lyric tap failed to seek native transport");Ok(())})??;
            Ok(())
        }.await;
        match result{Ok(())=>{eprintln!("NATIVE_LYRICS passed: saved text/timing, native masks, 120Hz partial-glyph sweep samples, advancing glow, lyric-tap seek");let _=cx.update(|cx|cx.quit());},Err(error)=>{eprintln!("NATIVE_LYRICS failed: {error:#}");let _=view.update(cx,|p,_|{p.backend.take();});std::process::exit(1);}}
    }).detach();
}
