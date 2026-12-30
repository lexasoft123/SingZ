//! Native-only integration boundary. Filesystem and child IPC never run on the UI thread.
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
        mpsc::{self, Receiver, SyncSender},
    },
    thread,
    time::{Duration, Instant},
};

#[path = "integration_save.rs"]
mod save_worker;
#[cfg(test)]
pub(crate) use save_worker::report_save_failure;
#[path = "integration_recovery.rs"]
mod recovery;
#[path = "integration_helper.rs"]
mod helper;
use helper::Helper;
pub use recovery::{AudioRecovery, RecoveredAudio, Publication};
pub(crate) use recovery::AutomaticRecoveryBudget;

pub const STEMS: [&str; 7] = [
    "vocals",
    "drums",
    "bass",
    "guitar",
    "piano",
    "other",
    "custom-backing-vocals",
];
#[derive(Clone, Debug)]
pub struct Project {
    pub graph: Option<crate::native_graph::Prepared>,
    pub voice_song_id: Option<String>,
    pub carry:crate::carry_line::Desired,
    pub metronome: crate::beat::Metronome,
    pub beat: Option<crate::beat::Beats>,
    pub vocal_stamp: Option<(u64, std::time::SystemTime)>,
    pub vocal_duration: Option<f64>,
    pub lane_stamps: Vec<(u64, std::time::SystemTime)>,
    pub tempo: f32,
    pub transpose: i32,
    pub raw: Value,
    pub metadata_hash: String,
    pub looping: bool,
    pub selection: Option<(f64, f64)>,
    pub view: Option<(f64, f64)>,
    pub pitch: Arc<crate::project_pitch::Pitch>,
    pub has_lyrics: bool,
    pub lyrics: Option<Arc<crate::project_lyrics::Document>>,
    pub lyrics_error: Option<String>,
    pub lyrics_fingerprint: Option<String>,
    pub lyrics_raw: Option<Value>,
    pub original: bool,
    pub empty_tracks: bool,
    pub dir: PathBuf,
    pub name: String,
    pub saved: String,
    pub lanes: Vec<(usize, PathBuf)>,
    pub lane_specs: Vec<crate::tracks::Lane>,
    /// Split files on disk, also when too few of them exist to play the split.
    pub stem_files: usize,
    pub track_warnings: Vec<String>,
    pub gain: [f32; crate::tracks::LANE_SLOTS],
    pub muted: [bool; crate::tracks::LANE_SLOTS],
    pub solo: [bool; crate::tracks::LANE_SLOTS],
    pub master: f32,
}
/// Captured by an owned rename/import/Save/split handoff, never constructed
/// from saved JSON. Only this typed boundary may retain external picked paths.
#[derive(Clone,Debug)]
pub struct OpenCustomOverlay {
    pub source_dir:PathBuf,
    pub mix:crate::project_store::Mix,
    pub preserve_generated:bool,
}
pub enum OpenVoice {
    Folder(PathBuf),
    Pinned(String),
}
impl OpenVoice {
    fn resolve(owner: Option<Self>, project: &Path) -> Option<String> {
        match owner {
            Some(Self::Pinned(id)) => Some(id),
            Some(Self::Folder(path)) => crate::voice::song_map::resolve(&path),
            None => crate::voice::song_map::resolve(project),
        }
    }
}
#[cfg(test)]
#[test]
fn delete_restore_keeps_the_pinned_voice_owner_when_lookup_has_changed() {
    let profile = std::env::temp_dir().join(format!("singz-delete-voice-{}", crate::drive_http::random_id().unwrap()));
    let project = profile.join("Project");
    std::fs::create_dir_all(&project).unwrap();
    let project = project.canonicalize().unwrap();
    let mapped = "song-0000000000000001";
    let pinned = "song-0000000000000002";
    std::fs::write(profile.join("voice-song-map.json"), serde_json::to_vec(&serde_json::json!({
        "version":1, "folders": {project.to_str().unwrap(): {"kind":"owner","id":mapped}}, "pending": []
    })).unwrap()).unwrap();
    crate::voice::song_map::Store::with_test_profile(profile.clone(), || {
        assert_eq!(OpenVoice::resolve(None, &project).as_deref(), Some(mapped));
        assert_eq!(OpenVoice::resolve(Some(OpenVoice::Pinned(pinned.into())), &project).as_deref(), Some(pinned));
    });
    std::fs::remove_dir_all(profile).unwrap();
}
impl Project {
    pub fn has_audio(&self)->bool{!self.empty_tracks&&!self.lanes.is_empty()}
    pub fn lane_id(&self,slot:usize)->Option<&str>{self.lane_specs.iter().find(|lane|lane.slot==slot).map(|lane|lane.id.as_str())}
    pub fn custom_tracks(&self)->Vec<crate::tracks::Lane>{self.lane_specs.iter().filter(|lane|lane.custom).cloned().collect()}
}
fn native_lane_sources(project:&Project)->Result<Vec<(String,PathBuf)>> {
    anyhow::ensure!(project.lanes.len()<=crate::tracks::MAX_ACTIVE_LANES&&project.empty_tracks==project.lanes.is_empty()&&(!project.empty_tracks||project.lane_specs.is_empty()),"Invalid active native track count or empty intent");
    let mut slots=std::collections::HashSet::new();let mut ids=std::collections::HashSet::new();
    project.lanes.iter().map(|(slot,path)|{
        anyhow::ensure!(*slot<crate::tracks::LANE_SLOTS&&slots.insert(*slot),"Duplicate or invalid native track slot");
        let spec=project.lane_specs.iter().find(|lane|lane.slot==*slot).context("Missing native track metadata")?;
        anyhow::ensure!(spec.file==*path&&!spec.id.is_empty()&&spec.id.len()<=128&&ids.insert(spec.id.clone()),"Invalid native track identity/source");
        Ok((spec.id.clone(),path.clone()))
    }).collect()
}
fn number(value: Option<&Value>, default: f32, min: f32, max: f32) -> Result<f32> {
    let n = match value {
        None => default,
        Some(v) => v.as_f64().context("Invalid project number")? as f32,
    };
    if !n.is_finite() || n < min || n > max {
        bail!("Project setting is outside supported range")
    };
    Ok(n)
}
// JSON/native seconds enter the timeline without a single-precision round trip.
fn seconds(value: Option<&Value>, default: f64, min: f64, max: f64) -> Result<f64> {
    let n = match value { None => default, Some(v) => v.as_f64().context("Invalid project number")? };
    anyhow::ensure!(n.is_finite() && n >= min && n <= max, "Project setting is outside supported range");
    Ok(n)
}
pub fn read_project(path: &Path) -> Result<Project> {
    read_project_mode(path, true)
}
fn verify_delete_recovery_path(path:&Path,confirmed:&crate::project_delete::Target)->Result<()> {
    crate::project_delete::verify_original_folder(confirmed)?;
    anyhow::ensure!(path.canonicalize()?==confirmed.dir,"Deletion recovery path differs from the confirmed original project");
    Ok(())
}
fn read_open_project(path:&Path,confirmed:Option<&crate::project_delete::Target>)->Result<Project> {
    read_open_project_using(path,confirmed,read_project)
}
fn read_open_project_overlay(path:&Path,confirmed:Option<&crate::project_delete::Target>,overlay:Option<&OpenCustomOverlay>)->Result<Project> {
    read_open_project_using(path,confirmed,|path|read_project_mode_overlay(path,true,overlay))
}
fn read_open_project_using(path:&Path,confirmed:Option<&crate::project_delete::Target>,read:impl FnOnce(&Path)->Result<Project>)->Result<Project> {
    if let Some(target)=confirmed{verify_delete_recovery_path(path,target)?;}
    let project=read(path)?;
    if let Some(target)=confirmed{
        verify_delete_recovery_path(path,target)?;
        anyhow::ensure!(project.dir==target.dir,"Deletion recovery read a different project");
    }
    Ok(project)
}
/// Own the prepared resource while checking. Refusal drops a native child (or
/// its entire prepared tuple) before any Opened receipt can adopt foreign data.
fn checked_delete_recovery<T>(path:&Path,confirmed:Option<&crate::project_delete::Target>,prepared:T)->Result<T> {
    if let Some(target)=confirmed{verify_delete_recovery_path(path,target)?;}
    Ok(prepared)
}
fn overlay_custom_lanes(project:&Project,fresh:&[crate::tracks::Lane],overlay:&OpenCustomOverlay)->Result<Vec<crate::tracks::Lane>> {
    use std::path::Component;
    anyhow::ensure!(overlay.source_dir.is_absolute()&&overlay.source_dir.components().all(|c|!matches!(c,Component::ParentDir|Component::CurDir)),"Invalid owned custom-track source directory");
    anyhow::ensure!(overlay.mix.custom.len()<=crate::tracks::MAX_ACTIVE_LANES,"Too many retained custom tracks");
    let mut ids=std::collections::HashSet::new();let mut slots=std::collections::HashSet::new();let mut restored=vec![];
    for captured in &overlay.mix.custom {
        crate::tracks::validate_custom_id(&captured.id)?;
        anyhow::ensure!(captured.custom&&captured.slot>=crate::tracks::BUILTIN_SLOTS&&captured.slot<crate::tracks::LANE_SLOTS&&overlay.mix.lanes.contains(&captured.slot)&&ids.insert(captured.id.clone())&&slots.insert(captured.slot),"Invalid or duplicate retained custom-track identity/slot");
        let gain=overlay.mix.gain[captured.slot];anyhow::ensure!(gain.is_finite()&&(0. ..=1.).contains(&gain),"Invalid retained custom-track gain");
        anyhow::ensure!(captured.file.is_absolute()&&captured.file.components().all(|c|!matches!(c,Component::ParentDir|Component::CurDir)),"Retained custom-track source is not an absolute ordinary path");
        let mut lane=captured.clone();
        lane.file=if let Some(owned)=fresh.iter().find(|lane|lane.id==captured.id){owned.file.clone()}
            else if let Ok(relative)=captured.file.strip_prefix(&overlay.source_dir){
                anyhow::ensure!(!relative.as_os_str().is_empty()&&relative.components().all(|c|matches!(c,Component::Normal(_))),"Invalid moved custom-track source");project.dir.join(relative)
            }else{captured.file.clone()};
        anyhow::ensure!(fs::symlink_metadata(&lane.file).is_ok_and(|m|m.file_type().is_file())&&lane.file.canonicalize().is_ok_and(|canonical|canonical==lane.file),"Retained custom track {} is missing or linked; refusing to lose its unsaved edit",lane.label);
        restored.push(lane);
    }
    if overlay.preserve_generated {
        let generated=|id:&str|id==crate::tracks::BACKING_ID||id.strip_prefix("custom-backing-vocals-").is_some_and(|suffix|!suffix.is_empty()&&suffix.bytes().all(|c|c.is_ascii_digit()));
        let mut occupied=project.lane_specs.clone();occupied.extend(restored.clone());
        for lane in fresh.iter().filter(|lane|generated(&lane.id)&&!ids.contains(&lane.id)) {
            let mut lane=lane.clone();lane.slot=crate::tracks::next_custom_slot(&occupied,&lane.id)?;occupied.push(lane.clone());restored.push(lane);
        }
    }
    anyhow::ensure!(project.lanes.len()+restored.len()<=crate::tracks::MAX_ACTIVE_LANES,"Retained custom tracks exceed native active-track capacity");
    Ok(restored)
}
fn read_project_mode(path: &Path, full: bool) -> Result<Project> {
    read_project_mode_overlay(path,full,None)
}
fn read_project_mode_overlay(path:&Path,full:bool,overlay:Option<&OpenCustomOverlay>)->Result<Project> {
    let dir = if path.is_file() {
        path.parent().context("Missing project folder")?
    } else {
        path
    };
    let dir = dir.canonicalize()?;
    crate::project_publish::recover(&dir)?;
    let (meta, metadata_hash) = crate::project_store::read(&dir, "project.json").map_err(|error| {
        if error.downcast_ref::<std::io::Error>().is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            error.context(crate::i18n::UserError::new("main.error.notProjectFolder", format!("Missing project.json in {}", dir.display())))
        } else {
            error
        }
    })?;
    if !meta.is_object() {
        bail!("Project must be a JSON object")
    }
    let version = match meta.get("version") {
        None | Some(Value::Null) => 1.,
        Some(value) => value.as_f64().context("Invalid project version")?,
    };
    if version != 1. && version != 2. {
        bail!("Unsupported project version")
    }
    let settings = &meta["settings"];
    if !settings.is_null() && !settings.is_object() {
        bail!("Invalid project settings");
    }
    // Stray graph files are invisible. A published reference must prove the
    // exact bytes before any audio handoff; future formats remain unopened.
    let graph = if full {
        crate::native_graph::read(&dir, &meta).map_err(|error| {
            if error.is::<crate::i18n::UserError>() {
                error
            } else {
                anyhow::anyhow!(crate::i18n::tv("app.load.graphError", &[("message", format!("{error:#}"))]))
            }
        })?
    } else {
        None
    };
    for key in ["nativeEmptyTracks","nativeOriginalDisabled"] {
        if let Some(value)=settings.get(key){anyhow::ensure!(value.is_boolean(),"Invalid persisted {key} flag");}
    }
    let stored_empty=settings["nativeEmptyTracks"]==true;
    if stored_empty{anyhow::ensure!(settings["custom"].as_array().is_some_and(Vec::is_empty),"Invalid explicitly empty project metadata");}
    let overlay_empty=overlay.is_some_and(|o|!o.preserve_generated&&!o.mix.original&&o.mix.lanes.is_empty()&&o.mix.custom.is_empty());
    let explicit_empty=overlay_empty||(stored_empty&&overlay.is_none());
    let transpose = number(settings.get("transpose"), 0., -24., 24.)?;
    if transpose.fract() != 0. {
        bail!("Transpose must be a whole semitone")
    }
    let tempo = number(settings.get("tempo"), 1., 0.25, 4.)?;
    let range = |name: &str| -> Result<Option<(f64, f64)>> {
        if settings[name].is_null() {
            return Ok(None);
        }
        let s = seconds(settings[name].get("s"), 0., 0., 86400. * 365.)?;
        let e = seconds(settings[name].get("e"), 0., 0., 86400. * 365.)?;
        if e <= s {
            bail!("Invalid saved {name} range")
        };
        Ok(Some((s, e)))
    };
    let metronome = crate::beat::Metronome::sanitize(&settings["metronome"]);
    // Electron prefers FLAC and requires all four core stems before replacing
    // an available original. Guitar and piano add lanes to a complete split.
    let sources = crate::tracks::BUILTIN_IDS.map(|id| {
        ["flac", "wav"].into_iter().find_map(|extension| {
            let name = format!("{id}.{extension}");
            let source = dir.join("stems").join(&name);
            source.is_file().then_some((name, source))
        })
    });
    let mut project = Project {
        graph,
        voice_song_id: None,
        carry:crate::carry_line::Desired::from_settings(&settings["training"]),
        metronome,
        beat: None,
        vocal_stamp: None,
        vocal_duration:None,
        lane_stamps: vec![],
        tempo,
        transpose: transpose as i32,
        raw: if full { meta.clone() } else { Value::Null },
        metadata_hash,
        looping: settings["loop"] == true,
        selection: range("selection")?,
        view: range("view")?,
        pitch: Arc::new(if full {
            crate::project_pitch::Pitch::read(settings)
        } else {
            crate::project_pitch::Pitch::default()
        }),
        has_lyrics: dir.join("lyrics.json").is_file(),
        lyrics: None,
        lyrics_error: None,
        lyrics_fingerprint: None,
        lyrics_raw: None,
        original: false,
        empty_tracks: explicit_empty,
        dir: dir.clone(),
        name: meta["name"]
            .as_str()
            .unwrap_or_else(|| dir.file_name().and_then(|n| n.to_str()).unwrap_or("Song"))
            .into(),
        saved: meta["savedAt"].as_str().unwrap_or("").into(),
        lanes: vec![],
        lane_specs: vec![],
        stem_files: sources.iter().flatten().count(),
        track_warnings: vec![],
        gain: [1.; crate::tracks::LANE_SLOTS],
        muted: [false; crate::tracks::LANE_SLOTS],
        solo: [false; crate::tracks::LANE_SLOTS],
        master: number(settings.get("masterVolume"), 1., 0., 4.)?,
    };
    if !explicit_empty {
    let original = (|| -> Result<PathBuf> {
        let relative = meta["songFile"].as_str().context("Project contains no playable audio")?;
        let source = dir.join(relative).canonicalize().context("Project audio is missing")?;
        anyhow::ensure!(source.starts_with(&dir) && source.is_file(), "Audio source leaves project folder or is not a file");
        Ok(source)
    })();
    let original_allowed = !(settings["nativeOriginalDisabled"] == true
        || stored_empty || overlay.is_some_and(|o| !o.mix.original));
    let complete = [0, 1, 2, 5].into_iter().all(|slot| sources[slot].is_some());
    if complete || !original_allowed || original.is_err() {
        for (i, (id, source)) in crate::tracks::BUILTIN_IDS.into_iter().zip(sources).enumerate() {
            let track = &settings["tracks"][id];
            project.gain[i] = number(track.get("volume"), 1., 0., 1.)?;
            project.muted[i] = track["muted"].as_bool().unwrap_or(false);
            project.solo[i] = track["solo"].as_bool().unwrap_or(false);
            let Some((name, source)) = source else { continue; };
            let source = source.canonicalize()?;
            anyhow::ensure!(source.starts_with(&dir), "Audio source leaves project folder");
            if let Some(expected) = meta["stemHashes"][name]["size"].as_u64() {
                anyhow::ensure!(source.metadata()?.len() == expected, "Damaged stem: {id}");
            }
            project.lane_specs.push(crate::tracks::Lane::builtin(i, source.clone())?);
            project.lanes.push((i, source));
        }
        if let Some(hashes) = meta["stemHashes"].as_object() {
            for name in hashes.keys() {
                if crate::tracks::BUILTIN_IDS.iter()
                    .any(|stem| name == &format!("{stem}.flac") || name == &format!("{stem}.wav"))
                    && !dir.join("stems").join(name).is_file()
                {
                    bail!("Project stem is missing: {name}")
                }
            }
        }
    }
    let mut custom=crate::tracks::resolve_custom(&dir,&settings["custom"])?;
    if let Some(overlay)=overlay{custom.lanes=overlay_custom_lanes(&project,&custom.lanes,overlay)?;}
    project.track_warnings=custom.warnings;
    if project.lanes.is_empty() && original_allowed {
        match original {
            Ok(source)=>{
                project.original=true;let track=&settings["tracks"]["original"];
                project.gain[5]=number(track.get("volume"),1.,0.,1.)?;
                project.muted[5]=track["muted"].as_bool().unwrap_or(false);
                project.solo[5]=track["solo"].as_bool().unwrap_or(false);
                project.lane_specs.push(crate::tracks::Lane::original(source.clone()));
                project.lanes.push((5,source));
            }
            Err(error)if !custom.lanes.is_empty()=>project.track_warnings.push(format!("Original song audio is unavailable; loaded the saved custom tracks: {error:#}")),
            Err(error)=>return Err(error),
        }
    }
    for lane in custom.lanes {
        let slot=lane.slot;let track=&settings["tracks"][&lane.id];
        if let Some(captured)=overlay.and_then(|o|o.mix.custom.iter().find(|old|old.id==lane.id).map(|old|(o,old.slot))) {
            let (overlay,old_slot)=captured;project.gain[slot]=overlay.mix.gain[old_slot];project.muted[slot]=overlay.mix.muted[old_slot];project.solo[slot]=overlay.mix.solo[old_slot];
        }else{project.gain[slot]=number(track.get("volume"),1.,0.,1.)?;project.muted[slot]=track["muted"].as_bool().unwrap_or(false);project.solo[slot]=track["solo"].as_bool().unwrap_or(false);}
        project.lanes.push((slot,lane.file.clone()));project.lane_specs.push(lane);
    }
    }else{project.looping=false;project.selection=None;project.view=None;}
    anyhow::ensure!(project.empty_tracks||!project.lanes.is_empty(),"Project contains no playable audio and has no explicit empty intent");
    anyhow::ensure!(project.lanes.len()<=crate::tracks::MAX_ACTIVE_LANES,"The native player supports at most sixteen active tracks");
    if full {
        if !project.original {
            project.beat = crate::beat::Beats::sanitize(&settings["beat"]);
        }
        crate::beat::commands(&project.metronome, project.beat.as_ref())?;
        project.lane_stamps = project.lanes.iter().map(|(_,p)| crate::project_analysis::stamp(p)).collect::<Result<_>>()?;
        if let Some((_, source)) = project.lanes.iter().find(|(i, _)| *i == 0) {
            project.vocal_stamp = Some(crate::project_analysis::stamp(source)?);
        }
    }
    Ok(project)
}
pub fn library_root() -> PathBuf {
    crate::project_library::library_root()
}
pub(crate) fn audio_helper_path() -> Result<PathBuf> {
    #[cfg(test)]
    if let Some(path) = voice_runtime::real_test_helper() {
        return Ok(path);
    }
    if let Some(path)=gated_env!("SINGZ_GPUI_AUDIO_HELPER") {return Ok(path.into());}
    Ok(std::env::current_exe()?.with_file_name(if cfg!(windows) {
        "singz-gpui-audio.exe"
    } else {
        "singz-gpui-audio"
    }))
}
#[cfg(all(unix, feature = "ui-tests"))]
pub(super) fn retain_crash_fixture_helper() -> Result<()> {
    let path=gated_env!("SINGZ_GPUI_AUDIO_HELPER")
        .context("Crash test requires an explicit helper stub")?;
    let (helper, output)=Helper::spawn(&mut Command::new(path),Arc::new(AtomicU64::new(0)))?;
    let (send, receive)=mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut line=Vec::new();
        let result=BufReader::new(output).take(65537).read_until(b'\n',&mut line);
        let _=send.send(result.map(|_|line));
    });
    let line=receive.recv_timeout(Duration::from_secs(10))??;
    let ready:Value=serde_json::from_slice(&line)?;
    anyhow::ensure!(line.len()<=65536 && ready["ok"]==true,"Crash fixture helper did not start");
    std::mem::forget(helper);
    Ok(())
}
pub fn fixture_mode() -> bool {
    #[cfg(feature = "ui-tests")]
    { gated_env!("SINGZ_GPUI_DEMO").is_some()
        || std::env::vars_os().any(|(key, _)| {
            let key = key.to_string_lossy();
            key.starts_with("SINGZ_GPUI_")
                && ["REVIEW", "SMOKE", "BENCHMARK", "PROFILE", "CAPTURE_FILE"]
                    .iter()
                    .any(|s| key.contains(s))
        }) }
    #[cfg(not(feature = "ui-tests"))]
    { false }
}
#[cfg(all(test, not(feature = "ui-tests")))]
mod gated_fixture_tests {
    #[test]
    fn release_ignores_demo_fixture() {
        if std::env::var_os("SINGZ_C23_FIXTURE_CHILD").is_some() {
            assert!(!super::fixture_mode());
        } else {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("release_ignores_demo_fixture")
                .env("SINGZ_C23_FIXTURE_CHILD", "1")
                .env("SINGZ_GPUI_DEMO", "1")
                .status().unwrap();
            assert!(status.success(), "isolated fixture test failed");
        }
    }
}
#[path="integration_provider.rs"]
mod provider_control;
pub use provider_control::ProviderSnapshot;

fn output_log_format(reply: &Value) -> Option<String> {
    use std::fmt::Write;
    let rate = reply["sampleRate"].as_f64().filter(|rate| *rate > 0.)?;
    let buffer = reply["outputBufferFrames"].as_u64()?;
    let mut format = format!("{rate} Hz · {buffer} frames");
    if let Some(channels) = reply["outputChannels"].as_u64().filter(|n| u32::try_from(*n).is_ok()) {
        let _ = write!(format, " · {channels} out");
    }
    if let Some(latency) = reply["outputLatencyFrames"].as_u64() {
        let _ = write!(format, " · {latency} frames of output latency");
    }
    Some(format)
}

fn log_buffer_receipt(reply: &Value) {
    if ["outputRequestedFrames", "outputBufferFrames", "inputRequestedFrames", "inputBufferFrames"]
        .iter().all(|key| reply[*key].as_u64().is_some_and(|n| u32::try_from(n).is_ok()))
    {
        let status = crate::audio_buffer::Status::parse(reply);
        let pending = if status.pending { " · pending" } else { "" };
        let obtained = |frames: u32| if frames == 0 { "not open".into() } else { frames.to_string() };
        let input_obtained = obtained(status.input_obtained);
        let output_obtained = obtained(status.output_obtained);
        crate::diagnostics::info("audio-process", format!(
            "Buffers · requested/obtained frames · out {}/{output_obtained} · in {}/{input_obtained}{pending}",
            status.output_requested, status.input_requested,
        ));
    }
}

#[derive(Clone, Debug)]
pub struct Status {
    pub graph_snapshot: Option<Arc<crate::playback_graph::Snapshot>>,
    pub graph_error: Option<String>,
    pub state: u32,
    pub transport_state: u32,
    pub output_peak:f32,
    pub output_clipped_blocks:u64,
    pub explicit_graph: bool,
    pub graph_nodes: u64,
    pub graph_connections: u64,
    #[cfg(feature="ui-tests")]
    pub observed_lanes: serde_json::Value,
    #[cfg(feature="ui-tests")]
    pub observed_master_gain: Option<f64>,
    #[cfg(feature="ui-tests")]
    pub accepted_master_command: Option<f32>,
    #[cfg(feature="ui-tests")]
    pub observed_download_audio: Option<(u64, u64, u64)>,
    #[cfg(feature="ui-tests")]
    pub observed_provider: Option<String>,
    #[cfg(feature="ui-tests")]
    pub observed_backend_provider: Option<String>,
    #[cfg(feature="ui-tests")]
    pub observed_fixture: Option<bool>,
    pub counting_in: bool,
    pub count_in_heard:Option<crate::transport_timing::Heard>,
    pub rendered_frame: i64,
    pub training_only: bool,
    pub empty_project: bool,
    pub lane_revision: u64,
    pub lane_ids: Vec<String>,
    pub carry_revision:u64,
    pub cue: crate::training_audio::Status,
    pub graph_generation: u64,
    pub parked: bool,
    pub physical_output_released: bool,
    pub sampled_at: Instant,
    pub output_uid: String,
    pub output_label: String,
    pub output_buffer_frames: Option<u64>,
    pub output_sample_rate: Option<f64>,
    pub presentation_latency_frames: Option<f64>,
    pub rate: f32,
    pub transpose: i32,
    pub seek_count: u64,
    pub loop_count: u64,
    pub loop_range: Option<(f64, f64)>,
    pub region_range: Option<(f64, f64)>,
    pub audible_current: bool,
    pub position: f64,
    pub duration: f64,
    pub playing: bool,
    /// Per-lane waveform envelopes that the native streaming feeder has
    /// finished measuring. Pending streamed lanes are empty until ready.
    pub waveform_peaks: Vec<Vec<f32>>,
    // Opaque identities of the descriptors admitted by this prepare. Status
    // polling still carries the original small RMS rows.
    pub waveform_sources: Vec<String>,
}
#[cfg(feature="ui-tests")]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ObservedLaneStreaming {
    pub id: String,
    pub streamed: Option<bool>,
    pub starved_blocks: Option<u64>,
    pub staged_jumps: Option<u64>,
}
#[cfg(feature="ui-tests")]
fn observed_lane_streaming(value: &Value) -> Vec<ObservedLaneStreaming> {
    value.as_array().into_iter().flatten().filter_map(|lane| Some(ObservedLaneStreaming {
        id: lane.get("id")?.as_str()?.to_owned(),
        streamed: lane.get("streamed").and_then(Value::as_bool),
        starved_blocks: lane.get("starvedBlocks").and_then(Value::as_u64),
        staged_jumps: lane.get("stagedJumps").and_then(Value::as_u64),
    })).collect()
}
#[cfg(all(test, feature="ui-tests"))]
mod observed_lane_streaming_tests {
    use super::*;

    #[test]
    fn reads_native_stream_counters_and_keeps_older_fields_optional() {
        let lanes = serde_json::json!([
            {"id":"vocals","streamed":true,"starvedBlocks":0,"stagedJumps":3},
            {"id":"bass"}
        ]);
        assert_eq!(observed_lane_streaming(&lanes), vec![
            ObservedLaneStreaming { id:"vocals".into(), streamed:Some(true), starved_blocks:Some(0), staged_jumps:Some(3) },
            ObservedLaneStreaming { id:"bass".into(), streamed:None, starved_blocks:None, staged_jumps:None },
        ]);
    }
}
impl Status {
    #[cfg(feature="ui-tests")]
    pub fn observed_lane_streaming(&self) -> Vec<ObservedLaneStreaming> {
        observed_lane_streaming(&self.observed_lanes)
    }
    fn parse(v: &Value) -> Result<Self> {
        if v["protocol"] != 1 {
            bail!("Unsupported native audio protocol")
        }
        if v["ok"] != true {
            return Err(native_reply_error(v));
        }
        Self::reported(v)
    }
    /// Initial prepare receipts from older desktop helpers may predate the
    /// explicit peak-validity mask. Status and all later command replies must
    /// carry it whenever they include waveform rows.
    fn parse_prepare(v: &Value) -> Result<Self> {
        if v["protocol"] != 1 {
            bail!("Unsupported native audio protocol")
        }
        if v["ok"] != true {
            return Err(native_reply_error(v));
        }
        Self::reported_with_peak_compat(v, true)
    }
    /// Parse actual state independently of command acceptance, solely to
    /// classify an explicit rejection before a subsequent successful status
    /// proves the old graph. Never returned as an accepted command receipt.
    fn reported(v:&Value)->Result<Self>{
        Self::reported_with_peak_compat(v, false)
    }
    fn reported_with_peak_compat(v:&Value, allow_legacy_peaks:bool)->Result<Self>{
        anyhow::ensure!(v["protocol"]==1,"Unsupported native audio protocol");
        if matches!(v["state"].as_u64(), Some(6 | 7)) {
            crate::diagnostics::event(
                "dsp",
                format!("playback stopped · generation {:?} · session {:?} · host {:?} · terminal {:?} · xruns {:?} · render failures {:?}",
                    v["graphGeneration"].as_u64(),v["state"].as_u64(),v["baseHostState"].as_u64(),
                    v["baseHostTerminalReason"].as_u64(),v["baseHostXruns"].as_u64(),v["baseHostRenderFailures"].as_u64()),
                crate::diagnostics::Level::Error,
            );
            if v["outputDeviceLost"] == true {
                return Err(NativeFailure::for_reply(&serde_json::json!({
                    "errorCode": "device-lost",
                    "error": "Native output device was disconnected",
                }), "Native output stopped unexpectedly").into());
            }
            bail!("Native output stopped unexpectedly")
        }
        let position = seconds(v.get("position"), 0., 0., 86400. * 365.)?;
        let duration = seconds(v.get("duration"), 0., 0., 86400. * 365.)?;
        if v["trainingOnly"] == true {
            anyhow::ensure!(
                duration == 0. && position == 0. && v["playing"] == false,
                "Invalid training-only playback state"
            );
        }
        let empty_project=v["emptyProject"]==true;
        let lane_revision=v["laneSetRevision"].as_u64().unwrap_or(0);
        let lane_ids=lane_ids_from(v)?;
        if empty_project{validate_empty_status(v,position,duration)?;}
        if duration <= 0. && v["trainingOnly"] != true && !empty_project {
            bail!("Native engine returned no audio duration")
        }
        let count_in_heard=crate::transport_timing::Heard::parse(v.get("countInHeard"))?;
        if count_in_heard.is_some(){anyhow::ensure!(!empty_project&&v["trainingOnly"]!=true&&v["playing"]==true&&v["countingIn"]==true,"Inconsistent native heard count-in state");}
        let start = seconds(v.get("loopStart"), 0., 0., 86400. * 365.)?;
        let end = seconds(v.get("loopEnd"), 0., 0., 86400. * 365.)?;
        let state = match v.get("state") {
            None => 0,
            Some(value) => value.as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(u32::MAX),
        };
        let transport_state = match v.get("transportState") {
            // Older fixture/protocol packets predate the explicit enum. Keep
            // their existing real transport flags instead of inventing Stop.
            None if v["countingIn"] == true => 1,
            None if v["playing"] == true => 2,
            None => 0,
            Some(value) => value.as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(u32::MAX),
        };
        let (graph_snapshot, graph_error) = if state > 7 || transport_state > 4 {
            (None, Some("Unavailable runtime graph transport state".into()))
        } else {
            match crate::playback_graph::parse_status(v) {
                Ok(snapshot) => (snapshot.map(Arc::new), None),
                Err(error) => (None, Some(error.to_string())),
            }
        };
        Ok(Self {
            graph_snapshot,
            graph_error,
            state,
            transport_state,
            output_peak:number(v.get("outputPeak"),0.,0.,f32::MAX)?,
            output_clipped_blocks:match v.get("outputClippedBlocks") {
                None=>0,
                Some(value)=>value.as_u64().filter(|count|*count<=u32::MAX as u64).context("Invalid native output clip count")?,
            },
            #[cfg(feature="ui-tests")]
            observed_lanes: v["lanes"].clone(),
            #[cfg(feature="ui-tests")]
            observed_master_gain: v["masterGain"].as_f64(),
            #[cfg(feature="ui-tests")]
            accepted_master_command: None,
            #[cfg(feature="ui-tests")]
            observed_download_audio: v["baseCallbacks"].as_u64()
                .zip(v["baseHostXruns"].as_u64())
                .zip(v["baseHostDeadlineMisses"].as_u64())
                .map(|((callbacks, xruns), deadlines)| (callbacks, xruns, deadlines)),
            #[cfg(feature="ui-tests")]
            observed_provider: v["provider"].as_str().map(str::to_owned),
            #[cfg(feature="ui-tests")]
            observed_backend_provider: v["backendProvider"].as_str().map(str::to_owned),
            #[cfg(feature="ui-tests")]
            observed_fixture: v["fixture"].as_bool(),
            counting_in: v["countingIn"] == true,
            count_in_heard,
            rendered_frame: v["renderedProjectFrame"].as_i64().unwrap_or(0),
            training_only: v["trainingOnly"] == true,
            empty_project,
            lane_revision,
            carry_revision:v["carryRevision"].as_u64().unwrap_or(0),
            cue: crate::training_audio::Status::parse(v)?,
            graph_generation: v["graphGeneration"].as_u64().unwrap_or(0),
            explicit_graph: v["explicitGraph"]==true,
            graph_nodes: v["graphNodeCount"].as_u64().unwrap_or(0),
            graph_connections: v["graphConnectionCount"].as_u64().unwrap_or(0),
            parked: v["parked"] == true,
            physical_output_released: v["physicalOutputReleased"] == true,
            sampled_at: Instant::now(),
            output_uid: v["outputUid"].as_str().unwrap_or("").into(),
            output_label: v["outputLabel"].as_str().unwrap_or("").into(),
            output_buffer_frames: v["outputBufferFrames"].as_u64().filter(|frames| *frames > 0),
            output_sample_rate: v["sampleRate"].as_f64().filter(|rate| rate.is_finite() && *rate > 0.),
            presentation_latency_frames: v["presentationLatencyFrames"].as_f64().filter(|frames| frames.is_finite() && *frames > 0.),
            rate: number(v.get("playbackRate"), 1., 0.25, 4.)?,
            transpose: number(v.get("transpose"), 0., -24., 24.)? as i32,
            seek_count: v["seekCount"].as_u64().unwrap_or(0),
            loop_count: v["loopCount"].as_u64().unwrap_or(0),
            region_range: if v["regionEnabled"]==true {
                let start=seconds(v.get("regionStart"),0.,0.,86400.*365.)?;
                let end=seconds(v.get("regionEnd"),0.,0.,86400.*365.)?;
                anyhow::ensure!(end>start,"Invalid native playback region");
                Some((start,end))
            } else {None},
            loop_range: if v["looping"] == true && end > start {
                Some((start, end))
            } else {
                None
            },
            audible_current: v["audibleCurrent"] == true,
            position,
            duration,
            playing: v["playing"].as_bool().unwrap_or(false),
            waveform_peaks: peaks_from(v,allow_legacy_peaks)?,
            waveform_sources: if allow_legacy_peaks {
                waveform_sources_from(v, lane_ids.len())
            } else { Vec::new() },
            lane_ids,
        })
    }
}
fn validate_empty_status(v:&Value,position:f64,duration:f64)->Result<()> {
    anyhow::ensure!(v["trainingOnly"]==false&&v["laneSetRevision"].as_u64().is_some_and(|n|n>0)&&v["graphGeneration"]==0&&v["state"]==0&&position==0.&&duration==0.&&v["playing"]==false&&!v["countingIn"].as_bool().unwrap_or(false)&&!v["looping"].as_bool().unwrap_or(false),"Invalid empty-project playback state");
    for key in ["lanes","laneIds","laneDurations","peaks"]{anyhow::ensure!(v[key].as_array().is_some_and(Vec::is_empty),"Empty project contains native {key}");}
    let cue_owns_output=v["physicalOutputReleased"]==false&&v["baseHostState"]==2&&v["baseCallbacks"].as_u64().is_some()&&v["cueGeneration"].as_u64().is_some_and(|n|n>0)&&v["cueStartHostNs"].as_str().and_then(|n|n.parse::<u64>().ok()).is_some_and(|n|n>0);
    anyhow::ensure!(v["physicalOutputReleased"]==true||cue_owns_output,"Empty project retains output without a standalone training cue");
    let proof=&v["cleanupProof"];
    let no_owner=proof["neverClaimed"]==true&&proof["generation"]==0;
    let retired=proof["neverClaimed"]==false&&proof["globallyComplete"]==true&&proof["generation"].as_u64().is_some_and(|n|n>0)&&proof["handoffLease"].as_u64().is_some_and(|n|n>0);
    anyhow::ensure!(proof.is_object()&&(no_owner||retired)&&proof["physicalOwnershipRetained"]==false&&proof["retainedBytes"]==0&&proof["parkedLaneBytes"]==0&&proof["quarantineBytes"]==0&&proof["quarantinePoisoned"]==false&&proof["quarantineReserved"].as_bool().unwrap_or(false)==false,"Empty project has no safe native cleanup proof");Ok(())
}
fn admit_lane_revision(current:&mut u64,status:&Status)->Result<()> {
    anyhow::ensure!(status.lane_revision>=*current,"Stale native lane-set status");*current=status.lane_revision;Ok(())
}
fn validate_playback_command(command:&str)->Result<()>{anyhow::ensure!(matches!(command,"play"|"pause"|"play-flat"),"Unsupported native playback command");Ok(())}
fn publish_playback_receipt(events:&mpsc::Sender<Event>,telemetry:&Mutex<Option<(u64,Status)>>,epoch:u64,serial:u64,status:Status){
    *telemetry.lock().unwrap_or_else(|e|e.into_inner())=Some((epoch,status.clone()));
    let _=events.send(Event::Playback(epoch,serial,status));
}
#[derive(Debug)]
enum PlaybackReceipt {Applied(Status), Refused {error:String,retained:Status}, Cancelled}
fn settle_playback_receipt(
    mut reply:Value, timeout:Duration,
    current:impl Fn()->bool, mut poll:impl FnMut()->Result<Value>,
) -> Result<PlaybackReceipt> {
    let generation=reply["transportGeneration"].as_u64().filter(|g|*g>0).context("Native playback receipt has no transport generation")?;
    let ticket=reply["transportCommandsQueued"].as_u64().and_then(|n|u32::try_from(n).ok()).context("Native playback receipt has no command ticket")?;
    let deadline=Instant::now()+timeout;
    loop {
        let status=Status::parse(&reply)?;
        anyhow::ensure!(reply["transportGeneration"].as_u64()==Some(generation),"Native playback receipt changed generation");
        let applied=reply["transportCommandsApplied"].as_u64().and_then(|n|u32::try_from(n).ok()).context("Native playback receipt has no callback acknowledgement")?;
        // At most 64 mailbox entries are outstanding, so a half-range unsigned
        // comparison is unambiguous even when the u32 cursor wraps. This proves
        // this Resume ran, including Resume + a region end in one callback.
        let acknowledged=applied.wrapping_sub(ticket)<(1u32<<31);
        anyhow::ensure!(acknowledged||Instant::now()<deadline,"Native playback command was not acknowledged before its receipt deadline");
        // Cancellation is clean only after the preceding reply was fully read
        // and validated. I/O, parse, and deadline failures remain transport faults.
        if !current() {return Ok(PlaybackReceipt::Cancelled);}
        if acknowledged {return Ok(PlaybackReceipt::Applied(status));}
        thread::sleep(Duration::from_millis(2));
        reply=poll()?;
    }
}

/// Per-lane live feeder counters advance on their own while playing, so an
/// ownership comparison must look at the lane's identity and mix, not them.
fn stable_status_value(value:&Value,key:&str)->Value{
    if key!="lanes"{return value[key].clone();}
    let Some(lanes)=value[key].as_array() else{return value[key].clone();};
    Value::Array(lanes.iter().map(|lane|{let mut lane=lane.clone();if let Some(fields)=lane.as_object_mut(){for counter in ["starvedBlocks","stagedJumps"]{fields.remove(counter);}}lane}).collect())
}
fn same_status_value(before:&Value,after:&Value,key:&str)->bool{stable_status_value(before,key)==stable_status_value(after,key)}
enum RateFailure{Refused(String),Transport(String)}
const RETAINED_OWNERSHIP_KEYS: &[&str] = &[
    "graphGeneration", "laneSetRevision", "carryRevision", "laneIds", "lanes",
    "masterGain", "referenceGain", "outputUid", "trainingOnly", "emptyProject",
    "duration", "playbackRate", "transpose", "looping", "loopStart", "loopEnd",
    "regionEnabled", "regionStart", "regionEnd", "parked", "physicalOutputReleased",
];
fn same_rate_ownership(before:&Value,after:&Value)->Result<()> {
    for &key in RETAINED_OWNERSHIP_KEYS {
        anyhow::ensure!(same_status_value(before,after,key),"Native playback {key} changed");
    }Ok(())
}
fn retained_rate(before:&Value,after:&Value)->Result<Status>{let old=Status::parse(before)?;let current=Status::parse(after)?;same_rate_ownership(before,after)?;anyhow::ensure!(old.rate==current.rate&&old.transpose==current.transpose,"Native tempo or transpose changed despite refusal");Ok(current)}
fn retained_output(before:&Value,rejected:&Value,after:&Value)->Result<Status> {
    anyhow::ensure!(rejected["ok"]==false,"Output refusal was not explicit");
    let refused=Status::reported(rejected)?;
    same_rate_ownership(before,rejected)?;
    let current=retained_rate(before,after)?;
    let old=Status::parse(before)?;
    anyhow::ensure!(refused.playing==old.playing&&current.playing==old.playing,
        "Native playback changed while the output route was refused");
    Ok(current)
}
fn verify_restored_output(reply: &Value, saved: &str, effective: &str) -> Result<()> {
    let Some(fallback) = reply["outputFallback"].as_bool() else {
        anyhow::ensure!(saved.is_empty() || effective == saved, "Native output differs from the selected device");
        return Ok(());
    };
    anyhow::ensure!(reply["selectedOutput"].as_str() == Some(saved), "Native output preference differs from the saved device");
    let inventory = crate::audio_devices::Inventory::parse(&reply["deviceInventory"])?;
    let available = |uid| inventory.output(uid).ok().filter(|device| device.sample_rate > 0.);
    let preferred = (!saved.is_empty()).then(|| available(saved)).flatten();
    let expected = preferred.or_else(|| available("")).map_or("", |device| device.uid.as_str());
    anyhow::ensure!(effective == expected && fallback == (!saved.is_empty() && !expected.is_empty() && preferred.is_none()),
        "Native output differs from the saved device or its system default");
    Ok(())
}
fn accepted_output(before:&Value,reply:&Value,uid:&str)->Result<Status> {
    let old=Status::parse(before)?;let status=Status::parse(reply)?;
    anyhow::ensure!(uid.is_empty()||status.output_uid==uid,"Native output differs from the selected device");
    anyhow::ensure!(!status.playing&&!status.counting_in&&status.rate==old.rate&&status.transpose==old.transpose,
        "Native route did not preserve paused tempo/transpose");
    for key in ["laneIds","lanes","masterGain","referenceGain","trainingOnly","emptyProject","explicitGraph","graphNodeCount","graphConnectionCount"] {
        anyhow::ensure!(same_status_value(before,reply,key),"Native playback {key} changed during output selection");
    }
    anyhow::ensure!((status.duration-old.duration).abs()<=0.001+f64::EPSILON*old.duration.abs(),"Native duration changed during output selection");
    anyhow::ensure!(status.loop_range==old.loop_range||status.loop_range.zip(old.loop_range).is_some_and(|(a,b)|(a.0-b.0).abs()<=0.001&&(a.1-b.1).abs()<=0.001),"Native loop changed during output selection");
    Ok(status)
}
fn accepted_rate(before:&Value,reply:&Value,rate:f32,transpose:i32)->Result<Status>{let old=Status::parse(before)?;let status=Status::parse(reply)?;anyhow::ensure!((status.rate-rate).abs()<0.00001&&status.transpose==transpose,"Native tempo or transpose differs from request");anyhow::ensure!(status.lane_revision==old.lane_revision&&status.carry_revision==old.carry_revision,"Native lane or Carry inventory changed during tempo update");for key in ["laneIds","lanes","masterGain","referenceGain","outputUid","trainingOnly","emptyProject","regionEnabled","regionStart","regionEnd"]{anyhow::ensure!(same_status_value(before,reply,key),"Native playback {key} changed during tempo update");}Ok(status)}
fn admit_carry_revision(current:&mut u64,status:&Status)->Result<()> {anyhow::ensure!(status.carry_revision>=*current,"Stale native Carry the line status");*current=status.carry_revision;Ok(())}
fn carry_reply(value:Value,plan:&crate::carry_line::Plan)->std::result::Result<Status,LaneReplaceFailure>{
    if value["carryCommitted"]!=true{
        let message=value["error"].as_str().unwrap_or("Native Carry the line apply was not confirmed").to_owned();
        return Err(if value["protocol"]==1&&value["ok"]==false&&value["carryCommitted"]==false{
            if matches!(value["state"].as_u64(),Some(6|7)){LaneReplaceFailure::Disconnected(format!("Native output stopped before Carry the line could be applied: {message}"))}else{LaneReplaceFailure::Refused(message)}
        }else{LaneReplaceFailure::Committed(message)});
    }
    let result=(||->Result<Status>{
        let status=Status::parse(&value)?;anyhow::ensure!(status.carry_revision>0&&value["carryRequested"].as_bool()==Some(plan.on),"Native Carry the line intent differs from the request");
        let expected_enabled=plan.on&&!plan.lane_ids.is_empty()&&(plan.mode==0||!plan.windows.is_empty());anyhow::ensure!(value["carryEnabled"].as_bool()==Some(expected_enabled),"Native Carry the line effective state differs from request");
        if plan.on {
            anyhow::ensure!(value["carryMode"].as_u64()==Some(plan.mode as u64),"Native Carry the line mode differs");
            let ids=value["carryLaneIds"].as_array().context("Missing native Carry the line lanes")?;anyhow::ensure!(ids.len()==plan.lane_ids.len()&&ids.iter().zip(&plan.lane_ids).all(|(a,b)|a.as_str()==Some(b.as_str())),"Native Carry the line lane IDs differ");
            if plan.mode==0{anyhow::ensure!(value["carryPeriod"].as_f64().is_some_and(|p|(p-plan.period_sec).abs()<0.00001),"Native Carry the line period differs");}
            else{let windows=value["carryWindows"].as_array().context("Missing native Carry the line windows")?;let tolerance=value["sampleRate"].as_f64().filter(|r|*r>0.).map_or(0.0001,|rate|1./rate+0.000001);anyhow::ensure!(windows.len()==plan.windows.len()&&windows.iter().zip(&plan.windows).all(|(a,b)|a.as_array().is_some_and(|a|a.len()==2&&a[0].as_f64().is_some_and(|n|(n-b.s).abs()<=tolerance)&&a[1].as_f64().is_some_and(|n|(n-b.e).abs()<=tolerance))),"Native Carry the line windows differ");}
        }Ok(status)
    })();result.map_err(|e|LaneReplaceFailure::Committed(format!("Carry the line was committed, but native playback failed: {e:#}. Reopen the project.")))
}
#[derive(Clone,Debug)]
pub struct ResolvedLyrics {
    pub raw:Value,
    pub document:Arc<crate::project_lyrics::Document>,
    pub fingerprint:Option<String>,
    pub check:Option<crate::alignmentoutcome_domain::Check>,
    pub written:bool,
    pub cached:bool,
    pub warnings:Vec<String>,
}
fn lyrics_client()->crate::lrclib::Client {
    #[cfg(any(test,feature="ui-tests"))]
    if let Ok(url)=std::env::var("SINGZ_GPUI_LRCLIB_URL") {
        return crate::lrclib::Client::with_base_url(&url).expect("Invalid isolated LRCLIB test URL");
    }
    crate::lrclib::Client::default()
}
fn publish_resolved_lyrics(project:&Project,mut proposal:crate::lyrics_resolution::Proposal,text:&Arc<gpui_kit::TextSystem>,cancel:&impl Fn()->bool,quit:&impl Fn()->bool)->std::result::Result<ResolvedLyrics,crate::lyrics_align::Failure>{
    use crate::lyrics_align::Failure;
    let result=(||->Result<ResolvedLyrics>{
        anyhow::ensure!(!cancel(),"Lyrics request cancelled");
        let mut document=crate::project_lyrics::from_value(&proposal.raw)?.context("No lyric lines to publish")?;
        crate::project_lyrics::prepare_masks(&mut document,text,cancel)?;
        let _lease=crate::project_publish::lock(&project.dir)?;
        crate::project_publish::recover_locked(&project.dir)?;
        anyhow::ensure!(crate::lyrics_store::identity(&project.dir)?==project.lyrics_fingerprint,"Lyrics changed outside this app. Reopen the song before continuing.");
        anyhow::ensure!(!cancel(),"Lyrics request cancelled");
        let fingerprint=if proposal.write {
            // Electron's withDirty: marked before the bytes (a failed mark refuses the
            // write) and again after (a failure only warns; it is already dirty).
            let (hash,marked)=crate::sync_dirty::with_dirty(&project.dir.join("lyrics.json"),true,"lyrics",quit,||{
                crate::lyrics_store::backup_before_replace_locked(&project.dir,project.lyrics_fingerprint.as_deref(),true)?;
                anyhow::ensure!(!cancel(),"Lyrics request cancelled");
                crate::project_store::commit_expected_locked(&project.dir,"lyrics.json",project.lyrics_fingerprint.as_deref(),&proposal.raw)
            })?;
            if let Err(e)=marked {proposal.warnings.push(format!("Lyrics were saved, but the pending-sync mark could not be refreshed (the project is already marked): {e:#}"));}
            Some(hash)
        }else{project.lyrics_fingerprint.clone()};
        #[cfg(feature="ui-tests")]
        if proposal.write {
            if let Some(gate)=std::env::var_os("SINGZ_GPUI_LYRICS_RESOLVE_RECEIPT_GATE").map(PathBuf::from).filter(|p|p.exists()){
                let _=std::fs::write(gate.with_extension("ready"),b"committed");let deadline=Instant::now()+Duration::from_secs(8);
                while gate.exists()&&!cancel()&&Instant::now()<deadline{thread::sleep(Duration::from_millis(10));}
            }
        }
        Ok(ResolvedLyrics{raw:proposal.raw,document:Arc::new(document),fingerprint,check:proposal.check,written:proposal.write,cached:proposal.cached,warnings:proposal.warnings})
    })();
    if cancel()&&!result.as_ref().is_ok_and(|r|r.written){Err(Failure::Cancelled)}else{result.map_err(crate::lyrics_align::failure)}
}
#[derive(Clone,Copy,Debug,PartialEq)]
pub enum RefusedCommand { Seek { target:f64 }, Other }
#[derive(Clone, Debug, PartialEq)]
pub enum Severity {
    Fatal,
    OpenPlayback {
        path: PathBuf,
        kind: Option<NativeFailureKind>,
        lane: Option<FailureLane>,
        technical: Option<String>,
    },
    Refused(RefusedCommand),
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OpenStage {
    #[default]
    Opening,
    ReadingStems,
    DrawingWaveforms,
    StartingPlayback,
    Complete,
}

impl OpenStage {
    pub fn label(self) -> &'static str {
        match self {
            Self::Opening => "app.load.opening",
            Self::ReadingStems => "app.load.readingStems",
            Self::DrawingWaveforms => "app.load.drawingWaveforms",
            Self::StartingPlayback => "app.load.startingPlayback",
            Self::Complete => "open",
        }
    }

    pub fn fraction(self, elapsed: std::time::Duration) -> f32 {
        match self {
            Self::Opening => 0.,
            Self::ReadingStems => 0.05 + (0.58 - 0.05) * (1. - (-elapsed.as_secs_f32() / 1.4).exp()),
            Self::DrawingWaveforms => 0.62,
            Self::StartingPlayback => 0.9,
            Self::Complete => 1.,
        }
    }
}

pub enum Event {
    Voice(crate::voice::Notice),
    VoiceLane(u64, Status),
    Provider(ProviderSnapshot),
    Region(u64,u64,std::result::Result<Status,String>),
    Playback(u64,u64,Status),
    AnalysisStarted(u64,u64),
    AnalysisStopped(u64),
    AnalysisProgress(u64,u64,f32),
    Rate(u64,u64,std::result::Result<Status,String>),
    RateTransportFailed(u64,u64,String),
    Carry(u64,u64,std::result::Result<(crate::carry_line::Desired,Status),String>),
    CarryCommittedFailed(u64,u64,crate::carry_line::Desired,String),
    CarryTransportFailed(u64,u64,String),
    CarryPrefs(std::result::Result<crate::carry_line::Config,String>),
    CarryPrefsSaved(u64,u64,Option<String>),
    LyricsCapabilities(crate::lyrics_align::Capabilities),
    #[cfg(feature="ui-tests")]
    LyricsJobSettled(u64,u64),
    LyricsResolved(u64,u64,std::result::Result<ResolvedLyrics,crate::lyrics_align::Failure>),
    LyricsSearch(u64,u64,std::result::Result<Vec<crate::lrclib::Candidate>,String>),
    LyricsAlignmentProgress(u64,u64,crate::lyrics_align::Progress),
    LyricsAligned(u64,u64,std::result::Result<crate::lyrics_align::Output,crate::lyrics_align::Failure>),
    LyricsEnvelope(u64, u64, std::result::Result<Arc<crate::lyrics_envelope::Envelopes>,String>),
    LyricsSaved(u64, u64, std::result::Result<ResolvedLyrics, String>),
    BeatsProgress(u64, u64, f32),
    BeatsDetected(u64, u64, std::result::Result<crate::beat_analysis::Output, String>),
    MetronomePrefs(std::result::Result<crate::beat::Metronome, String>),
    MetronomePrefsSaved(u64, u64, Option<String>),
    Metronome(
        u64,
        u64,
        crate::beat::Metronome,
        Option<crate::beat::Beats>,
        std::result::Result<Status, String>,
    ),
    Training(u64, u64, std::result::Result<Option<Status>, String>),
    InputPrefsSaved(u64, Option<String>),
    InputPrefs(std::result::Result<crate::microphone::Prefs, String>),
    Inventory(std::result::Result<crate::audio_devices::Inventory, String>),
    AudioPrefs(String, Option<String>),
    KaraokePref(bool),
    KaraokePrefSaved(u64, Option<String>),
    OutputChanged(u64, String, Option<Status>, Option<String>),
    Catalog(u64,PathBuf,Vec<Project>),
    OpenName(u64, String),
    Opening(u64, OpenStage),
    Opened(u64, Project, Status, Vec<Vec<f32>>),
    Status(u64, Status),
    Error(u64, String, Severity),
    TransportFailed(u64, String),
    NativeTransportFailed(u64, String, NativeFailureKind),
    HelperExited(u64, String, Option<f64>, Option<i32>),
    #[cfg(feature="ui-tests")]
    SourceSeekRestored(u64,Status),
    OutputRecovered(u64, u64, String, std::result::Result<RecoveredAudio, String>),
    PublicationRead(u64, u64, std::result::Result<Project, String>),
    Saved(u64, u64, Value, String, Vec<crate::tracks::Lane>, Vec<String>, Vec<(String,(u64,std::time::SystemTime))>),
    LanesReplaced(u64,u64,std::result::Result<(Project,Status,Vec<Vec<f32>>),String>),
    LanesCommittedFailed(u64,u64,Project,String),
    LanesTransportFailed(u64,u64,String),
    SaveFailed(u64, String),
    Renamed(u64, PathBuf, Option<String>, Option<(String, String)>),
    ImportedLibrary(u64, crate::project_import::Outcome, Option<Status>),
    DeleteInspected(u64, std::result::Result<crate::project_delete::Target, String>),
    /// Loaded-target failures leave its old native connection released. The
    /// host reopens its captured authoritative active project paused; unrelated
    /// project deletion never changes that project's playback connection.
    Deleted(u64, u64, bool, std::result::Result<crate::project_delete::Outcome, String>),
    Analyzed(u64,u64, std::result::Result<crate::project_analysis::Output, String>),
}
#[cfg(feature = "ui-tests")]
pub struct OwnedAudioProbe {
    pub epoch: u64,
    pub helper_pid: u32,
    pub monitor_leased: bool,
    pub active_training: Option<(u64, u64)>,
    pub status: Status,
}

enum Request {
    Voice(u64, crate::voice::Request, crate::voice::ResponseSender, provider_control::PendingWork),
    RecoverVoiceTake(String, String, crate::voice::ResponseSender),
    Microphone(capture::Command, SyncSender<Result<capture::Reply>>, Option<provider_control::PendingWork>),
    #[cfg(test)]
    ProbeVoiceLeases(SyncSender<Option<(u32,u64,u64,bool)>>),
    Wake,
    Admitted(Box<Request>, Admission),
    OpenPreparationFailed(u64,String),
    LanePreparationFailed(u64,u64,String,Option<Project>),
    Inventory,
    InspectDelete(PathBuf,PathBuf,u64),
    AdoptOpen(jobs::Open),AdoptLanes(jobs::Lanes),
    AdoptRecovery(u64,u64,AudioRecovery,String,Option<provider_control::PendingWork>,bool,Option<jobs::Manifest>),
    ImportCompleted(u64,crate::project_import::Outcome,bool,Option<provider_control::PendingWork>),
    ProviderChosen(provider_control::ProviderState,String,bool),
    OutputProbed(String,std::result::Result<(),String>),
    RecoveryVerified(u64,u64,String,std::result::Result<RecoveredAudio,String>),
    #[cfg(test)]
    ActorBarrier(mpsc::SyncSender<()>),
    #[cfg(test)]
    HoldJob(mpsc::SyncSender<()>, mpsc::Receiver<()>),
    #[cfg(test)]
    InstallTestConnection(Connection, mpsc::SyncSender<()>),
    #[cfg(test)]
    ReceiptFence(u64,u64,mpsc::SyncSender<(u64,u64,Status)>),
    Provider(u64,u64,u64,u64,crate::audio_devices::Provider),
    KaraokePref(u64,bool),
    Region(u64,u64,crate::region_gesture::Target,f64),
    Rate(u64,u64,f32,i32),
    Carry(u64,u64,crate::carry_line::Plan,Arc<AtomicU64>),
    AdoptCarryPreferences(u64,crate::carry_line::Config),
    LyricsCapabilities,
    AlignLyrics(u64,u64,Project,Vec<crate::lyrics_edit::Line>,crate::lyrics_align::Tier),
    RetryLrclib,
    ResolveLyrics(u64,u64,Project,crate::lyrics_resolution::Intent),
    SearchLyrics(u64,u64,String,f64),
    LyricsEnvelope(u64,u64,Project),
    SaveLyrics(u64, u64, PathBuf, Option<String>, Value, Option<String>),
    DetectBeats(u64, u64, Project, bool),
    AdoptMetronomePreferences(u64, crate::beat::Metronome),
    Metronome(u64, u64, crate::beat::Metronome, Option<crate::beat::Beats>),
    Training(u64, crate::training_audio::Phrase),
    CancelTraining(u64, u64),
    InputPrefs(u64, crate::microphone::Prefs),
    Output(String),
    RecoverOutput(u64, u64, AudioRecovery, String),
    ReadPublication(u64, u64, Publication),
    #[cfg(feature="ui-tests")]
    FailOwnedAudio(u64),
    #[cfg(feature = "ui-tests")]
    ProbeOwnedAudio(u64, SyncSender<std::result::Result<OwnedAudioProbe, String>>),
    Catalog(u64,Arc<AtomicU64>),
    Open(u64, PathBuf, Option<crate::beat::Metronome>, Option<crate::project_delete::Target>, Option<OpenCustomOverlay>, Option<OpenVoice>),
    Control(u64, String),
    RestoreSeek(u64,f64),
    Playback(u64,u64,String,Arc<AtomicBool>),
    Rename(u64, PathBuf, String, String, Option<String>),
    ImportLibrary(u64, crate::project_import::Input),
    Delete(u64, u64, bool, crate::project_delete::Target, Arc<AtomicU8>),
    ReplaceLanes(u64,u64,Project,Vec<PathBuf>,Arc<AtomicU64>),
}
pub struct Backend {
    provider_selected:Arc<AtomicU64>,
    provider_renderer:Arc<AtomicU64>,
    provider_pending:Arc<AtomicU64>,
    provider_retired:Arc<AtomicU64>,
    provider_gate:Arc<Mutex<()>>,
    provider_reserved:Arc<AtomicBool>,
    saves: save_worker::Service,
    carry_intent:Arc<AtomicU64>,
    playback_intent:Arc<AtomicU64>,
    lanes_intent: Arc<AtomicU64>,
    copy_handoff: Arc<AtomicU64>,
    catalog_intent: Arc<AtomicU64>,
    lyrics_search_intent: Arc<AtomicU64>,
    lyrics_align_intent: Arc<AtomicU64>,
    lyrics_preview_intent: Arc<AtomicU64>,
    beat_intent: Arc<AtomicU64>,
    training_intent: Arc<AtomicU64>,
    requests: Requests,
    events: Receiver<Event>,
    telemetry: Arc<Mutex<Option<(u64, Status)>>>,
    epoch: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Drop for Backend {
    fn drop(&mut self) {
        // Drain accepted explicit saves while native polling is still alive.
        // Capture yields to their memory intents even during application quit.
        self.saves.finish();
        self.alive.store(false, Ordering::Release);
        // Unit tests share one process, so only a real quit may stop ledger retries.
        if !cfg!(test) {crate::sync_dirty::begin_shutdown();}
        let _=self.requests.transport.try_send(Request::Wake);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
impl Backend {
    pub(crate) fn voice(&self, request: crate::voice::Request) -> Result<crate::voice::Responses> {
        self.voice_in_epoch(self.current_epoch(), request)
    }
    pub(crate) fn voice_in_epoch(&self, epoch: u64, request: crate::voice::Request) -> Result<crate::voice::Responses> {
        let (reply, responses) = mpsc::sync_channel(1);
        let _gate = self.provider_gate.lock().unwrap_or_else(|e| e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        self.provider_pending.fetch_add(1, Ordering::AcqRel);
        let lease = provider_control::PendingWork(self.provider_pending.clone(), self.requests.transport.clone());
        self.requests.try_send(Request::Voice(epoch, request, reply, lease))
            .map_err(|_| anyhow::anyhow!("Native command queue is full"))?;
        Ok(responses)
    }
    pub(crate) fn recover_voice_take(&self, song: String, take: String) -> Result<crate::voice::Responses> {
        let (reply, responses) = mpsc::sync_channel(1);
        self.requests.try_send(Request::RecoverVoiceTake(song, take, reply))
            .map_err(|_| anyhow::anyhow!("Native job queue is full"))?;
        Ok(responses)
    }

    pub(crate) fn microphone_transport(&self) -> capture::Transport {
        capture::Transport::new(self)
    }
    pub fn current_epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }
    pub fn new(text: Arc<gpui_kit::TextSystem>) -> Self {
        let (tx, rx) = mpsc::sync_channel(128);
        let (events, output) = mpsc::channel();
        let save_reanchors: save_worker::Reanchors = Arc::new(Mutex::new(vec![]));
        let saves = save_worker::Service::new(events.clone(), save_reanchors.clone());
        let telemetry = Arc::new(Mutex::new(None));
        let pending = telemetry.clone();
        let epoch = Arc::new(AtomicU64::new(0));
        let alive = Arc::new(AtomicBool::new(true));
        let e = epoch.clone();
        let a = alive.clone();
        let provider_selected=Arc::new(AtomicU64::new(crate::audio_devices::Provider::platform_default().code()));
        let provider_renderer=Arc::new(AtomicU64::new(1));
        let provider_pending=Arc::new(AtomicU64::new(0));
        let provider_retired=Arc::new(AtomicU64::new(0));
        let provider_gate=Arc::new(Mutex::new(()));
        let provider_reserved=Arc::new(AtomicBool::new(false));
        let playback_intent=Arc::new(AtomicU64::new(0));let playback_worker=playback_intent.clone();
        let training_intent = Arc::new(AtomicU64::new(0));
        let intent = training_intent.clone();
        let beat_intent = Arc::new(AtomicU64::new(0));
        let beat_cancel = beat_intent.clone();
        let lyrics_preview_intent = Arc::new(AtomicU64::new(0));
        let lyrics_preview = lyrics_preview_intent.clone();
        let lyrics_align_intent=Arc::new(AtomicU64::new(0));let lyrics_align=lyrics_align_intent.clone();
        let lyrics_search_intent=Arc::new(AtomicU64::new(0));let lyrics_search=lyrics_search_intent.clone();
        let copy_handoff=Arc::new(AtomicU64::new(0));let worker_handoff=copy_handoff.clone();
        let provider_args=(provider_selected.clone(),provider_renderer.clone(),provider_pending.clone(),provider_retired.clone(),provider_gate.clone(),provider_reserved.clone());
        let (jobs,jobs_rx)=jobs::mailboxes(provider_pending.clone(), tx.clone());let slots=jobs.slots.clone();
        let job_sender=jobs.clone();let transport=tx.clone();
        let owner_busy=Arc::new(AtomicBool::new(false));
        let worker=thread::Builder::new().name("native-transport".into()).spawn(move||{
            let (init,initialized)=mpsc::sync_channel(1);
            let jobs_args=(events.clone(),e.clone(),a.clone(),intent.clone(),provider_args.clone(),owner_busy.clone());
            let cleanup=job_sender.clone();
            let jobs_worker=thread::Builder::new().name("native-jobs".into()).spawn(move||{
                let (events,latest,alive,training,provider,busy)=jobs_args;
                jobs::run(jobs_rx,transport,init,events,latest,alive,text,training,beat_cancel,lyrics_preview,lyrics_align,lyrics_search,provider,busy,slots,cleanup);
            }).expect("spawn native jobs coordinator");
            let result=std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if let Ok((uid,state))=initialized.recv(){
                transport_actor::run(rx,job_sender.clone(),events,e,a.clone(),pending,intent,worker_handoff,save_reanchors,playback_worker,provider_args.0,provider_args.2,provider_args.3,uid,state,owner_busy);
            }
            }));
            let _=job_sender.send(jobs::Job::Shutdown);let _=jobs_worker.join();
            if let Err(payload)=result{std::panic::resume_unwind(payload);}
        }).expect("spawn native transport actor");
        Self {
            provider_selected,provider_renderer,provider_pending,provider_retired,provider_gate,provider_reserved,
            saves,
            carry_intent:Arc::new(AtomicU64::new(0)),
            playback_intent,
            lanes_intent:Arc::new(AtomicU64::new(0)),
            copy_handoff,
            catalog_intent: Arc::new(AtomicU64::new(0)),
            lyrics_align_intent,
            lyrics_search_intent,
            lyrics_preview_intent,
            beat_intent,
            training_intent,
            requests: Requests{admitted:Arc::new(AtomicU64::new(0)),transport:tx,jobs,alive:alive.clone()},
            events: output,
            telemetry,
            epoch,
            alive,
            worker: Some(worker),
        }
    }
    pub fn drain(&self) -> Vec<Event> {
        let mut events: Vec<Event> = self.events.try_iter().collect();
        if let Some((epoch, status)) = self
            .telemetry
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            events.push(Event::Status(epoch, status));
        }
        events
    }
    /// Mirror only renderer leases that can own playback output. Ordinary
    /// independent Settings input preview is deliberately not such a lease.
    pub fn provider_renderer_busy(&self,busy:bool)->u64 {
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        let old=self.provider_renderer.load(Ordering::Acquire);
        if (old&1!=0)==busy{return old;}
        let next=((old>>1)+1)*2+u64::from(busy);self.provider_renderer.store(next,Ordering::Release);
        // An idle transport has no timer. Renderer lease changes must wake it
        // so Settings receives the new provider eligibility revision.
        // Test-only negative control for omitting the explicit wake.
        #[cfg(test)]
        if std::env::var_os("SINGZ_C17_SUPPRESS_RENDERER_WAKE").is_some(){return next;}
        let _=self.requests.transport.try_send(Request::Wake);
        next
    }
    pub fn provider(&self,serial:u64,expected_revision:u64,expected_epoch:u64,provider:crate::audio_devices::Provider)->Result<()> {
        anyhow::ensure!(serial>0&&expected_epoch==self.current_epoch(),"Audio provider eligibility changed");
        let renderer=self.provider_renderer.load(Ordering::Acquire);
        anyhow::ensure!(renderer&1==0,"Release renderer playback leases before changing provider");
        self.requests.try_send(Request::Provider(serial,expected_revision,expected_epoch,renderer,provider)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    /// Negative-control adapter: exercise the unchanged worker admission using
    /// its actual renderer fence. This never changes owner or renderer state.
    #[cfg(feature="ui-tests")]
    pub fn probe_provider_worker(&self,serial:u64,expected_revision:u64,expected_epoch:u64,provider:crate::audio_devices::Provider)->Result<()> {
        anyhow::ensure!(serial>0,"Invalid provider probe identifier");
        let renderer=self.provider_renderer.load(Ordering::Acquire);
        self.requests.try_send(Request::Provider(serial,expected_revision,expected_epoch,renderer,provider)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    fn ownership_send(&self,request:Request)->Result<()> {
        self.provider_pending.fetch_add(1,Ordering::AcqRel);
        if self.requests.try_send(request).is_err(){self.provider_pending.fetch_sub(1,Ordering::AcqRel);bail!("Native command queue is full");}Ok(())
    }
    pub fn karaoke_pref(&self,sequence:u64,enabled:bool)->Result<()> {
        self.requests.try_send(Request::KaraokePref(sequence,enabled)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn input_prefs(&self, sequence: u64, prefs: crate::microphone::Prefs) -> Result<()> {
        self.requests
            .try_send(Request::InputPrefs(sequence, prefs))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn inventory(&self) {
        let _ = self.requests.try_send(Request::Inventory);
    }
    pub fn output(&self, uid: String) -> Result<()> {
        self.requests
            .try_send(Request::Output(uid))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn restore_seek(&self,epoch:u64,position:f64)->Result<()> {
        self.requests.try_send(Request::RestoreSeek(epoch,position)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn recover_output(&self, epoch: u64, serial: u64, request: AudioRecovery, uid: String) -> Result<()> {
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        self.ownership_send(Request::RecoverOutput(epoch,serial,request,uid))
    }
    pub fn read_publication(&self, epoch: u64, serial: u64, publication: Publication) -> Result<()> {
        #[cfg(feature = "ui-tests")]
        if std::env::var_os("SINGZ_GPUI_PUBLICATION_DISPATCH_FAIL").is_some() {
            anyhow::ensure!(std::env::var("SINGZ_MUTE").as_deref() == Ok("1"), "Fault injection requires muted test audio");
            bail!("Native publication dispatch refused by test");
        }
        self.requests.try_send(Request::ReadPublication(epoch, serial, publication)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    #[cfg(feature="ui-tests")]
    pub fn fail_owned_audio(&self, epoch: u64) -> Result<()> {
        anyhow::ensure!(std::env::var("SINGZ_MUTE").as_deref()==Ok("1"), "Fault injection requires muted test audio");
        self.requests.try_send(Request::FailOwnedAudio(epoch)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    /// A fresh native status command, read before host status admission. It
    /// neither consults the UI's cached status nor changes helper ownership.
    #[cfg(feature = "ui-tests")]
    pub fn probe_owned_audio(&self, epoch: u64) -> Result<Receiver<std::result::Result<OwnedAudioProbe, String>>> {
        anyhow::ensure!(std::env::var("SINGZ_MUTE").as_deref()==Ok("1"), "Native probe requires muted test audio");
        let (tx, rx) = mpsc::sync_channel(1);
        self.requests.try_send(Request::ProbeOwnedAudio(epoch, tx)).map_err(|_|anyhow::anyhow!("Native command queue is full"))?;
        Ok(rx)
    }
    pub fn catalog(&self) {
        let serial=self.catalog_intent.fetch_add(1,Ordering::AcqRel)+1;
        let _ = self.requests.try_send(Request::Catalog(serial,self.catalog_intent.clone()));
    }
    pub fn catalog_current(&self,serial:u64)->bool{self.catalog_intent.load(Ordering::Acquire)==serial}
    pub fn open(&self, path: PathBuf) -> Result<u64> {
        self.open_with_metronome(path, None)
    }
    /// Capture the visible app preference when this navigation begins. A legacy
    /// project inherits it even if a preceding Opened adoption is still queued.
    pub fn open_with_metronome(
        &self,
        path: PathBuf,
        fallback: Option<crate::beat::Metronome>,
    ) -> Result<u64> {
        self.open_request(path,fallback,None,None,None)
    }
    /// Only original-folder identity is required: a failed deletion may have
    /// been refused precisely because its metadata was independently edited.
    pub fn open_after_delete(&self,path:PathBuf,fallback:Option<crate::beat::Metronome>,confirmed:crate::project_delete::Target)->Result<u64> {
        self.open_request(path,fallback,Some(confirmed),None,None)
    }
    pub fn open_with_overlay(&self,path:PathBuf,fallback:Option<crate::beat::Metronome>,confirmed:Option<crate::project_delete::Target>,overlay:Option<OpenCustomOverlay>,voice_owner:Option<OpenVoice>)->Result<u64> {
        self.open_request(path,fallback,confirmed,overlay,voice_owner)
    }
    fn open_request(&self,path:PathBuf,fallback:Option<crate::beat::Metronome>,confirmed:Option<crate::project_delete::Target>,overlay:Option<OpenCustomOverlay>,voice_owner:Option<OpenVoice>)->Result<u64> {
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        let previous = self.epoch.fetch_add(1, Ordering::AcqRel);
        let epoch = previous + 1;
        if self
            .ownership_send(Request::Open(epoch, path, fallback, confirmed, overlay, voice_owner))
            .is_err()
        {
            self.epoch.store(previous, Ordering::Release);
            bail!("Native command queue is full")
        }
        Ok(epoch)
    }
    /// Only the current Root Opened handler may adopt this already-visible
    /// preference, after preserving its global grid-view choice. Worker prepare
    /// alone is insufficient: its Opened may be rejected by a newer load epoch.
    pub fn adopt_metronome_preferences(
        &self,
        epoch: u64,
        met: crate::beat::Metronome,
    ) -> Result<()> {
        crate::beat::commands(&met, None)?;
        self.requests
            .try_send(Request::AdoptMetronomePreferences(epoch, met))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn rename(&self, dir: PathBuf, expected: String, name: String, voice_owner: Option<String>) -> Result<u64> {
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        // Revoking the previous load epoch cancels analysis before joining it.
        let previous = self.epoch.fetch_add(1, Ordering::AcqRel);
        let epoch = previous + 1;
        if self
            .ownership_send(Request::Rename(epoch, dir, expected, name, voice_owner))
            .is_err()
        {
            self.epoch.store(previous, Ordering::Release);
            bail!("Native command queue is full")
        }
        Ok(epoch)
    }
    pub fn import_library(&self,project:&Project,root:PathBuf,mode:crate::project_import::Mode)->Result<u64>{
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        let input=crate::project_import::Input{source:project.dir.clone(),root,expected_project:project.metadata_hash.clone(),expected_lyrics:project.lyrics_fingerprint.clone(),mode,voice_owner:project.voice_song_id.clone()};
        // Revocation cancels every source-bound worker before a Move releases
        // its helper handles and changes the active directory.
        let previous=self.epoch.load(Ordering::Acquire);let epoch=previous+1;
        if mode==crate::project_import::Mode::Copy{self.copy_handoff.store(epoch,Ordering::Release);}
        if self.epoch.compare_exchange(previous,epoch,Ordering::AcqRel,Ordering::Acquire).is_err(){
            let _=self.copy_handoff.compare_exchange(epoch,0,Ordering::AcqRel,Ordering::Acquire);bail!("Project changed before Add to library could start");
        }
        if self.ownership_send(Request::ImportLibrary(epoch,input)).is_err(){
            let _=self.epoch.compare_exchange(epoch,previous,Ordering::AcqRel,Ordering::Acquire);
            let _=self.copy_handoff.compare_exchange(epoch,0,Ordering::AcqRel,Ordering::Acquire);bail!("Native command queue is full");
        }
        Ok(epoch)
    }
    pub fn inspect_delete(&self, root:PathBuf, dir:PathBuf, serial:u64)->Result<()> {
        anyhow::ensure!(self.alive.load(Ordering::Acquire), "Native backend has stopped");
        self.requests.try_send(Request::InspectDelete(root,dir,serial)).map_err(|_|anyhow::anyhow!("Project inspection queue is full"))
    }
    /// The host captures whether the accepted target owns the loaded song,
    /// including a private working copy anchored to that saved destination.
    pub fn delete(&self, target:crate::project_delete::Target, serial:u64, loaded_target:bool)->Result<(u64,bool)> {
        anyhow::ensure!(self.alive.load(Ordering::Acquire), "Native backend has stopped");
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        self.provider_pending.fetch_add(1,Ordering::AcqRel);
        let mut armed_packet=None;
        let admitted=admit_delete_request(&self.requests,&self.epoch,loaded_target,|epoch,armed|{armed_packet=Some(armed.clone());Request::Delete(serial,epoch,loaded_target,target,armed)});
        let epoch=match admitted {Ok(epoch)=>epoch,Err(error)=>{if !armed_packet.is_some_and(|armed|armed.load(Ordering::Acquire)==2){self.provider_pending.fetch_sub(1,Ordering::AcqRel);}return Err(error);}};
        Ok((epoch,loaded_target))
    }
    pub fn save(
        &self,
        epoch: u64,
        seq: u64,
        project: &Project,
        mix: crate::project_store::Mix,
    ) -> Result<()> {
        anyhow::ensure!(self.alive.load(Ordering::Acquire), "Native backend has stopped");
        self.saves.save(epoch, seq, project, mix)
    }
    pub fn rate(&self,epoch:u64,serial:u64,rate:f32,transpose:i32)->Result<()> {
        anyhow::ensure!(rate.is_finite()&&(0.5..=1.5).contains(&rate)&&(-24..=24).contains(&transpose),"Invalid tempo or transpose request");
        self.requests.try_send(Request::Rate(epoch,serial,rate,transpose)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn carry(&self,epoch:u64,serial:u64,plan:crate::carry_line::Plan)->Result<()> {
        plan.commands()?;let old=self.carry_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::Carry(epoch,serial,plan,self.carry_intent.clone())).is_err(){let _=self.carry_intent.compare_exchange(serial,old,Ordering::AcqRel,Ordering::Acquire);bail!("Native command queue is full");}Ok(())
    }
    pub fn adopt_carry_preferences(&self,epoch:u64,config:crate::carry_line::Config)->Result<()> {
        config.validate()?;self.requests.try_send(Request::AdoptCarryPreferences(epoch,config)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn replace_lanes(&self,epoch:u64,serial:u64,candidate:Project)->Result<()> {self.add_tracks(epoch,serial,candidate,vec![])}
    pub fn add_tracks(&self,epoch:u64,serial:u64,candidate:Project,paths:Vec<PathBuf>)->Result<()> {
        anyhow::ensure!(paths.len()<=256,"Choose at most 256 audio files per Add operation");
        anyhow::ensure!(serial>0&&epoch==self.epoch.load(Ordering::Acquire),"Track edit belongs to a retired project");
        let old=self.lanes_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::ReplaceLanes(epoch,serial,candidate,paths,self.lanes_intent.clone())).is_err(){let _=self.lanes_intent.compare_exchange(serial,old,Ordering::AcqRel,Ordering::Acquire);bail!("Native command queue is full");}
        Ok(())
    }
    pub fn save_lyrics(&self, epoch:u64, serial:u64, project:&Project, lines:Value,credit:Option<String>) -> Result<()> {
        self.requests.try_send(Request::SaveLyrics(epoch,serial,project.dir.clone(),project.lyrics_fingerprint.clone(),lines,credit))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn lyrics_envelope(&self,epoch:u64,serial:u64,project:&Project)->Result<()> {
        let old=self.lyrics_preview_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::LyricsEnvelope(epoch,serial,project.clone())).is_err(){self.lyrics_preview_intent.store(old,Ordering::Release);bail!("Native command queue is full");}
        Ok(())
    }
    pub fn cancel_lyrics_preview(&self){self.lyrics_preview_intent.store(0,Ordering::Release);}
    pub fn align_lyrics(&self,epoch:u64,serial:u64,project:&Project,draft:Vec<crate::lyrics_edit::Line>,tier:crate::lyrics_align::Tier)->Result<()> {
        let old=self.lyrics_align_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::AlignLyrics(epoch,serial,project.clone(),draft,tier)).is_err(){self.lyrics_align_intent.store(old,Ordering::Release);bail!("Native command queue is full");}Ok(())
    }
    pub fn cancel_lyrics_alignment(&self){self.lyrics_align_intent.store(0,Ordering::Release);}
    pub fn retry_lrclib(&self)->Result<()> {
        self.requests.try_send(Request::RetryLrclib).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn resolve_lyrics(&self,epoch:u64,serial:u64,project:&Project,intent:crate::lyrics_resolution::Intent)->Result<()> {
        let old=self.lyrics_align_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::ResolveLyrics(epoch,serial,project.clone(),intent)).is_err(){let _=self.lyrics_align_intent.compare_exchange(serial,old,Ordering::AcqRel,Ordering::Acquire);bail!("Native command queue is full");}Ok(())
    }
    pub fn search_lyrics(&self,epoch:u64,serial:u64,query:String,duration:f64)->Result<()> {
        let old=self.lyrics_search_intent.swap(serial,Ordering::AcqRel);
        if self.requests.try_send(Request::SearchLyrics(epoch,serial,query,duration)).is_err(){let _=self.lyrics_search_intent.compare_exchange(serial,old,Ordering::AcqRel,Ordering::Acquire);bail!("Native command queue is full");}Ok(())
    }
    pub fn cancel_lyrics_search(&self){self.lyrics_search_intent.store(0,Ordering::Release);}

    pub fn lyrics_capabilities(&self){let _=self.requests.try_send(Request::LyricsCapabilities);}
    pub fn metronome(
        &self,
        epoch: u64,
        serial: u64,
        met: crate::beat::Metronome,
        beat: Option<crate::beat::Beats>,
    ) -> Result<()> {
        self.requests
            .try_send(Request::Metronome(epoch, serial, met, beat))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn detect_beats(&self, epoch: u64, serial: u64, project: &Project, explicit: bool) -> Result<()> {
        let old = self.beat_intent.swap(serial, Ordering::AcqRel);
        if self.requests.try_send(Request::DetectBeats(epoch, serial, project.clone(), explicit)).is_err() {
            self.beat_intent.store(old, Ordering::Release);
            bail!("Native command queue is full");
        }
        Ok(())
    }
    pub fn cancel_beat_detection(&self) {self.beat_intent.store(0, Ordering::Release);}
    pub fn playback(&self,epoch:u64,serial:u64,command:String)->Result<()> {
        validate_playback_command(&command)?;
        admit_playback_request(&self.requests,&self.playback_intent,serial,|armed|Request::Playback(epoch,serial,command,armed))
    }
    pub fn region(&self,epoch:u64,serial:u64,target:crate::region_gesture::Target,duration:f64)->Result<()> {
        self.requests.try_send(Request::Region(epoch,serial,target,duration)).map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn control(&self, epoch: u64, command: String) -> Result<()> {
        self.requests
            .try_send(Request::Control(epoch, command))
            .map_err(|_|anyhow::anyhow!("Native command queue is full"))
    }
    pub fn training_phrase(
        &self,
        epoch: u64,
        phrase: &crate::training_audio::Phrase,
    ) -> Result<()> {
        phrase.command()?;
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        let previous = self
            .training_intent
            .swap(phrase.generation, Ordering::AcqRel);
        if self
            .ownership_send(Request::Training(epoch, phrase.clone()))
            .is_err()
        {
            let _ = self.training_intent.compare_exchange(
                phrase.generation,
                previous,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
            bail!("Native command queue is full");
        }
        Ok(())
    }
    pub fn cancel_training(&self, epoch: u64, generation: u64) -> Result<()> {
        anyhow::ensure!(generation > 0, "Invalid training generation");
        let _gate=self.provider_gate.lock().unwrap_or_else(|e|e.into_inner());
        provider_control::owner_admission(&self.provider_reserved)?;
        let _ = self.training_intent.compare_exchange(
            generation,
            0,
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        self.ownership_send(Request::CancelTraining(epoch,generation))
    }
}
#[cfg(test)]
fn inspect_delete_requests(requests:Receiver<(PathBuf,PathBuf,u64)>,events:mpsc::Sender<Event>,alive:Arc<AtomicBool>) {
    while alive.load(Ordering::Acquire) {
        match requests.recv_timeout(Duration::from_millis(20)) {
            Ok((root,dir,serial))=>{
                if !alive.load(Ordering::Acquire){break;}
                let result = crate::project_delete::inspect_for_confirmation(
                    &root, &dir, &crate::audio_devices::directory(), &|| !alive.load(Ordering::Acquire),
                ).map_err(|e|format!("{e:#}"));
                if alive.load(Ordering::Acquire){let _=events.send(Event::DeleteInspected(serial,result));}
            }
            Err(mpsc::RecvTimeoutError::Disconnected)=>break,
            Err(_)=>{}
        }
    }
}
fn delete_cancelled(was_loaded:bool,epoch:u64,latest:&AtomicU64,alive:&AtomicBool)->bool {
    !alive.load(Ordering::Acquire)||(was_loaded&&latest.load(Ordering::Acquire)!=epoch)
}
/// A rejected bounded-queue send cannot revoke an in-flight playback receipt.
fn admit_playback_request<T>(requests:&impl RequestQueue<T>,intent:&AtomicU64,serial:u64,make:impl FnOnce(Arc<AtomicBool>)->T)->Result<()> {
    let armed=Arc::new(AtomicBool::new(false));
    requests.try_request(make(armed.clone())).map_err(|_|anyhow::anyhow!("Native command queue is full"))?;
    // Publish only after admission: a failed send cannot transiently cancel an
    // in-flight receipt. The consumer cannot run this packet before publication.
    intent.fetch_max(serial,Ordering::AcqRel);
    armed.store(true,Ordering::Release);Ok(())
}
/// Admit before revoking playback. A failed bounded-queue send must not expose
/// even a transient new epoch to the running connection or project workers.
fn admit_delete_request<T>(requests:&impl RequestQueue<T>,latest:&AtomicU64,advance:bool,make:impl FnOnce(u64,Arc<AtomicU8>)->T)->Result<u64> {
    let previous=latest.load(Ordering::Acquire);
    let epoch=if advance{previous.checked_add(1).context("Native project epoch exhausted")?}else{previous};
    let armed=Arc::new(AtomicU8::new(0));
    requests.try_request(make(epoch,armed.clone())).map_err(|_|anyhow::anyhow!("Native command queue is full"))?;
    if advance&&latest.compare_exchange(previous,epoch,Ordering::AcqRel,Ordering::Acquire).is_err(){
        armed.store(2,Ordering::Release);bail!("Project changed before deletion could start");
    }
    armed.store(1,Ordering::Release);Ok(epoch)
}
fn prepare_lane_candidate(candidate:&mut Project,previous:&[crate::tracks::Lane],stamps:&[(u64,std::time::SystemTime)],cancel:&impl Fn()->bool)->Result<()> {
    anyhow::ensure!(previous.len()==stamps.len(),"Loaded track source identities are unavailable; reopen this project");
    anyhow::ensure!(candidate.lane_specs.len()<=crate::tracks::MAX_ACTIVE_LANES,"The native player supports at most sixteen active tracks");
    candidate.empty_tracks=candidate.lane_specs.is_empty();
    if candidate.empty_tracks{candidate.carry.enabled=false;candidate.original=false;candidate.looping=false;candidate.selection=None;candidate.view=None;candidate.vocal_stamp=None;candidate.vocal_duration=None;}
    let mut slots=std::collections::HashSet::new();let mut ids=std::collections::HashSet::new();let mut captured=vec![];
    for lane in &mut candidate.lane_specs {
        anyhow::ensure!(!cancel(),"Track replacement cancelled");
        anyhow::ensure!(lane.slot<crate::tracks::LANE_SLOTS&&slots.insert(lane.slot)&&ids.insert(lane.id.clone()),"Duplicate track ID or control slot");
        if lane.custom{crate::tracks::validate_custom_id(&lane.id)?;anyhow::ensure!(lane.slot>=crate::tracks::BUILTIN_SLOTS,"Custom track overlaps a built-in role");}
        else{anyhow::ensure!(previous.iter().any(|old|!old.custom&&old.id==lane.id&&old.slot==lane.slot),"Track edit cannot introduce a built-in role");}
        lane.file=lane.file.canonicalize().context("Custom track source is unavailable")?;
        anyhow::ensure!(lane.file.is_file(),"Track source is not a file");
        let current=crate::project_analysis::stamp(&lane.file)?;
        if let Some((index,old))=previous.iter().enumerate().find(|(_,old)|old.id==lane.id){
            anyhow::ensure!(old.slot==lane.slot&&old.file==lane.file&&current==stamps[index],"Loaded track audio changed outside this app; reopen before editing tracks");
        }
        captured.push(current);
    }
    for old in previous.iter().filter(|lane|!lane.custom){anyhow::ensure!(candidate.lane_specs.iter().any(|lane|lane.id==old.id),"Built-in tracks cannot be removed");}
    candidate.lanes=candidate.lane_specs.iter().map(|lane|(lane.slot,lane.file.clone())).collect();candidate.lane_stamps=captured;
    native_lane_sources(candidate)?;Ok(())
}
fn prevalidate_new_tracks(candidate:&mut Project,previous:&[crate::tracks::Lane],paths:&[PathBuf],cancel:&impl Fn()->bool)->Result<()> {
    prevalidate_new_tracks_using(candidate,previous,paths,cancel,|path,cancel|measure_new_track(path,cancel,&crate::audio_devices::helper()))
}
fn prevalidate_new_tracks_using(candidate:&mut Project,previous:&[crate::tracks::Lane],paths:&[PathBuf],cancel:&impl Fn()->bool,mut measure:impl FnMut(&Path,&dyn Fn()->bool)->Result<PathBuf>)->Result<()> {
    let requested=std::mem::take(&mut candidate.lane_specs);
    let mut additions:Vec<_>=requested.iter().filter(|lane|!previous.iter().any(|old|old.id==lane.id)).map(|lane|lane.file.clone()).collect();additions.extend_from_slice(paths);
    anyhow::ensure!(additions.len()<=256,"Choose at most 256 audio files per Add operation");
    candidate.lane_specs=requested.into_iter().filter(|lane|previous.iter().any(|old|old.id==lane.id)).collect();
    let mut failures=vec![];
    let several=additions.len()>1;
    let named=|path:&Path,copy:String|match path.file_name() {
        Some(name) if several=>format!("{}: {copy}",name.to_string_lossy()),
        _=>copy,
    };
    for path in additions {
        anyhow::ensure!(!cancel(),"Track replacement cancelled");
        if candidate.lane_specs.len()>=crate::tracks::MAX_ACTIVE_LANES{failures.push(format!("Could not add {}: sixteen active tracks are already loaded.",path.display()));continue;}
        let file = match measure(&path, cancel) {
            Ok(file) => file,
            Err(error) => {
                anyhow::ensure!(!cancel(), "Track replacement cancelled");
                failures.push(crate::i18n::error_copy(&error, "tracks").map(|copy| named(&path, copy)).unwrap_or_else(|| {
                    let message = crate::i18n::tv("app.tracks.decodeFailed", &[
                        ("name", path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned()),
                    ]);
                    format!("{message} {error:#}")
                }));
                continue;
            }
        };
        anyhow::ensure!(!cancel(), "Track replacement cancelled");
        let accepted = crate::tracks::new_custom(path.clone(), &candidate.lane_specs).map(|mut lane| {
            lane.file = file;
            lane
        });
        match accepted {
            Ok(lane)=>{candidate.gain[lane.slot]=1.;candidate.muted[lane.slot]=false;candidate.solo[lane.slot]=false;candidate.lane_specs.push(lane);}
            Err(error) => {
                anyhow::ensure!(!cancel(), "Track replacement cancelled");
                failures.push(crate::i18n::error_copy(&error, "tracks").map(|copy| named(&path, copy))
                    .unwrap_or_else(|| format!("Could not add {}: {error:#}", path.display())));
            }
        }
    }
    anyhow::ensure!(candidate.lane_specs!=previous,"{}",if failures.is_empty(){"No track changes were requested.".into()}else{failures.join("\n")});
    candidate.track_warnings.extend(failures);Ok(())
}
struct MeasureProcess {
    child: Child,
    done: bool,
    #[cfg(unix)]
    pid_reserved: bool,
}
#[cfg(unix)]
fn kill_measure_group(pid: u32) -> bool {
    // process_group(0) gives this invocation its own group. The unreaped
    // direct child reserves this numeric PID until all group signals finish.
    unsafe { libc::kill(-(pid as libc::pid_t), libc::SIGKILL) == 0 }
}
impl MeasureProcess {
    fn exit_status(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt;
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.child.id() as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.kind() == std::io::ErrorKind::Interrupted {
                    return Ok(None);
                }
                if error.raw_os_error() == Some(libc::ECHILD) {
                    // An external reaper would revoke our PID ownership. Never
                    // fall back to signaling an ID that the OS may reuse.
                    self.pid_reserved = false;
                }
                return Err(error);
            }
            if unsafe { info.si_pid() } == 0 {
                return Ok(None);
            }
            let status = unsafe { info.si_status() };
            let raw = match info.si_code {
                libc::CLD_EXITED => status << 8,
                libc::CLD_KILLED => status,
                libc::CLD_DUMPED => status | 0x80,
                _ => return Ok(None),
            };
            return Ok(Some(std::process::ExitStatus::from_raw(raw)));
        }
        #[cfg(not(unix))]
        self.child.try_wait()
    }
}
impl Drop for MeasureProcess {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            if !self.pid_reserved {
                return;
            }
            // WNOWAIT above leaves the group leader unreaped, including on
            // success. No unrelated process can acquire its PID while a late
            // descendant is being retired. Reaping is strictly the final step.
            let mut group_live = kill_measure_group(self.child.id());
            if !self.done {
                let _ = self.child.kill();
            }
            let deadline = Instant::now() + Duration::from_millis(100);
            while group_live && Instant::now() < deadline {
                group_live = kill_measure_group(self.child.id());
                if group_live {
                    thread::sleep(Duration::from_millis(5));
                }
            }
            let _ = self.child.wait();
            self.pid_reserved = false;
        }
        #[cfg(not(unix))]
        {
            // Windows Child operations use the owned process handle. Pipe
            // readiness remains bounded independently of descendants.
            if !self.done {
                let _ = self.child.kill();
            }
            let _ = self.child.wait();
        }
    }
}
fn measure_stdout_ready(output: &std::process::ChildStdout) -> std::io::Result<bool> {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        #[repr(C)]
        struct PollFd {
            fd: i32,
            events: i16,
            revents: i16,
        }
        #[cfg(target_os = "macos")]
        type Nfds = u32;
        #[cfg(not(target_os = "macos"))]
        type Nfds = usize;
        unsafe extern "C" {
            fn poll(fds: *mut PollFd, nfds: Nfds, timeout: i32) -> i32;
        }
        let mut fd = PollFd {
            fd: output.as_raw_fd(),
            events: 1,
            revents: 0,
        };
        let result = unsafe { poll(&mut fd, 1, 0) };
        if result >= 0 {
            return Ok(result > 0);
        }
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::Interrupted {
            return Ok(false);
        }
        return Err(error);
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn PeekNamedPipe(
                pipe: *mut std::ffi::c_void,
                buffer: *mut std::ffi::c_void,
                size: u32,
                read: *mut u32,
                available: *mut u32,
                left: *mut u32,
            ) -> i32;
        }
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                output.as_raw_handle(),
                std::ptr::null_mut(),
                0,
                std::ptr::null_mut(),
                &mut available,
                std::ptr::null_mut(),
            )
        } != 0
        {
            return Ok(available > 0);
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(109) {
            return Ok(true);
        }
        return Err(error);
    }
    #[cfg(not(any(unix, windows)))]
    Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "Native validation pipe polling unavailable",
    ))
}
fn measure_new_track(path: &Path, cancel: &dyn Fn() -> bool, helper: &Path) -> Result<PathBuf> {
    anyhow::ensure!(!cancel(), "Track replacement cancelled");
    let source = path.canonicalize().context(crate::i18n::UserError::new(
        "main.error.couldNotReadFile",
        "Track file is unavailable",
    ))?;
    let before = crate::project_analysis::stamp(&source)?;
    anyhow::ensure!(
        source.is_file(),
        crate::i18n::UserError::new("main.error.notAFile", "Track file is not an ordinary file"),
    );
    anyhow::ensure!(
        before.0 > 0 && before.0 <= 2 * 1024 * 1024 * 1024,
        "Track file must be an ordinary nonempty file of at most 2 GiB"
    );
    let mut command = Command::new(helper);
    command
        .arg("--measure-input")
        .arg(&source)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000200);
    }
    let mut child = command
        .spawn()
        .context("Cannot validate audio; rebuild the native helper")?;
    if let Some(stderr) = child.stderr.take() {
        crate::diagnostics::child_stderr("audio-process", stderr);
    }
    let mut process = MeasureProcess {
        child,
        done: false,
        #[cfg(unix)]
        pid_reserved: true,
    };
    let mut output = process
        .child
        .stdout
        .take()
        .context("Missing native audio validation output")?;
    // Read only after OS readiness, on this worker. No blocking reader thread
    // can outlive cancellation when a descendant inherits or escapes with stdout.
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 4096];
    let mut eof = false;
    let deadline = Instant::now() + Duration::from_secs(45);
    let mut receipt_deadline = None;
    loop {
        anyhow::ensure!(!cancel(), "Track replacement cancelled");
        anyhow::ensure!(
            Instant::now() < deadline,
            "Native audio validation timed out"
        );
        if !eof && measure_stdout_ready(&output)? {
            match output.read(&mut buffer) {
                Ok(0) => eof = true,
                Ok(count) => {
                    anyhow::ensure!(
                        bytes.len() + count <= 16384,
                        "Native audio validation output exceeded its bound"
                    );
                    bytes.extend_from_slice(&buffer[..count]);
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == std::io::ErrorKind::BrokenPipe => eof = true,
                Err(error) => return Err(error.into()),
            }
        }
        if let Some(status) = process.exit_status()? {
            anyhow::ensure!(
                status.success(),
                "Native decoder could not read this audio file ({status})"
            );
            if eof {
                break;
            }
            let end =
                *receipt_deadline.get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
            anyhow::ensure!(
                Instant::now() < end,
                "Missing native audio validation receipt"
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
    let value: Value =
        serde_json::from_slice(&bytes).context("Invalid native audio validation receipt")?;
    let rate = value["sampleRate"]
        .as_u64()
        .filter(|rate| *rate > 0 && *rate <= 768000)
        .context("Invalid native audio sample rate")?;
    let frames = value["frames"]
        .as_u64()
        .filter(|frames| *frames > 0)
        .context("Native audio contains no samples")?;
    anyhow::ensure!(
        value["protocol"] == 1
            && value["ok"] == true
            && value["channels"]
                .as_u64()
                .is_some_and(|n| (1..=64).contains(&n))
            && frames <= rate * 3600
            && value["rms"]
                .as_f64()
                .is_some_and(|n| n.is_finite() && n >= 0.),
        "Invalid or overlong native audio validation"
    );
    anyhow::ensure!(
        !cancel() && crate::project_analysis::stamp(&source)? == before,
        "Track source changed during validation"
    );
    process.done = true;
    Ok(source)
}
fn hex_utf8(text:&str)->String{use std::fmt::Write;let mut hex=String::with_capacity(text.len()*2);for byte in text.bytes(){let _=write!(&mut hex,"{byte:02x}");}hex}
#[cfg(test)]
fn lane_transaction(candidate: &Project) -> Result<Vec<String>> {
    runtime_lane_transaction(&native_lane_sources(candidate)?)
}
fn runtime_lane_transaction(sources: &[(String, PathBuf)]) -> Result<Vec<String>> {
    anyhow::ensure!(sources.len() <= crate::tracks::MAX_ACTIVE_LANES, "Too many native lanes");
    let mut commands=vec![format!("lanes-begin {}",sources.len())];
    for(id,path)in sources{let path=path.to_str().context("Track path must be UTF-8")?;
        anyhow::ensure!(path.len()<=1800&&!path.chars().any(char::is_control)&&!id.chars().any(char::is_control),"Track source exceeds native command limits");
        commands.push(format!("lanes-add {} {}",hex_utf8(id),hex_utf8(path)));
    }Ok(commands)
}
fn lane_ids_from(value:&Value)->Result<Vec<String>>{
    let Some(ids)=value.get("laneIds") else {return Ok(Vec::new());};
    let ids=ids.as_array().context("Invalid native lane IDs")?;
    anyhow::ensure!(ids.len()<=crate::tracks::MAX_ACTIVE_LANES,"Too many native lane IDs");
    let mut unique=std::collections::HashSet::new();
    ids.iter().map(|id|{
        let id=id.as_str().filter(|id|!id.is_empty()&&id.len()<=128).context("Invalid native lane ID")?.to_owned();
        anyhow::ensure!(unique.insert(id.clone()),"Duplicate native lane ID");
        Ok(id)
    }).collect()
}
pub(super) fn lane_ids_match(expected:&[String],actual:&[String])->bool{
    let matches=expected==actual;
    if !matches {
        crate::diagnostics::event(
            "audio",
            format!("Rejected native status with lane identity mismatch (expected {}, received {})",expected.len(),actual.len()),
            crate::diagnostics::Level::Warn,
        );
    }
    matches
}
fn waveform_sources_from(value: &Value, lane_count: usize) -> Vec<String> {
    value["waveformSources"].as_array().filter(|rows| rows.len() == lane_count)
        .map(|rows| rows.iter().map(|row| row.as_str().filter(|stamp| stamp.len() <= 168)
            .unwrap_or_default().to_owned()).collect()).unwrap_or_default()
}

fn peaks_from(value:&Value,allow_legacy:bool)->Result<Vec<Vec<f32>>>{
    let Some(rows)=value["peaks"].as_array()else{return Ok(Vec::new());};
    if rows.is_empty(){return Ok(Vec::new());}
    let Some(validity)=value["peaksValid"].as_array()else{
        anyhow::ensure!(allow_legacy,"Native waveform rows have no validity mask");
        return Ok(rows.iter().map(parse_peak_row).collect());
    };
    anyhow::ensure!(validity.len()==rows.len(),"Native waveform validity mask has the wrong lane count");
    rows.iter().zip(validity).map(|(row,valid)|{
        match valid.as_bool().context("Invalid native waveform validity mask")? {
            true=>Ok(parse_peak_row(row)),
            false=>Ok(Vec::new()),
        }
    }).collect()
}
fn parse_peak_row(row:&Value)->Vec<f32>{
    row.as_array().map(|values|values.iter().map(|n|n.as_f64().unwrap_or(0.) as f32).collect()).unwrap_or_default()
}
enum LaneReplaceFailure {Refused(String),Disconnected(String),Committed(String)}

enum CarryFailure {
    Cancelled,
    Transaction(LaneReplaceFailure),
}

impl CarryFailure {
    fn command(error: anyhow::Error, fault: impl FnOnce(anyhow::Error) -> LaneReplaceFailure) -> Self {
        if error.is::<ReadCancelled>() { Self::Cancelled } else { fault(error).into() }
    }
}

impl From<LaneReplaceFailure> for CarryFailure {
    fn from(failure: LaneReplaceFailure) -> Self { Self::Transaction(failure) }
}

impl From<CarryFailure> for anyhow::Error {
    fn from(failure: CarryFailure) -> Self {
        match failure {
            CarryFailure::Cancelled => ReadCancelled.into(),
            CarryFailure::Transaction(
                LaneReplaceFailure::Refused(message)
                | LaneReplaceFailure::Disconnected(message)
                | LaneReplaceFailure::Committed(message),
            ) => anyhow::Error::msg(message),
        }
    }
}

enum OutputRouteFailure {
    Refused { detail: String, retained_device: bool },
    Disconnected(String),
}
fn output_switch_failure(detail: String, retained_device: bool) -> String {
    crate::diagnostics::event("audio", detail.clone(), crate::diagnostics::Level::Warn);
    if retained_device {
        crate::i18n::t("app.output.switchFailed")
    } else {
        format!("{} {detail}", crate::i18n::t("player.failure.routeRefused"))
    }
}
fn retained_switch_device(uid: &str, before: &Value, retained: &Status) -> bool {
    !retained.physical_output_released
        && !retained.output_uid.is_empty()
        && uid != retained.output_uid
        && before["selectedOutput"].as_str() != Some(uid)
}
#[cfg(test)]
#[test]
fn rejected_output_switch_claims_retention_only_after_the_device_is_confirmed() {
    let detail = "Native route did not accept the device".to_owned();
    assert_eq!(
        output_switch_failure(detail.clone(), true),
        crate::i18n::t("app.output.switchFailed"),
    );
    assert!(output_switch_failure(detail.clone(), false).contains(&detail));
    assert!(!output_switch_failure(detail, false).contains(&crate::i18n::t("app.output.switchFailed")));
}
fn lane_stage_reply(value:Value)->std::result::Result<(),LaneReplaceFailure> {
    if value["protocol"]==1&&value["ok"]==false&&!matches!(value["state"].as_u64(),Some(6|7)) {
        return Err(LaneReplaceFailure::Refused(value["error"].as_str().filter(|s|!s.is_empty()).unwrap_or("Native track staging was refused").into()));
    }
    Status::parse_prepare(&value).map(|_|()).map_err(|error|LaneReplaceFailure::Disconnected(format!("Native playback could not be confirmed before track replacement: {error:#}")))
}
fn accepted_analysis_snapshot(requested:&Project,lanes:&[crate::tracks::Lane],stamps:&[(u64,std::time::SystemTime)])->Option<Project> {
    if lanes.len()!=stamps.len(){return None;}
    let mut accepted=requested.clone();accepted.lane_specs=lanes.to_vec();accepted.lanes=lanes.iter().map(|lane|(lane.slot,lane.file.clone())).collect();accepted.lane_stamps=stamps.to_vec();
    accepted.vocal_stamp=lanes.iter().position(|lane|lane.slot==0).map(|index|stamps[index]);accepted.original=lanes.iter().any(|lane|lane.id=="original");accepted.empty_tracks=lanes.is_empty();Some(accepted)
}
fn spawn_analysis_with<F>(snapshot:Project,epoch:u64,events:mpsc::Sender<Event>,latest:Arc<AtomicU64>,alive:Arc<AtomicBool>,run:F)->(thread::JoinHandle<()>,Arc<AtomicBool>)
where F:FnOnce(&Project,u64,&Arc<AtomicU64>,&Arc<AtomicBool>,u64)->Result<crate::project_analysis::Output>+Send+'static {
    static SERIAL:AtomicU64=AtomicU64::new(1);
    let job_id=SERIAL.fetch_update(Ordering::AcqRel,Ordering::Acquire,|value|value.checked_add(1)).expect("Native analysis job identifiers exhausted");
    let job_alive=Arc::new(AtomicBool::new(true));let running=job_alive.clone();
    // Publish identity before spawning: even immediate stderr/progress and
    // an immediately completed analysis cannot overtake their own start.
    let _=events.send(Event::AnalysisStarted(epoch,job_id));
    let job=thread::spawn(move||{let result=run(&snapshot,epoch,&latest,&running,job_id).map_err(|e|format!("{e:#}"));if alive.load(Ordering::Acquire)&&running.load(Ordering::Acquire)&&latest.load(Ordering::Acquire)==epoch{let _=events.send(Event::Analyzed(epoch,job_id,result));}});(job,job_alive)
}
fn restart_analysis_using<F>(snapshot:Option<Project>,epoch:u64,events:&mpsc::Sender<Event>,latest:&Arc<AtomicU64>,alive:&Arc<AtomicBool>,job:&mut Option<thread::JoinHandle<()>>,cancel:&mut Option<Arc<AtomicBool>>,run:F)->bool
where F:FnOnce(&Project,u64,&Arc<AtomicU64>,&Arc<AtomicBool>,u64)->Result<crate::project_analysis::Output>+Send+'static {
    let Some(snapshot)=snapshot.filter(crate::project_analysis::needed)else{return false;};
    if !alive.load(Ordering::Acquire)||latest.load(Ordering::Acquire)!=epoch{return false;}
    let (worker,token)=spawn_analysis_with(snapshot,epoch,events.clone(),latest.clone(),alive.clone(),run);*job=Some(worker);*cancel=Some(token);true
}
fn restart_analysis(snapshot:Option<Project>,epoch:u64,events:&mpsc::Sender<Event>,latest:&Arc<AtomicU64>,alive:&Arc<AtomicBool>,job:&mut Option<thread::JoinHandle<()>>,cancel:&mut Option<Arc<AtomicBool>>) {
    let progress_events=events.clone();let progress_latest=latest.clone();let progress_alive=alive.clone();
    restart_analysis_using(snapshot,epoch,events,latest,alive,job,cancel,move|project,epoch,latest,running,job_id|{
        let progress_running=running.clone();
        crate::project_analysis::run_with_progress(project,epoch,latest,running,Arc::new(move|progress|{
            if progress.is_finite()&&progress_alive.load(Ordering::Acquire)&&progress_running.load(Ordering::Acquire)&&progress_latest.load(Ordering::Acquire)==epoch{let _=progress_events.send(Event::AnalysisProgress(epoch,job_id,progress.clamp(0.,1.)));}
        }))
    });
}
fn vocal_lane_duration(value:&Value)->Result<Option<f64>> {
    let Some(durations)=value.get("laneDurations")else{return Ok(None);};
    let durations=durations.as_array().context("Invalid native lane durations")?;let ids=value["laneIds"].as_array().context("Missing native lane IDs")?;
    anyhow::ensure!(durations.len()==ids.len()&&durations.len()<=crate::tracks::MAX_ACTIVE_LANES,"Invalid native lane duration count");
    for duration in durations{anyhow::ensure!(duration.as_f64().is_some_and(|n|n.is_finite()&&n>0.&&n<=86400.*365.),"Invalid native lane source duration");}
    Ok(ids.iter().position(|id|id.as_str()==Some("vocals")).map(|index|durations[index].as_f64().unwrap()))
}
fn replacement_reply(value:Value,expected_ids:&[String])->std::result::Result<(Status,Vec<Vec<f32>>,Option<f64>),LaneReplaceFailure> {
    if value["lanesCommitted"]==true {
        let result=(||->Result<_>{
            let ids=value["laneIds"].as_array().context("Missing committed native lane IDs")?;
            anyhow::ensure!(ids.len()==expected_ids.len()&&ids.iter().zip(expected_ids).all(|(actual,expected)|actual.as_str()==Some(expected.as_str())),"Committed native lanes differ from the requested tracks");
            Ok((Status::parse_prepare(&value)?,peaks_from(&value,true)?,vocal_lane_duration(&value)?))
        })();
        return result.map_err(|error|LaneReplaceFailure::Committed(format!("Playback lanes were committed, but playback failed: {error:#}. Save and reopen this project.")));
    }
    Err(LaneReplaceFailure::Refused(value["error"].as_str().filter(|message|!message.is_empty()).unwrap_or("Native track replacement was refused before commit").into()))
}
fn open_carry_plan(project:&mut Project,duration:f64)->Result<Option<crate::carry_line::Plan>> {
    if !project.has_audio(){
        anyhow::ensure!(project.empty_tracks&&project.lanes.is_empty()&&project.lane_specs.is_empty(),"Project has no valid audio graph or explicit empty intent");
        project.carry.enabled=false;return Ok(None);
    }
    crate::carry_line::Plan::capture(project.carry.clone(),&project.lane_specs,project.lyrics.as_ref().map(|doc|doc.lines.as_slice()),duration,!project.original).map(Some)
}
fn configure_fresh_graph(was_empty:bool,candidate:&Project,mut apply:impl FnMut(&[String])->Result<Status>)->std::result::Result<Option<Status>,LaneReplaceFailure> {
    if !was_empty||!candidate.has_audio(){return Ok(None);}
    let commands=crate::beat::commands(&candidate.metronome,candidate.beat.as_ref())
        .map_err(|e|LaneReplaceFailure::Committed(format!("Audio tracks were committed, but their metronome settings are invalid: {e:#}. Save and reopen this project.")))?;
    apply(&commands).map(Some).map_err(|e|LaneReplaceFailure::Committed(format!("Audio tracks were committed, but their metronome settings could not be applied: {e:#}. Playback was stopped. Save and reopen this project.")))
}
fn stop_analysis_for_epoch(job:&mut Option<thread::JoinHandle<()>>,cancel:&mut Option<Arc<AtomicBool>>,events:&mpsc::Sender<Event>,epoch:u64){
    stop_analysis(job,cancel);
    // Join is the delivery fence: no old progress/result may follow this stop.
    let _=events.send(Event::AnalysisStopped(epoch));
}
fn stop_analysis(job:&mut Option<thread::JoinHandle<()>>,cancel:&mut Option<Arc<AtomicBool>>) {
    if let Some(cancel)=cancel.take(){cancel.store(false,Ordering::Release);}if let Some(job)=job.take(){let _=job.join();}
}
struct PendingInventory {
    source_epoch: u64,
    output_uid: String,
    reply: Value,
}
enum CommandOutcome {
    Applied(Status),
    Refused { error:String, retained:Status },
    Fault(anyhow::Error),
}
fn native_reply_error(value:&Value)->anyhow::Error {
    if value["errorCode"]=="voice-active" {return voice_runtime::ParkVoiceActive.into();}
    NativeFailure::for_reply(value, "Native audio failed").into()
}
pub(crate) fn diagnostic_audio_code(error: &anyhow::Error) -> Option<&'static str> {
    if error.is::<HelperEof>() { return Some("helper output closed"); }
    if error.is::<NativeCommandTimeout>() { return Some("helper reply timed out"); }
    if error.is::<ReadCancelled>() { return Some("superseded by another playback request"); }
    error.downcast_ref::<NativeFailure>()
        .or_else(|| error.downcast_ref::<ProjectLoadRefused>().map(|failure| &failure.0))?
        .kind.map(|kind| kind.code)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct NativeFailureKind {
    pub code: &'static str,
    pub key: &'static str,
}

const PLAYBACK_FAILURE_COPY: &[(&str, &str)] = &[
    ("addon-unavailable", "player.failure.addon"),
    ("provider-unavailable", "player.failure.provider"),
    ("not-compiled", "player.failure.provider"),
    ("runtime-unavailable", "player.failure.provider"),
    ("no-device", "player.failure.noDevice"),
    ("device-unavailable", "player.failure.noDevice"),
    ("device-lost", "player.failure.deviceLost"),
    ("route-rejected", "player.failure.route"),
    ("provider-device-mismatch", "player.failure.route"),
    ("graph-rejected", "player.failure.graph"),
    ("recovery-required", "player.failure.recovery"),
    ("invalid-generation", "player.failure.generation"),
    ("generation-rejected", "player.failure.generation"),
    ("invalid-state", "player.failure.state"),
    ("invalid-configuration", "player.failure.configuration"),
    ("invalid-argument", "player.failure.argument"),
    ("invalid-arguments", "player.failure.argument"),
    ("invalid-provider", "player.failure.argument"),
    ("cancelled", "player.failure.cancelled"),
    ("decode-failure", "player.failure.decode"),
    ("malformed-data", "player.failure.decode"),
    ("limit-exceeded", "player.failure.limit"),
    ("resource-exhausted", "player.failure.resources"),
    ("graph-failure", "player.failure.graphFailure"),
    ("host-failure", "player.failure.host"),
    ("provider-failure", "player.failure.providerFailure"),
    ("queue-full", "player.failure.queue"),
    ("teardown-uncertain", "player.failure.teardown"),
    ("unsupported-playback-rate", "player.failure.rate"),
    ("native-audio-busy", "player.failure.busy"),
    ("platform-not-ready", "player.failure.platform"),
    ("wrong-platform", "player.failure.platform"),
    ("unauthorized-path", "player.failure.path"),
    ("path-too-long", "player.failure.pathLength"),
    ("prepare-failed", "player.failure.prepare"),
    ("unknown", "player.failure.prepare"),
    ("permission", "player.failure.permission"),
    ("route-refused", "player.failure.routeRefused"),
    ("format-unreadable", "player.failure.format"),
    ("io-error", "player.failure.format"),
    ("unsupported-format", "player.failure.format"),
];

#[derive(Clone, Debug, PartialEq)]
pub(super) struct FailureLane {
    id: String,
    label: String,
    format: String,
}

impl FailureLane {
    pub(super) fn copy(&self) -> String {
        let lane = match self.id.as_str() {
            "vocals" | "drums" | "bass" | "guitar" | "piano" | "other" => {
                crate::i18n::t(&format!("stem.{}", self.id))
            }
            _ => self.label.clone(),
        };
        crate::i18n::tv("player.failure.lane", &[("lane", lane), ("format", self.format.clone())])
    }
}

#[derive(Debug)]
struct NativeFailure {
    kind: Option<NativeFailureKind>,
    detail: String,
    lane: Option<FailureLane>,
}

impl NativeFailure {
    fn open_technical(failure: Option<&Self>) -> Option<String> {
        match failure.and_then(|failure| failure.kind.map(|kind| (kind, &failure.detail))) {
            Some((NativeFailureKind { code: "unknown", .. }, detail)) => {
                Some(format!("unknown\nNative graph prepare failed: {detail} (unknown)"))
            }
            None => Some("prepare-failed\nNative playback could not prepare this song.".into()),
            _ => None,
        }
    }

    fn for_reply(value: &Value, fallback: &str) -> Self {
        let detail = value["error"].as_str().filter(|s| !s.is_empty());
        // The helper also sends "invalid-state" for every refusal that sets
        // only a message, so there the message is the actual reason.
        let code = value["errorCode"].as_str()
            .filter(|code| *code != "invalid-state" || detail.is_none());
        let kind = code.and_then(|wire_code| {
            PLAYBACK_FAILURE_COPY.iter()
                .find(|(code, _)| *code == wire_code)
                .map(|&(code, key)| NativeFailureKind { code, key })
        });
        Self {
            kind,
            detail: detail.unwrap_or(if code == Some("unknown") { "unknown" } else { fallback }).into(),
            lane: None,
        }
    }

    fn attach_lane(&mut self, value: &Value, lanes: &[crate::tracks::Lane]) {
        let Some(id) = value["failedLaneId"].as_str() else { return };
        let Some(lane) = lanes.iter().find(|lane| lane.id == id) else { return };
        let format = lane.file.extension().and_then(|ext| ext.to_str())
            .filter(|ext| !ext.is_empty() && ext.len() <= 8 && ext.bytes().all(|b| b.is_ascii_alphanumeric()))
            .map_or_else(|| "—".into(), str::to_owned);
        self.lane = Some(FailureLane { id: lane.id.clone(), label: lane.label.clone(), format });
    }

    fn from_error(error: &anyhow::Error) -> Option<&Self> {
        error.downcast_ref::<Self>()
            .or_else(|| error.downcast_ref::<ProjectLoadRefused>().map(|failure| &failure.0))
    }

    fn report(error: &anyhow::Error) -> String {
        let failure = Self::from_error(error);
        if let Some(failure) = failure
            && let Some(kind) = failure.kind
        {
            crate::diagnostics::event("audio", format!("{}: {error:#}", kind.code), crate::diagnostics::Level::Warn);
            let mut message = crate::i18n::t(kind.key);
            if let Some(lane) = &failure.lane {
                message.push('\n');
                message.push_str(&lane.copy());
            }
            message
        } else {
            format!("{error:#}")
        }
    }
}

impl std::fmt::Display for NativeFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.detail)
    }
}
impl std::error::Error for NativeFailure {}
#[derive(Debug)]
struct ReadCancelled;
#[derive(Debug)]
struct HelperEof;
#[derive(Debug)]
struct NativeCommandTimeout;
impl std::fmt::Display for NativeCommandTimeout {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {f.write_str("Native audio command timed out")}
}
impl std::error::Error for NativeCommandTimeout {}
#[derive(Debug)]
struct NativeReplyPending;
impl std::fmt::Display for NativeReplyPending {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {f.write_str("Native audio is still finishing the previous command")}
}
impl std::error::Error for NativeReplyPending {}
#[derive(Debug)]
struct ProjectLoadRefused(NativeFailure);

impl ProjectLoadRefused {
    fn for_reply(value: &Value) -> Self {
        Self(NativeFailure::for_reply(value, "Project preparation refused"))
    }
}
impl std::fmt::Display for ProjectLoadRefused {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {self.0.fmt(f)}
}
impl std::error::Error for ProjectLoadRefused {}

#[cfg(test)]
#[test]
fn project_failure_copy_uses_the_wire_reason_and_retains_diagnostic_detail() {
    for (code, key) in [
        ("invalid-configuration", "player.failure.configuration"),
        ("invalid-generation", "player.failure.generation"),
        ("cancelled", "player.failure.cancelled"),
        ("decode-failure", "player.failure.decode"),
        ("graph-failure", "player.failure.graphFailure"),
        ("resource-exhausted", "player.failure.resources"),
        ("host-failure", "player.failure.host"),
        ("queue-full", "player.failure.queue"),
        ("unsupported-playback-rate", "player.failure.rate"),
        ("teardown-uncertain", "player.failure.teardown"),
    ] {
        let failure = ProjectLoadRefused::for_reply(&serde_json::json!({"errorCode":code, "error":"driver detail"}));
        let failure = anyhow::Error::from(failure);
        assert_eq!(failure.to_string(), "driver detail");
        assert_eq!(NativeFailure::report(&failure), crate::i18n::t(key));
    }
    let old_helper = ProjectLoadRefused::for_reply(&serde_json::json!({"error":"driver detail"}));
    assert_eq!(NativeFailure::report(&old_helper.into()), "driver detail");
}

#[test]
fn unknown_open_failure_copies_the_electron_code_and_detail() {
    let reply = serde_json::json!({"errorCode":"unknown", "error":"Fixture preparation failed"});
    let error = anyhow::Error::from(ProjectLoadRefused::for_reply(&reply));
    assert_eq!(NativeFailure::report(&error), crate::i18n::t("player.failure.prepare"));
    assert_eq!(NativeFailure::open_technical(NativeFailure::from_error(&error)).as_deref(),
        Some("unknown\nNative graph prepare failed: Fixture preparation failed (unknown)"));
    let reply = serde_json::json!({"errorCode":"unknown"});
    let refusal = ProjectLoadRefused::for_reply(&reply);
    assert_eq!(NativeFailure::open_technical(Some(&refusal.0)).as_deref(),
        Some("unknown\nNative graph prepare failed: unknown (unknown)"));
    assert_eq!(NativeFailure::open_technical(None).as_deref(),
        Some("prepare-failed\nNative playback could not prepare this song."));
}

#[cfg(test)]
#[test]
fn default_error_code_keeps_the_helpers_own_reason() {
    let missing = "Selected native output device is unavailable";
    let reply = serde_json::json!({"errorCode": "invalid-state", "error": missing});
    for error in [anyhow::Error::from(ProjectLoadRefused::for_reply(&reply)), native_reply_error(&reply)] {
        let shown = NativeFailure::report(&error);
        assert_eq!(shown, missing);
        assert!(crate::playback_failure::Diagnostic::recovery(&shown)
            == crate::playback_failure::Diagnostic::OutputUnavailable);
    }
    let bare = native_reply_error(&serde_json::json!({"errorCode": "invalid-state", "error": ""}));
    assert_eq!(NativeFailure::report(&bare), crate::i18n::t("player.failure.state"));
}

#[cfg(test)]
#[test]
fn terminal_device_loss_reaches_the_playback_failure_panel() {
    let status = |lost| serde_json::json!({
        "protocol": 1, "ok": true, "state": 6, "outputDeviceLost": lost,
    });
    let lost = Status::parse(&status(true)).unwrap_err();
    assert!(matches!(
        transport_failure_event(7, &lost, None),
        Event::NativeTransportFailed(7, _, NativeFailureKind { code: "device-lost", key: "player.failure.deviceLost" })
    ));
    let unrelated = Status::parse(&status(false)).unwrap_err();
    assert!(matches!(
        transport_failure_event(7, &unrelated, None),
        Event::TransportFailed(7, _)
    ));
}

#[cfg(test)]
#[test]
fn project_decode_refusal_names_only_a_lane_from_the_owned_project() {
    let lane = crate::tracks::Lane::builtin(0, PathBuf::from("fixture.flac")).unwrap();
    let packet = |id: &str| serde_json::json!({
        "errorCode": "decode-failure", "error": "Native decoder rejected the file",
        "failedLaneId": id,
    });
    let reason = crate::i18n::t("player.failure.decode");
    let line = crate::i18n::tv("player.failure.lane", &[
        ("lane", crate::i18n::t("stem.vocals")), ("format", "flac".into()),
    ]);
    for (reply, expected) in [(packet(&lane.id), format!("{reason}\n{line}")),
                              (packet("foreign-lane"), reason)] {
        let mut failure = ProjectLoadRefused::for_reply(&reply);
        failure.0.attach_lane(&reply, std::slice::from_ref(&lane));
        assert_eq!(NativeFailure::report(&failure.into()), expected);
    }
}

fn project_reply(value:&Value, project:&Project)->Result<Status> {
    if value["ok"]==false {
        Status::reported(value)?;
        let mut failure = ProjectLoadRefused::for_reply(value);
        failure.0.attach_lane(value, &project.lane_specs);
        return Err(failure.into());
    }
    Status::parse(value)
}
impl std::fmt::Display for HelperEof {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {f.write_str(&crate::i18n::t("player.failure.providerFailure"))}
}
impl std::error::Error for HelperEof {}
fn transport_failure_event(epoch:u64,error:&anyhow::Error,position:Option<f64>)->Event {
    if error.is::<HelperEof>() || error.downcast_ref::<std::io::Error>().is_some_and(|e|e.kind()==std::io::ErrorKind::BrokenPipe) {
        // The notice is user copy; the OS detail (for example a broken pipe) goes to diagnostics only.
        crate::diagnostics::event("audio",format!("Audio helper exited: {error:#}"),crate::diagnostics::Level::Warn);
        let os_error = error.downcast_ref::<std::io::Error>().and_then(std::io::Error::raw_os_error);
        Event::HelperExited(epoch,HelperEof.to_string(),position,os_error)
    }else if let Some(kind) = error.downcast_ref::<NativeFailure>().and_then(|failure| failure.kind) {
        Event::NativeTransportFailed(epoch, NativeFailure::report(error), kind)
    }else {Event::TransportFailed(epoch,error.to_string())}
}
fn last_native_position(connection:&Option<Connection>)->Option<f64> {
    connection.as_ref()?.ownership["position"].as_f64().filter(|n|n.is_finite()&&*n>=0.)
}
impl std::fmt::Display for ReadCancelled {
    fn fmt(&self,f:&mut std::fmt::Formatter<'_>)->std::fmt::Result {f.write_str("Project load superseded")}
}
impl std::error::Error for ReadCancelled {}
fn ensure_project_load_current(epoch:u64,latest:&AtomicU64)->Result<()> {
    if epoch!=latest.load(Ordering::Acquire){return Err(ReadCancelled.into());}
    Ok(())
}
#[derive(Clone, Debug, Default)]
struct VoiceLeases {
    armed: bool,
    monitoring: bool,
    take_generation: Option<u64>,
    capture_generation: u64,
    monitor_generation: u64,
    finished_take: Option<Value>,
}
impl VoiceLeases {
    fn update(&mut self, value: &Value) -> Result<()> {
        if value["voice"] != 1 { return Ok(()); }
        // Invalid lease telemetry must never turn a busy helper into an idle one.
        let armed=value["captureArmed"].as_bool().context("Missing capture lease")?;
        let monitoring=value["monitorActive"].as_bool().context("Missing monitor lease")?;
        let taking=value["takeActive"].as_bool().context("Missing take lease")?
            || value.get("takeCompleted").map(|v|v.as_bool().context("Invalid completed take lease")).transpose()?.unwrap_or(false);
        let capture=value["captureGeneration"].as_u64().context("Missing capture generation")?;
        let monitor=value["monitorGeneration"].as_u64().context("Missing monitor generation")?;
        anyhow::ensure!(!(armed||taking)||capture>0,"Active capture has no generation");
        anyhow::ensure!(!monitoring||monitor>0,"Active monitor has no generation");
        self.armed=armed;self.monitoring=monitoring;self.capture_generation=capture;self.monitor_generation=monitor;
        self.take_generation=taking.then_some(capture);
        if value["lastTake"].is_object() {self.finished_take=Some(value["lastTake"].clone());}
        Ok(())
    }
    fn active(&self)->bool {self.armed||self.monitoring||self.take_generation.is_some()}
}
#[derive(Clone,Copy,Debug)]
enum ConnectionEnd { CommandFailure, HelperExit, QuarantineExpired, RecoveryTransfer, PublicationRebind, ProviderChange, Quit }
// Every actor path that could destroy/transfer its live Connection goes through
// this policy. Project/route failures retain voice; EOF, app quit or expiry of
// a timed-out pipe's bounded quarantine may end its physical owner.
// Compile a deliberate failure policy only in a test binary. Cargo tracks the
// option_env input, so normal builds cannot reuse the negative-control object.
#[cfg(test)]
const PRESERVE_VOICE_ON_FAILURE:bool=option_env!("SINGZ_WP2_RETIRE_VOICE_NEGATIVE").is_none();
#[cfg(not(test))]
const PRESERVE_VOICE_ON_FAILURE:bool=true;
fn take_connection(connection:&mut Option<Connection>,reason:ConnectionEnd)->Result<Option<Connection>> {
    if let Some(child)=connection.as_mut() {
        // Operation-specific failures may already have converted the pipe
        // error to text. Pipe health remains authoritative across every site.
        let reason=if child.pipe_closed.load(Ordering::Acquire) {ConnectionEnd::HelperExit}else{reason};
        let can_rebind = matches!(reason, ConnectionEnd::PublicationRebind)
            && !child.voice_recording() && child.voice.take_generation.is_none()
            && child.awaiting_late_reply.is_none() && child.voice_cleanup.is_none();
        if child.voice_busy() && !can_rebind && !matches!(reason,ConnectionEnd::HelperExit|ConnectionEnd::QuarantineExpired|ConnectionEnd::Quit)
            && (!matches!(reason,ConnectionEnd::CommandFailure)||PRESERVE_VOICE_ON_FAILURE) {
            return Err(provider_control::VoiceActive.into());
        }
        if matches!(reason,ConnectionEnd::QuarantineExpired) {
            // A tagged emergency finish may follow the outstanding command.
            // If it cannot answer, preserve its staging WAV and reap the owner.
            if let Err(error)=child.finish_take_for(helper::QUIT_BOUND,true) {
                crate::diagnostics::event("audio",format!("Quarantine take finish unavailable; preserving recoverable WAV: {error:#}"),crate::diagnostics::Level::Warn);
                child.helper.kill_and_wait()?;
            }
        }else if matches!(reason,ConnectionEnd::Quit|ConnectionEnd::ProviderChange) {
            let sample = matches!(reason, ConnectionEnd::Quit).then_some(voice_runtime::FinalSample::Quit);
            child.finish_take_before_transition(sample)?;
        }
    }
    Ok(connection.take())
}
fn discard_connection(connection:&mut Option<Connection>,reason:ConnectionEnd) {
    match take_connection(connection,reason) {
        Ok(child)=>drop(child),
        Err(error)=>{
            if !connection.as_ref().and_then(|c|c.awaiting_late_reply.as_ref()).is_some_and(|q|q.failure_reported) {
                crate::diagnostics::event("audio",format!("Retained voice helper after {reason:?}: {error:#}"),crate::diagnostics::Level::Warn);
            }
        },
    }
}
fn helper_exited(error:&anyhow::Error)->bool {
    error.is::<HelperEof>() || error.downcast_ref::<std::io::Error>().is_some_and(|e|e.kind()==std::io::ErrorKind::BrokenPipe)
}
fn retire_failed_connection(connection:&mut Option<Connection>,error:&anyhow::Error)->bool {
    if connection.as_ref().is_some_and(|c|c.pipe_closed.load(Ordering::Acquire)) {
        crate::diagnostics::failure("dsp", crate::diagnostics::Level::Error, "audio process failed; playback and capture ownership lost", error);
        discard_connection(connection,ConnectionEnd::HelperExit);
        return false;
    }
    if error.is::<ReadCancelled>() {
        if let Some(child)=connection.as_mut(){let _=child.cancel_project();}
        if connection.as_ref().is_some_and(|c|c.pipe_closed.load(Ordering::Acquire)) {
            discard_connection(connection,ConnectionEnd::HelperExit);
        }
        return false;
    } else {
        if connection.is_some() {
            crate::diagnostics::failure("dsp", crate::diagnostics::Level::Error, "audio command failed; retiring its ownership", error);
        }
        discard_connection(connection,if helper_exited(error){ConnectionEnd::HelperExit}else{ConnectionEnd::CommandFailure});
    }
    connection.as_ref().is_some_and(Connection::voice_busy)
}
fn retire_failed_project_connection(connection:&mut Option<Connection>,error:&anyhow::Error,epoch:u64,events:&mpsc::Sender<Event>) {
    if retire_failed_connection(connection,error) {
        publish_connection_failure(connection,events,Event::TransportFailed(epoch,error.to_string()));
    }
}
fn retire_connection(connection:&mut Option<Connection>) {
    // App quit finishes a live take before graceful retirement. Quarantine
    // expiry uses the separate bounded emergency finish/abandon policy.
    // Finish/read its take receipt first, even after the UI epoch was revoked.
    match take_connection(connection,ConnectionEnd::Quit) {
        Ok(Some(child))=>child.retire(),
        Ok(None)=>{},
        Err(error)=>{
            crate::diagnostics::event("audio",format!("Take finalization before quit failed: {error:#}"),crate::diagnostics::Level::Warn);
            // Quit/EOF also finishes; keep the existing bounded reaper fallback.
            if let Some(child)=connection.take(){child.retire();}
        }
    }
}
// This is additional grace after the existing 10/55/120-second command bound,
// not another command timeout. Two seconds permits delayed completion while
// bounding loss of a live voice owner; cleanup then has the existing 750ms bound.
const VOICE_QUARANTINE_LIMIT:Duration=Duration::from_secs(2);
struct LateReply {
    load_id:u64,
    take_generation:Option<u64>,
    capture_command:Option<&'static str>,
    started:Instant,
    failure_reported:bool,
    voice_ticket:Option<crate::voice::protocol::Ticket>,
    voice_cleanup:Option<crate::voice::protocol::Command>,
}
impl LateReply {
    fn new(load_id: u64, take_generation: Option<u64>) -> Self {
        Self {
            load_id,
            take_generation,
            capture_command: None,
            started: Instant::now(),
            failure_reported: false,
            voice_ticket: None,
            voice_cleanup: None,
        }
    }
    fn capture(load_id:u64,command:&'static str)->Self {
        Self{capture_command:Some(command),..Self::new(load_id,None)}
    }
}
fn publish_connection_failure(connection:&mut Option<Connection>,events:&mpsc::Sender<Event>,event:Event) {
    let first=connection.as_mut().and_then(|c|c.awaiting_late_reply.as_mut()).is_none_or(|q|!std::mem::replace(&mut q.failure_reported,true));
    // Keep operation-specific acknowledgements so UI requests always settle.
    // Periodic transport notices and logs occur only once per quarantine.
    if first || !matches!(&event,Event::TransportFailed(..) | Event::NativeTransportFailed(..)) {let _=events.send(event);}
}
fn expire_voice_quarantine(connection:&mut Option<Connection>,events:&mpsc::Sender<Event>,latest:&AtomicU64)->bool {
    let Some(child)=connection.as_mut() else {return false;};
    if child.awaiting_late_reply.is_none() {return false;}
    if child.drain_late_reply().is_ok() {return false;}
    if !child.pipe_closed.load(Ordering::Acquire)
        && !child.awaiting_late_reply.as_ref().is_some_and(|q|q.started.elapsed()>=VOICE_QUARANTINE_LIMIT) {return false;}
    let epoch=connection.as_ref().unwrap().epoch;let position=last_native_position(connection);
    match take_connection(connection,ConnectionEnd::QuarantineExpired) {
        Ok(Some(child))=>child.retire(),
        Ok(None)=>return false,
        Err(error)=>{crate::diagnostics::event("audio",format!("Quarantine retirement failed: {error:#}"),crate::diagnostics::Level::Warn);return false;},
    }
    if latest.load(Ordering::Acquire)==epoch {let _=events.send(Event::HelperExited(epoch,HelperEof.to_string(),position,None));}
    true
}
/// Sample published callback counters on the transport actor. A short scrub
/// can starve a block or two, so use the same sustained threshold as Electron.
#[derive(Default)]
struct StarvationWatch {
    last: Option<(u64, Instant, u64)>,
    runs: std::collections::BTreeMap<usize, LaneStarvation>,
    reported: Option<(u64, Instant)>,
}
struct LaneStarvation {
    blocks: u64,
    run: Option<(Instant, u64, u64)>,
}
impl StarvationWatch {
    fn observe(&mut self, status: &Status, reply: &Value, now: Instant) {
        let (Some(callbacks), Some(lanes)) = (reply["baseCallbacks"].as_u64(), reply["lanes"].as_array()) else {
            self.last = None;
            self.runs.clear();
            return;
        };
        if status.transport_state != 2 {
            self.last = None;
            self.runs.clear();
            return;
        }
        let generation = status.graph_generation;
        let previous = self.last.filter(|(graph, _, count)| *graph == generation && *count <= callbacks);
        if previous.is_some_and(|(_, _, count)| count == callbacks) {
            return;
        }
        if previous.is_none() {
            self.runs.clear();
        }
        self.last = Some((generation, now, callbacks));
        let may_report = self.reported.is_none_or(|(graph, at)| graph != generation || now.duration_since(at) >= Duration::from_secs(10));
        let mut affected = Vec::new();
        let mut longest = Duration::ZERO;
        let mut callback_count = 0;
        for (index, lane) in lanes.iter().enumerate() {
            let Some(blocks) = lane["starvedBlocks"].as_u64().filter(|_| lane["streamed"] == true) else {
                self.runs.remove(&index);
                continue;
            };
            let before = self.runs.entry(index).or_insert(LaneStarvation { blocks, run: None });
            let old_blocks = std::mem::replace(&mut before.blocks, blocks);
            if let Some((_, at, old_callbacks)) = previous
                && blocks >= old_blocks
                && (blocks - old_blocks).saturating_mul(2) >= callbacks - old_callbacks
            {
                let (from, start_blocks, start_callbacks) = *before.run.get_or_insert((at, old_blocks, old_callbacks));
                let span = now.duration_since(from);
                if may_report && span >= Duration::from_secs(3) {
                    let label = match lane["id"].as_str() {
                        Some(id @ ("vocals" | "drums" | "bass" | "other" | "piano" | "guitar")) => id.to_owned(),
                        _ => format!("slot {index}"),
                    };
                    affected.push(format!("{label} {}", blocks - start_blocks));
                    if span > longest {
                        longest = span;
                        callback_count = callbacks - start_callbacks;
                    }
                }
            } else {
                before.run = None;
            }
        }
        self.runs.retain(|index, _| *index < lanes.len());
        if !affected.is_empty() {
            self.reported = Some((generation, now));
            crate::diagnostics::event("dsp", format!("lanes starving · generation {generation} · starved blocks {} · {callback_count} callbacks in {:.1} s — the stems play silence",
                affected.join(", "), longest.as_secs_f64()), crate::diagnostics::Level::Warn);
        }
    }
}
#[derive(Default)]
struct PollVisuals {
    session: u64,
    graph_revision: u64,
    waveform_revision: u64,
    load_id: u64,
    graph_generation: u64,
    lane_revision: u64,
    lane_ids: Vec<String>,
    graph: Option<Arc<crate::playback_graph::Snapshot>>,
    peaks: Vec<Vec<f32>>,
    waveform_sources: Vec<String>,
}

impl PollVisuals {
    fn command(&self) -> String {
        format!("status-poll {} {} {}", self.session, self.graph_revision, self.waveform_revision)
    }

    fn decode(
        self,
        value: &Value,
        mut status: Status,
        load_id: u64,
    ) -> std::result::Result<(Status, Self), &'static str> {
        let token = |index: usize| value["pollCache"][index].as_u64();
        let (Some(session @ 1..), Some(graph_revision @ 1..), Some(waveform_revision)) =
            (token(0), token(1), token(2))
        else {
            return Err("Invalid native status poll token");
        };
        let same_project = session == self.session
            && load_id == self.load_id
            && status.graph_generation == self.graph_generation
            && status.lane_revision == self.lane_revision
            && status.lane_ids == self.lane_ids;

        if value.get("graphSnapshot").is_none() {
            if !same_project || graph_revision != self.graph_revision {
                return Err("Native status poll omitted a changed graph");
            }
            let graph = self.graph.ok_or("Native status poll omitted an uncached graph")?;
            if status.graph_error.is_none() {
                match crate::playback_graph::validate_status_identity(&graph, value) {
                    Ok(()) => status.graph_snapshot = Some(graph),
                    Err(error) => status.graph_error = Some(error.to_string()),
                }
            }
        }

        if value.get("peaks").is_none() {
            if !same_project || waveform_revision == 0 || waveform_revision != self.waveform_revision
                || value.get("peaksValid").is_some() || value.get("waveformSources").is_some()
            {
                return Err("Native status poll omitted changed waveforms");
            }
            status.waveform_peaks = self.peaks;
            status.waveform_sources = self.waveform_sources;
        } else {
            status.waveform_sources = waveform_sources_from(value, status.lane_ids.len());
        }

        // If either visualization could not be decoded, request the complete
        // reply on the next poll. Missing streamed rows arrive as revision zero.
        let complete_waveforms = waveform_revision != 0
            && status.waveform_peaks.len() == status.lane_ids.len()
            && status.waveform_peaks.iter().all(|row| !row.is_empty() && row.iter().all(|peak| peak.is_finite()))
            && status.waveform_sources.len() == status.lane_ids.len();
        if status.graph_error.is_some() || (waveform_revision != 0 && !complete_waveforms) {
            return Ok((status, Self::default()));
        }
        let cache = Self {
            session,
            graph_revision: if status.graph_snapshot.is_some() { graph_revision } else { 0 },
            waveform_revision: if complete_waveforms { waveform_revision } else { 0 },
            load_id,
            graph_generation: status.graph_generation,
            lane_revision: status.lane_revision,
            lane_ids: status.lane_ids.clone(),
            graph: status.graph_snapshot.clone(),
            peaks: if complete_waveforms { status.waveform_peaks.clone() } else { Vec::new() },
            waveform_sources: if complete_waveforms { status.waveform_sources.clone() } else { Vec::new() },
        };
        Ok((status, cache))
    }
}

struct Connection {
    #[cfg(feature="ui-tests")]
    accepted_master_command: Option<f32>,
    // The reader publishes EOF (including a terminal framing/parse error)
    // independently of the typed error the actor eventually receives.
    pipe_closed: Arc<AtomicBool>,
    awaiting_late_reply: Option<LateReply>,
    voice: VoiceLeases,
    voice_wire: Arc<voice_runtime::Wire>,
    voice_service: Option<crate::voice::Service<()>>,
    voice_events: Option<mpsc::Sender<Event>>,
    voice_capable: bool,
    voice_cleanup: Option<crate::voice::protocol::Command>,
    final_voice_read: Option<voice_runtime::FinalVoiceRead>,
    take_lane: Option<take_lane::Installed>,
    provider:crate::audio_devices::Provider,
    pending_inventory: Option<PendingInventory>,
    carry_revision:u64,
    lane_revision:u64,
    loaded_lanes:Vec<crate::tracks::Lane>,
    loaded_stamps:Vec<(u64,std::time::SystemTime)>,
    project_dir: Option<PathBuf>,
    voice_song_id: Option<String>,
    helper: Helper,
    ownership: Value,
    status_poll_supported: bool,
    logged_poll_fallback: bool,
    poll_visuals: PollVisuals,
    starvation: StarvationWatch,
    replies: Receiver<Result<voice_runtime::WireReply>>,
    epoch: u64,
    load_id: u64,
    /// project-unload commands sent to this helper; it numbers its answers.
    unloads: u64,
    latest: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    copy_handoff: Arc<AtomicU64>,
}

enum StartupEpoch {
    Project(u64),
    Shared(u64),
}

#[derive(Clone, Copy)]
enum ReadFence {
    Project(Option<u64>),
    Startup,
}

impl Connection {
    fn open(
        project: Option<&Project>,
        startup_epoch: StartupEpoch,
        latest: Arc<AtomicU64>,
        alive: Arc<AtomicBool>,
        copy_handoff: Arc<AtomicU64>,
        output_uid: &str,
        provider:crate::audio_devices::Provider,
        provider_retired:Arc<AtomicU64>,
        graph_manifest:Option<jobs::Manifest>,
    ) -> Result<(Self, Value)> {
        let (epoch, startup_fence) = match startup_epoch {
            StartupEpoch::Project(epoch) => (epoch, ReadFence::Project(Some(0))),
            // The parked common owner can finish starting while Open supersedes its caller.
            StartupEpoch::Shared(epoch) => (epoch, ReadFence::Startup),
        };
        crate::audio_devices::validate_output_uid(provider,output_uid,cfg!(windows))?;
        let mut command = Command::new(audio_helper_path()?);
        command.env("SINGZ_GPUI_STATUS_POLL", "1");
        #[cfg(test)]
        if voice_runtime::real_test_helper().is_some() { command.arg("--test-fake-host"); }
        anyhow::ensure!(project.is_some_and(|p|p.graph.is_some())==graph_manifest.is_some(),"Native graph admission differs from the saved project request");
        if cfg!(windows){command.arg("--provider").arg(provider.as_str());}
        #[cfg(feature = "ui-tests")]
        if let Some(path)=std::env::var_os("SINGZ_GPUI_CAPTURE_FIXTURE") {
            anyhow::ensure!(std::env::var("SINGZ_MUTE").as_deref()==Ok("1"),"Capture fixtures must be silent");
            command.arg("--test-capture-fixture").arg(path);
        }
        command.arg("--output").arg(output_uid);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let startup_started = Instant::now();
        let (helper, output) = Helper::spawn(&mut command, provider_retired)
            .context("Native audio helper is missing; build with scripts/build-gpui-audio.sh")
            .inspect_err(|error| crate::diagnostics::failure("dsp", crate::diagnostics::Level::Error, "shared audio startup failed", error))?;
        let (tx, rx) = mpsc::sync_channel(4);
        let pipe_closed=Arc::new(AtomicBool::new(false));
        let reader_closed=pipe_closed.clone();
        let voice_wire=voice_runtime::Wire::new();
        let reader_wire=voice_wire.clone();
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            loop {
                let mut line = Vec::new();
                let result = reader
                    .by_ref()
                    .take(1024 * 1024)
                    .read_until(b'\n', &mut line);
                let value = match result {
                    Ok(0) => Err(HelperEof.into()),
                    Ok(_) if line.last() != Some(&b'\n') => {
                        Err(anyhow::anyhow!("Oversized native reply"))
                    }
                    Ok(_) => serde_json::from_slice(&line).map(|body|reader_wire.received(body)).map_err(Into::into),
                    Err(e) => Err(e.into()),
                };
                let failed = value.is_err();
                if failed {reader_closed.store(true,Ordering::Release);}
                if tx.send(value).is_err() || failed {
                    break;
                }
            }
        });
        let mut connection = Self {
            #[cfg(feature="ui-tests")]
            accepted_master_command: None,
            pipe_closed,
            awaiting_late_reply:None,
            voice: VoiceLeases::default(),
            voice_wire,
            voice_service:None,
            voice_events:None,
            voice_capable:false,
            voice_cleanup:None,
            final_voice_read: None,
            take_lane:None,
            provider,
            pending_inventory:None,
            carry_revision:0,
            lane_revision:0,
            loaded_lanes: project.map(|p|p.lanes.iter().filter_map(|(slot,_)|p.lane_specs.iter().find(|lane|lane.slot==*slot).cloned()).collect()).unwrap_or_default(),
            loaded_stamps:project.map(|p|p.lane_stamps.clone()).unwrap_or_default(),
            project_dir: project.map(|p|p.dir.clone()),
            voice_song_id: project.and_then(|p| p.voice_song_id.clone()),
            helper,
            ownership:Value::Null,
            status_poll_supported: false,
            logged_poll_fallback: false,
            poll_visuals: PollVisuals::default(),
            starvation: StarvationWatch::default(),
            replies: rx,
            load_id:0,
            unloads:0,
            epoch,
            latest,
            alive,
            copy_handoff,
        };
        let startup = connection.read_fenced(Duration::from_secs(120), startup_fence).inspect_err(|error| {
            // Switching songs while the process starts is not a failure.
            if !error.is::<ReadCancelled>() {
                crate::diagnostics::failure("dsp", crate::diagnostics::Level::Error, "audio process did not become ready", error);
            }
        })?;
        connection.voice_capable=startup["voice"]==1;
        connection.status_poll_supported = startup["statusPoll"] == true;
        let status = Status::parse_prepare(&startup)?;
        anyhow::ensure!(status.training_only && status.graph_generation==0 && status.lane_ids.is_empty(),
            "Native helper did not start without a project");
        verify_restored_output(&startup, output_uid, &status.output_uid)?;
        if let Ok(pid) = connection.helper.id() {
            crate::diagnostics::info("dsp", format!(
                "audio process ready · pid {pid} · main {} · {:.1} ms · {} v{} · mic inactive",
                std::process::id(), crate::diagnostics::elapsed_ms(startup_started), provider.as_str(), startup["protocol"],
            ));
        }
        log_buffer_receipt(&startup["startupBuffers"]);
        let value=if let Some(project)=project {
            connection.load_project(project,epoch,graph_manifest)?
        }else {startup};
        Ok((connection,value))
    }
    fn cancel_project(&mut self)->Result<()> {
        if self.load_id>0 {
            self.finish_take_before_transition(None)?;
            self.write_command(&format!("project-cancel {}",self.load_id))?;
        }
        Ok(())
    }
    fn unload_project(&mut self,epoch:u64)->Result<()> {
        let generation = self.ownership["graphGeneration"].as_u64();
        let retained = self.ownership["cleanupProof"]["retainedBytes"].as_u64();
        let result = self.unload_project_inner(epoch);
        if let Some(generation) = generation.filter(|n| *n != 0) {
            match &result {
                Ok(()) => crate::diagnostics::info("dsp", format!("unload · generation {generation} · released")),
                Err(error) => crate::diagnostics::failure("dsp", crate::diagnostics::Level::Warn,
                    &format!("unload incomplete · generation {generation} · last reported retained bytes {retained:?}"), error),
            }
        }
        result
    }
    fn unload_project_inner(&mut self,epoch:u64)->Result<()> {
        self.epoch=epoch;
        self.finish_take_before_transition(Some(voice_runtime::FinalSample::Project(epoch)))?;
        if self.load_id>0 {
            self.write_command(&format!("project-unload {}",self.load_id))?;
            self.unloads+=1;
            // A read cancelled by the song change leaves its reply in the pipe
            // with this same load ID, and so does an unread project-cancel.
            // Only the answer to this very command proves the files are free.
            let deadline=Instant::now()+Duration::from_secs(10);
            let receipt=loop {
                let reply=self.read(deadline.saturating_duration_since(Instant::now()))?;
                if reply["unloadAnswer"].as_u64()==Some(self.unloads) {break reply;}
            };
            let idle = Status::parse(&receipt)?;
            anyhow::ensure!(idle.training_only && idle.graph_generation == 0 && idle.lane_ids.is_empty(),
                "The audio helper kept the song after unloading it");
            // The matching unload receipt ends the song graph within the same load ID.
            // Subsequent status replies belong to the idle graph's revision sequence.
            self.lane_revision = idle.lane_revision;
            self.carry_revision = idle.carry_revision;
        }
        self.project_dir=None;self.loaded_lanes.clear();self.loaded_stamps.clear();
        self.voice_song_id = None;
        self.take_lane = None;
        Ok(())
    }
    fn load_project(&mut self,project:&Project,epoch:u64,manifest:Option<jobs::Manifest>)->Result<Value> {
        self.load_project_inner(project, epoch, manifest).inspect_err(|error| {
            if error.is::<ReadCancelled>() {
                crate::diagnostics::info("dsp", format!("graph preparation superseded · generation {epoch} · cancelling the old request"));
            } else {
                let operation = if error.is::<ProjectLoadRefused>() { "graph build refused" } else { "graph build failed" };
                let level = if error.is::<ProjectLoadRefused>() { crate::diagnostics::Level::Warn } else { crate::diagnostics::Level::Error };
                crate::diagnostics::failure("dsp", level, &format!("{operation} · generation {epoch}"), error);
            }
        })
    }
    fn load_project_inner(&mut self,project:&Project,epoch:u64,manifest:Option<jobs::Manifest>)->Result<Value> {
        anyhow::ensure!(epoch>0 && epoch>self.load_id,"Project load identity must increase");
        anyhow::ensure!(project.graph.is_some()==manifest.is_some(),"Native graph admission differs from the saved project request");
        let sources=native_lane_sources(project)?;
        self.finish_take_before_transition(Some(voice_runtime::FinalSample::Project(epoch)))?;
        // A timed-out old command still owns the next reply. Drain it before
        // advancing the load fence; otherwise a refused retry could strand the
        // retained helper on a load ID it has never received.
        self.drain_late_reply()?;
        // Set the wire fence before sending Begin. Old queued status/cancel
        // receipts cannot become either telemetry or inventory for this load.
        let requested_output = output_log_format(&self.ownership).unwrap_or_else(|| self.provider.as_str().into());
        self.epoch=epoch;self.load_id=epoch;self.pending_inventory=None;
        self.voice_song_id.clone_from(&project.voice_song_id);
        self.lane_revision=0;self.carry_revision=0;self.ownership=Value::Null;
        let staging_started = Instant::now();
        crate::diagnostics::info("dsp", format!("preparing graph · generation {epoch} · {} lanes · fresh start · {requested_output}", sources.len()));
        self.raw_command_for(&format!("project-begin {epoch} {} {} {}",project.tempo,project.transpose,sources.len()),Duration::from_secs(120))
            .and_then(|v|{project_reply(&v,project)?;Ok(v)})?;
        for (id,path) in sources {
            let command=format!("project-lane {} {}",hex_utf8(&id),hex_utf8(path.to_str().context("Non-UTF-8 native lane path")?));
            if command.len() > 4096 || path.as_os_str().as_encoded_bytes().len() > 1800 {
                return Err(ProjectLoadRefused::for_reply(&serde_json::json!({
                    "errorCode": "path-too-long",
                    "error": "Project lane path exceeds the native command bound",
                })).into());
            }
            let v=self.raw_command_for(&command,Duration::from_secs(10))?;project_reply(&v,project)?;
        }
        if let Some(manifest)=manifest {
            let command=format!("project-graph {}",hex_utf8(manifest.path().to_str().context("Non-UTF-8 graph path")?));
            anyhow::ensure!(command.len()<=4096,"Project graph command exceeds native bound");
            let v=self.raw_command_for(&command,Duration::from_secs(10))?;project_reply(&v,project)?;
        }
        crate::diagnostics::open_step(epoch, "staged native lanes and graph", staging_started);
        let graph_started = Instant::now();
        let value=self.raw_command_for("project-apply",Duration::from_secs(120))?;
        project_reply(&value,project)?;
        let status=Status::parse_prepare(&value)?;
        self.loaded_lanes=project.lanes.iter().filter_map(|(slot,_)|project.lane_specs.iter().find(|lane|lane.slot==*slot).cloned()).collect();
        self.loaded_stamps=project.lane_stamps.clone();self.project_dir=Some(project.dir.clone());
        let expected:Vec<String>=self.loaded_lanes.iter().map(|lane|lane.id.clone()).collect();
        anyhow::ensure!(lane_ids_match(&expected,&status.lane_ids),"Native prepared lane IDs differ from the requested project");
        anyhow::ensure!(!status.training_only && status.empty_project==project.empty_tracks,"Native audio session role differs from its request");
        anyhow::ensure!(status.explicit_graph==project.graph.is_some() && (!status.explicit_graph || (status.graph_nodes>0&&status.graph_nodes<=128&&status.graph_connections<=256)),"Native graph admission differs from the saved project request");
        self.take_lane = None;
        self.lane_revision=status.lane_revision;self.carry_revision=status.carry_revision;
        let format = output_log_format(&value).unwrap_or_else(|| "no active output format".into());
        crate::diagnostics::info("dsp", format!(
            "graph ready · generation {} · {:.1} ms · {format} · {} · {} lanes · {:.3} s · {} nodes · {} connections",
            status.graph_generation, crate::diagnostics::elapsed_ms(graph_started), status.output_label,
            status.lane_ids.len(), status.duration, status.graph_nodes, status.graph_connections,
        ));
        Ok(value)
    }
    fn read(&mut self, timeout: Duration) -> Result<Value> {
        self.read_fenced(timeout, ReadFence::Project(Some(self.load_id)))
    }
    fn read_fenced(&mut self, timeout: Duration, fence: ReadFence) -> Result<Value> {
        let provider=self.provider;
        let value=read_inventory_reply_checked_fenced(&self.replies,self.epoch,&self.latest,&self.alive,&self.copy_handoff,timeout,&mut self.pending_inventory,fence,
            |reply|crate::audio_devices::verify_provider_receipt(reply,provider),
            |reply,kind,current|crate::audio_devices::remember_native_inventory(reply,kind,current));
        if let Err(error)=&value {
            if error.is::<NativeCommandTimeout>() {self.awaiting_late_reply=Some(LateReply::new(self.load_id,None));}
            if helper_exited(error) {self.pipe_closed.store(true,Ordering::Release);}
        }
        let value=value?.body;
        crate::audio_devices::verify_provider_receipt(&value,self.provider)?;
        self.voice.update(&value)?;
        if value["ok"]==true && value["state"].as_u64().is_some() {
            if let Some(service)=self.voice_service.as_mut() {
                for key in ["transportGeneration","graphGeneration"] {
                    if let Some(generation)=value[key].as_u64() {service.observe_playback_generation(generation);}
                }
            }
            self.ownership=value.clone();
        }
        Ok(value)
    }
    fn finish_take_before_transition(&mut self, sample: Option<voice_runtime::FinalSample>)->Result<()> {
        if self.voice_recording() {
            // Draining may itself finalize an acknowledged take. Recheck the
            // reservation before issuing another finish or reporting failure.
            self.drain_late_reply()?;
            if self.voice_recording() {
                return self.finish_stored_voice_take(sample);
            }
        }
        self.finish_take_for(Duration::from_secs(10),false)
    }
    fn finish_take_for(&mut self,timeout:Duration,quarantined:bool)->Result<()> {
        let Some(generation)=self.voice.take_generation else {return Ok(());};
        let deadline=Instant::now()+timeout;
        if quarantined {
            if !self.awaiting_late_reply.as_ref().is_some_and(|q|q.take_generation==Some(generation)) {
                self.write_unfenced(&format!("take-finish {generation}"))?;
            }
        }else {self.write_command(&format!("take-finish {generation}"))?;}
        loop {
            let remaining=deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {self.awaiting_late_reply=Some(LateReply::new(self.load_id,Some(generation)));return Err(NativeCommandTimeout.into());}
            let value=match self.replies.recv_timeout(remaining) {
                Ok(value)=>value,
                Err(mpsc::RecvTimeoutError::Timeout)=>{self.awaiting_late_reply=Some(LateReply::new(self.load_id,Some(generation)));return Err(NativeCommandTimeout.into());},
                Err(mpsc::RecvTimeoutError::Disconnected)=>{self.pipe_closed.store(true,Ordering::Release);return Err(HelperEof.into());},
            }?.body;
            // Reads cancelled by a project open can leave an older project
            // receipt queued. It cannot acknowledge finishing this take.
            if value["voiceCommand"]!="take-finish" {continue;}
            anyhow::ensure!(value["loadId"].as_u64()==Some(self.load_id)
                && value["generation"].as_u64()==Some(generation),"Foreign take finish receipt");
            crate::audio_devices::verify_provider_receipt(&value,self.provider)?;
            self.awaiting_late_reply=None;
            self.read_finish_receipt(value)?;
            return Ok(());
        }
    }
    fn retire(mut self) {self.retire_now();}
    fn retire_now(&mut self) {
        if !self.helper.is_live() {return;}
        let started=Instant::now();
        let outcome=self.helper.retire();
        match outcome {
            Ok(helper::Retirement::Clean) => crate::diagnostics::info("dsp", format!("audio process stopped · {:.1} ms", crate::diagnostics::elapsed_ms(started))),
            Ok(outcome) => crate::diagnostics::event("dsp", format!("audio process shutdown cleanup incomplete · {outcome:?} · {:.1} ms",
                crate::diagnostics::elapsed_ms(started)), crate::diagnostics::Level::Warn),
            Err(error) => crate::diagnostics::failure("dsp", crate::diagnostics::Level::Warn, "audio process shutdown cleanup failed", &error.into()),
        }
    }
    fn classified_command(&mut self, command:&str) -> CommandOutcome {
        let before=self.ownership.clone();
        let result=(||->Result<(Status,Value,bool)> {
            let reply=self.raw_command_for(command,Duration::from_secs(10))?;
            if reply["ok"]==true {
                let status=Status::parse(&reply)?;
                admit_lane_revision(&mut self.lane_revision,&status)?;
                admit_carry_revision(&mut self.carry_revision,&status)?;
                return Ok((status,reply,false));
            }
            Status::reported(&reply)?;
            anyhow::ensure!(reply["ok"]==false && reply["state"].as_u64().is_some_and(|state|state<=5),"Native audio failed");
            let after=self.raw_command_for("status",Duration::from_secs(10))?;
            let retained=Status::parse(&after)?;
            for &key in RETAINED_OWNERSHIP_KEYS {
                anyhow::ensure!(before[key]==reply[key] && before[key]==after[key],"Native audio failed");
            }
            admit_lane_revision(&mut self.lane_revision,&retained)?;
            admit_carry_revision(&mut self.carry_revision,&retained)?;
            Ok((retained,reply,true))
        })();
        let operation = command.split_ascii_whitespace().next().unwrap_or("");
        if matches!(operation, "play" | "pause" | "stop" | "seek") {
            match &result {
                Ok((status, reply, false)) => {
                    if operation == "play" {
                        if let Some(format) = output_log_format(reply) {
                            crate::diagnostics::info("dsp", format!(
                                "open output · generation {} · {} · {format}",
                                status.graph_generation, status.output_label,
                            ));
                        }
                    }
                    let target = command.strip_prefix("seek ").and_then(|value| value.parse::<f64>().ok())
                        .filter(|value| value.is_finite())
                        .map(|value| format!(" · requested {value:.3} s")).unwrap_or_default();
                    crate::diagnostics::info("dsp", format!(
                        "{operation} · generation {} · state {} · position {:.3} s{target}",
                        status.graph_generation, status.transport_state, status.position,
                    ));
                }
                Ok((status, reply, true)) => crate::diagnostics::failure("dsp", crate::diagnostics::Level::Warn,
                    &format!("{operation} refused · generation {}", status.graph_generation), &native_reply_error(reply)),
                Err(error) => crate::diagnostics::failure("dsp", crate::diagnostics::Level::Error,
                    &format!("{operation} failed · generation {}", self.epoch), error),
            }
        }
        match result {
            Ok((retained,reply,true)) => CommandOutcome::Refused {error:NativeFailure::report(&native_reply_error(&reply)),retained},
            Ok((status,_reply,false)) => {
                #[cfg(feature="ui-tests")]
                let status = self.with_master_receipt(command, status);
                CommandOutcome::Applied(status)
            },
            Err(error) => CommandOutcome::Fault(error),
        }
    }
    fn classified_metronome(&mut self, commands:&[String]) -> CommandOutcome {
        let mut last=None;
        for command in commands {
            match self.classified_command(command) {
                CommandOutcome::Applied(status)=>last=Some(status),
                // The native protocol has no met-cancel. After staging begins,
                // retain neither a partial draft nor an unproved active plan.
                CommandOutcome::Refused {error,..} if last.is_some()=>
                    return CommandOutcome::Fault(anyhow::anyhow!(error)),
                outcome=>return outcome,
            }
        }
        last.map(CommandOutcome::Applied).unwrap_or_else(||CommandOutcome::Fault(anyhow::anyhow!("Empty metronome transaction")))
    }
    fn metronome(&mut self, commands: &[String]) -> Result<Status> {
        let mut status = None;
        for command in commands {
            status = Some(self.command(command)?);
        }
        status.context("Empty metronome transaction")
    }
    fn poll_status(&mut self) -> Result<Status> {
        if !self.status_poll_supported {
            return self.command("status");
        }
        // Keep this cache with the connected pipe. A failed read or decode
        // leaves it empty, including across restart or output recovery.
        let cache = std::mem::take(&mut self.poll_visuals);
        self.write_command(&cache.command())?;
        #[cfg(feature = "ui-tests")]
        self.old_status_test_gate()?;
        let value = self.read(Duration::from_secs(10))?;
        let status = Status::parse(&value)?;
        admit_lane_revision(&mut self.lane_revision, &status)?;
        admit_carry_revision(&mut self.carry_revision, &status)?;
        let (status, cache) = match cache.decode(&value, status, self.load_id) {
            Ok(decoded) => decoded,
            Err(reason) => {
                if !std::mem::replace(&mut self.logged_poll_fallback, true) {
                    crate::diagnostics::event(
                        "dsp", format!("{reason}. Requesting complete playback status."),
                        crate::diagnostics::Level::Warn,
                    );
                }
                return self.command("status");
            }
        };
        self.poll_visuals = cache;
        #[cfg(feature = "ui-tests")]
        let status = self.with_master_receipt("status", status);
        Ok(status)
    }

    fn command(&mut self, command: &str) -> Result<Status> {
        self.write_command(command)?;
        #[cfg(feature="ui-tests")]
        if command=="status" {self.old_status_test_gate()?;}
        let value=self.read(Duration::from_secs(if command.starts_with("output "){120}else{10}))?;
        let status=Status::parse(&value)?;
        admit_lane_revision(&mut self.lane_revision,&status)?;
        admit_carry_revision(&mut self.carry_revision,&status)?;
        #[cfg(feature="ui-tests")]
        let status = self.with_master_receipt(command, status);
        Ok(status)
    }
    #[cfg(feature="ui-tests")]
    fn with_master_receipt(&mut self, command: &str, mut status: Status) -> Status {
        // SINGZ_MUTE clamps physical masterGain to zero. Retain the argument
        // only after the actual helper acknowledges the command successfully.
        if let Some(gain) = command.strip_prefix("master ").and_then(|value| value.parse::<f32>().ok()) {
            self.accepted_master_command = Some(gain);
        }
        status.accepted_master_command = self.accepted_master_command;
        status
    }
    fn output_route(&mut self,uid:&str)->std::result::Result<Status,OutputRouteFailure> {
        crate::audio_devices::validate_output_uid(self.provider,uid,cfg!(windows)).map_err(|e|OutputRouteFailure::Refused {
            detail: e.to_string(), retained_device: false,
        })?;
        let before=self.raw_command_for("status",Duration::from_secs(10))
            .map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        Status::parse(&before).map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        let reply=self.raw_command_for(&format!("output {}",crate::audio_devices::encode_uid(uid)),Duration::from_secs(120))
            .map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        if reply["ok"]==false {
            let after=self.raw_command_for("status",Duration::from_secs(10))
                .map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
            let retained = retained_output(&before,&reply,&after).map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
            return Err(OutputRouteFailure::Refused {
                detail: reply["error"].as_str().unwrap_or("Native output route was refused").into(),
                retained_device: retained_switch_device(uid, &before, &retained),
            });
        }
        let status=accepted_output(&before,&reply,uid).map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        admit_lane_revision(&mut self.lane_revision,&status).map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        admit_carry_revision(&mut self.carry_revision,&status).map_err(|e|OutputRouteFailure::Disconnected(e.to_string()))?;
        Ok(status)
    }
    fn replace_lanes(&mut self,candidate:&Project)->std::result::Result<(Status,Vec<Vec<f32>>,Option<f64>),LaneReplaceFailure> {
        let sources = native_lane_sources(candidate).map_err(|e| LaneReplaceFailure::Refused(e.to_string()))?;
        let reply = self.replace_runtime_lanes(&sources, candidate.empty_tracks, || Ok(()))?;
        self.take_lane = None;
        Ok(reply)
    }
    fn replace_runtime_lanes(&mut self,sources:&[(String,PathBuf)],empty:bool, check: impl Fn() -> Result<()>)->std::result::Result<(Status,Vec<Vec<f32>>,Option<f64>),LaneReplaceFailure> {
        let commands=runtime_lane_transaction(sources).map_err(|e|LaneReplaceFailure::Refused(e.to_string()))?;
        for command in commands {
            let packet=self.raw_command_for(&command,Duration::from_secs(10));
            match packet.map_err(|e|LaneReplaceFailure::Disconnected(format!("Native playback connection failed before applying tracks: {e:#}"))).and_then(lane_stage_reply) {
                Ok(())=>{},
                Err(LaneReplaceFailure::Refused(error))=>{if let Err(sync_error)=self.command("lanes-cancel"){return Err(LaneReplaceFailure::Disconnected(format!("Track staging was refused, but native playback could not be resynchronized: {sync_error:#}")));}return Err(LaneReplaceFailure::Refused(error));},
                Err(other)=>return Err(other),
            }
        }
        if let Err(error) = check() {
            self.command("lanes-cancel").map_err(|e| LaneReplaceFailure::Disconnected(e.to_string()))?;
            return Err(LaneReplaceFailure::Refused(error.to_string()));
        }
        if let Err(error)=self.write_command("lanes-apply"){
            return Err(LaneReplaceFailure::Committed(format!("Could not confirm track replacement: {error}. Playback was stopped; requested tracks were retained. Save and reopen.")));
        }
        match self.read(Duration::from_secs(55)) {
            Ok(value)=>{let reply=replacement_reply(value,&sources.iter().map(|(id,_)|id.clone()).collect::<Vec<_>>())?;if reply.0.empty_project!=empty{return Err(LaneReplaceFailure::Committed("Native empty intent differs from requested tracks".into()));}admit_lane_revision(&mut self.lane_revision,&reply.0).map_err(|e|LaneReplaceFailure::Committed(e.to_string()))?;admit_carry_revision(&mut self.carry_revision,&reply.0).map_err(|e|LaneReplaceFailure::Committed(e.to_string()))?;Ok(reply)},
            Err(error)=>Err(LaneReplaceFailure::Committed(format!("Could not confirm track replacement: {error:#}. Playback was stopped; requested tracks were retained. Save and reopen."))),
        }
    }
    fn region(&mut self,target:crate::region_gesture::Target,duration:f64)->std::result::Result<Status,RateFailure> {
        let before=self.raw_command_for("status",Duration::from_secs(10)).map_err(|e|RateFailure::Transport(e.to_string()))?;
        let old=Status::parse(&before).map_err(|e|RateFailure::Transport(e.to_string()))?;
        let same_ownership=|after:&Value|->Result<()> {
            for key in ["graphGeneration","laneSetRevision","carryRevision","laneIds","lanes","masterGain","referenceGain","outputUid","trainingOnly","emptyProject","duration","playbackRate","transpose"] {
                anyhow::ensure!(same_status_value(&before,after,key),"Native playback {key} changed while applying its region");
            }
            Ok(())
        };
        let reply=self.raw_command_for(&target.command(duration),Duration::from_secs(10)).map_err(|e|RateFailure::Transport(e.to_string()))?;
        if reply["ok"]==false {
            let after=self.raw_command_for("status",Duration::from_secs(10)).map_err(|e|RateFailure::Transport(e.to_string()))?;
            let status=Status::parse(&after).map_err(|e|RateFailure::Transport(e.to_string()))?;
            same_ownership(&after).map_err(|e|RateFailure::Transport(e.to_string()))?;
            if old.region_range!=status.region_range || old.loop_range!=status.loop_range {
                return Err(RateFailure::Transport("Rejected playback region changed the accepted bounds".into()));
            }
            return Err(RateFailure::Refused(reply["error"].as_str().unwrap_or("Playback region was refused").into()));
        }
        let expected=target.selection.or_else(||target.looping.then_some((0.,duration)));
        let close=|a:Option<(f64,f64)>,b:Option<(f64,f64)>| a==b || a.zip(b).is_some_and(|(a,b)|(a.0-b.0).abs()<0.001&&(a.1-b.1).abs()<0.001);
        let deadline=Instant::now()+Duration::from_secs(2);
        let mut current=reply;
        let status=loop {
            let status=Status::parse(&current).map_err(|e|RateFailure::Transport(e.to_string()))?;
            same_ownership(&current).map_err(|e|RateFailure::Transport(e.to_string()))?;
            if close(status.region_range,expected) && close(status.loop_range,if target.looping {expected}else{None}) {break status;}
            if Instant::now()>=deadline {return Err(RateFailure::Transport("Native playback region did not settle at the requested bounds".into()));}
            thread::sleep(Duration::from_millis(2));
            current=self.raw_command_for("status",Duration::from_secs(10)).map_err(|e|RateFailure::Transport(e.to_string()))?;
        };
        admit_lane_revision(&mut self.lane_revision,&status).and_then(|_|admit_carry_revision(&mut self.carry_revision,&status)).map_err(|e|RateFailure::Transport(e.to_string()))?;
        Ok(status)
    }
    fn rate(&mut self,rate:f32,transpose:i32)->std::result::Result<Status,RateFailure>{
        let before=self.raw_command("status").map_err(|e|RateFailure::Transport(e.to_string()))?;
        let old=Status::parse(&before).map_err(|e|RateFailure::Transport(e.to_string()))?;
        admit_lane_revision(&mut self.lane_revision,&old).and_then(|_|admit_carry_revision(&mut self.carry_revision,&old)).map_err(|e|RateFailure::Transport(e.to_string()))?;
        let format = output_log_format(&before).unwrap_or_else(|| "no active output format".into());
        crate::diagnostics::info("dsp", format!(
            "preparing graph · seam from {} · {} lanes · {format} · tempo {rate} · transpose {transpose:+} semitones",
            old.graph_generation, old.lane_ids.len(),
        ));
        let started = Instant::now();
        let reply=self.raw_command(&format!("rate {rate} {transpose}")).map_err(|e|RateFailure::Transport(format!("Native tempo update could not be confirmed: {e:#}")))?;
        if reply["protocol"]==1&&reply["ok"]==true{
            let status=accepted_rate(&before,&reply,rate,transpose).map_err(|e|RateFailure::Transport(format!("Native tempo update could not be confirmed: {e:#}")))?;
            admit_lane_revision(&mut self.lane_revision,&status).and_then(|_|admit_carry_revision(&mut self.carry_revision,&status)).map_err(|e|RateFailure::Transport(e.to_string()))?;
            crate::diagnostics::info("dsp", format!(
                "graph ready · generation {} · {:.1} ms · {format} · tempo {} · transpose {:+} semitones",
                status.graph_generation, crate::diagnostics::elapsed_ms(started), status.rate, status.transpose,
                format = output_log_format(&reply).unwrap_or_else(|| "no active output format".into()),
            ));
            return Ok(status);
        }
        if reply["protocol"]!=1||reply["ok"]!=false||!reply["state"].as_u64().is_some_and(|n|n<=5)||Status::reported(&reply).is_err(){return Err(RateFailure::Transport("Native output failed while changing tempo or transpose".into()));}
        let after=self.raw_command("status").map_err(|e|RateFailure::Transport(e.to_string()))?;
        retained_rate(&before,&after).map_err(|e|RateFailure::Transport(format!("The rejected tempo update did not retain verified playback: {e:#}")))?;
        crate::diagnostics::event("dsp", format!(
            "graph build refused · seam from {} · {:.1} ms", old.graph_generation, crate::diagnostics::elapsed_ms(started),
        ), crate::diagnostics::Level::Warn);
        let failure = NativeFailure::for_reply(&reply, "Tempo or transpose was refused");
        Err(RateFailure::Refused(NativeFailure::report(&failure.into())))
    }
    fn raw_command(&mut self,command:&str)->Result<Value>{self.raw_command_for(command,Duration::from_secs(55))}
    fn raw_command_for(&mut self,command:&str,timeout:Duration)->Result<Value>{self.write_command(command)?;self.read(timeout)}
    fn drain_late_reply(&mut self) -> Result<()> {
        self.drain_late_reply_until(None)
    }
    fn drain_late_reply_until(&mut self, deadline: Option<Instant>) -> Result<()> {
        if self.pipe_closed.load(Ordering::Acquire) { return Err(HelperEof.into()); }
        let mut ready_reads = 0;
        while let Some(fence) = &self.awaiting_late_reply {
            // Ordered replies must clear the original load and command fence
            // before a later request can write. The ordinary actor path scans
            // at most the four entries in its reader queue.
            let reply = if let Some(deadline) = deadline {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() || !self.alive.load(Ordering::Acquire) {
                    return Err(NativeReplyPending.into());
                }
                // Yield promptly to quit, and wake immediately for any reply.
                match self.replies.recv_timeout(left.min(Duration::from_millis(20))) {
                    Ok(reply) => Ok(reply),
                    Err(mpsc::RecvTimeoutError::Disconnected) => Err(mpsc::TryRecvError::Disconnected),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                }
            } else {
                if ready_reads == 4 { return Err(NativeReplyPending.into()); }
                ready_reads += 1;
                self.replies.try_recv()
            };
            match reply {
                Ok(Ok(value)) => {
                    let matches = value["loadId"].as_u64() == Some(fence.load_id)
                        && fence.capture_command.is_none_or(|action| value["voiceCommand"] == action)
                        && fence.voice_ticket.is_none_or(|ticket| value.ticket == Some(ticket))
                        && (fence.voice_ticket.is_some() || fence.take_generation.is_none_or(|generation|
                            value["voiceCommand"] == "take-finish" && value["generation"].as_u64() == Some(generation)));
                    if !matches { continue; }
                    if fence.voice_ticket.is_some() {
                        crate::audio_devices::verify_provider_receipt(&value.body, self.provider)?;
                        self.voice.update(&value.body)?;
                        if value["ok"] == true { self.voice_cleanup = fence.voice_cleanup.clone(); }
                    }
                    self.awaiting_late_reply = None;
                    if value["voiceCommand"] == "take-finish" && value["generation"].is_u64() && self.voice_recording() {
                        self.read_finish_receipt(value.body)?;
                    }
                    break;
                }
                Ok(Err(error)) => {
                    self.pipe_closed.store(true, Ordering::Release);
                    return Err(error);
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.pipe_closed.store(true, Ordering::Release);
                    return Err(HelperEof.into());
                }
                Err(mpsc::TryRecvError::Empty) => return Err(NativeReplyPending.into()),
            }
        }
        Ok(())
    }
    fn write_command(&mut self,command:&str)->Result<()> {
        self.drain_late_reply()?;
        self.write_unfenced(command)
    }
    fn write_unfenced(&mut self,command:&str)->Result<()> {
        let written=self.helper.input().and_then(|input|{writeln!(input,"{command}")?;input.flush()});
        if written.is_err() {self.pipe_closed.store(true,Ordering::Release);}
        written.map_err(Into::into)
    }
    fn carry(&mut self,plan:&crate::carry_line::Plan)->std::result::Result<Status,CarryFailure>{self.carry_with_arming(plan,true)}
    fn carry_with_arming(&mut self,plan:&crate::carry_line::Plan,arm:bool)->std::result::Result<Status,CarryFailure>{
        let commands=if arm{plan.commands()}else{plan.restore_commands()}.map_err(|e|LaneReplaceFailure::Refused(e.to_string()))?;
        for command in commands.iter().take(commands.len()-1){
            let reply=self.raw_command_for(command,Duration::from_secs(10));
            match reply.map_err(|error| CarryFailure::command(error, |error| {
                LaneReplaceFailure::Disconnected(format!("Native Carry the line connection failed before apply: {error:#}"))
            })).and_then(|value| lane_stage_reply(value).map_err(CarryFailure::from)) {
                Ok(()) => {},
                Err(CarryFailure::Transaction(LaneReplaceFailure::Refused(error))) => {
                    self.command("carry-cancel").map_err(|error| CarryFailure::command(error, |error| {
                        LaneReplaceFailure::Disconnected(error.to_string())
                    }))?;
                    return Err(LaneReplaceFailure::Refused(error).into());
                },
                Err(error) => return Err(error),
            }
        }
        if let Err(error)=self.write_command("carry-apply"){return Err(LaneReplaceFailure::Committed(format!("Could not confirm Carry the line apply: {error}. Reopen the project.")).into());}
        let value = self.read(Duration::from_secs(55)).map_err(|error| CarryFailure::command(error, |error| {
            LaneReplaceFailure::Committed(format!("Could not confirm Carry the line apply: {error:#}. Reopen the project."))
        }))?;
        let status=carry_reply(value,plan)?;
        admit_lane_revision(&mut self.lane_revision,&status).map_err(|e|LaneReplaceFailure::Committed(e.to_string()))?;
        admit_carry_revision(&mut self.carry_revision,&status).map_err(|e|LaneReplaceFailure::Committed(e.to_string()))?;Ok(status)
    }
    #[cfg(feature="ui-tests")]
    fn old_status_test_gate(&self)->Result<()>{
        if let Some(path)=std::env::var_os("SINGZ_GPUI_IMPORT_OLD_STATUS_GATE").map(PathBuf::from).filter(|p|p.exists()){
            fs::write(path.with_extension("ready"),self.epoch.to_string())?;
            let deadline=Instant::now()+Duration::from_secs(15);
            while path.exists(){
                if !connection_read_allowed(self.epoch,&self.latest,&self.alive,&self.copy_handoff) {return Err(ReadCancelled.into());}
                anyhow::ensure!(Instant::now()<deadline,"Old status test gate timed out");
                thread::sleep(Duration::from_millis(5));
            }
        }Ok(())
    }
}
fn connection_read_allowed(epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64)->bool{
    loop {
        if !alive.load(Ordering::Acquire){return false;}
        let current=latest.load(Ordering::Acquire);let armed=handoff.load(Ordering::Acquire);
        // A failed queue submission may roll the epoch back before clearing
        // its marker. Evaluate a coherent pair instead of spuriously retiring
        // the still-current helper during that rollback.
        if latest.load(Ordering::Acquire)!=current{continue;}
        return current==epoch||(epoch.checked_add(1)==Some(current)&&armed==current);
    }
}
#[cfg(test)]
fn read_connection_reply<R>(replies:&Receiver<Result<R>>,epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64,timeout:Duration)->Result<R>{
    read_reply_while(replies, timeout, || connection_read_allowed(epoch, latest, alive, handoff))
}
fn read_reply_while<R>(replies: &Receiver<Result<R>>, timeout: Duration, current: impl Fn() -> bool) -> Result<R> {
    let deadline=Instant::now()+timeout;
    loop{
        if !current() {return Err(ReadCancelled.into());}
        match replies.recv_timeout(Duration::from_millis(20)){
            Ok(reply)=>{if !current() {return Err(ReadCancelled.into());}return reply;},
            Err(mpsc::RecvTimeoutError::Disconnected)=>return Err(HelperEof.into()),Err(_)=>{},
        }
        if Instant::now()>=deadline {return Err(NativeCommandTimeout.into());}
    }
}
fn read_inventory_reply(replies:&Receiver<Result<Value>>,epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64,timeout:Duration,pending:&mut Option<PendingInventory>,remember:impl FnOnce(&Value,crate::audio_devices::SnapshotKind,&dyn Fn()->bool)->Result<()>)->Result<Value>{
    read_inventory_reply_checked(replies,epoch,latest,alive,handoff,timeout,pending,|_|Ok(()),remember)
}
fn read_provider_inventory_reply(replies:&Receiver<Result<Value>>,epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64,timeout:Duration,pending:&mut Option<PendingInventory>,provider:crate::audio_devices::Provider,remember:impl FnOnce(&Value,crate::audio_devices::SnapshotKind,&dyn Fn()->bool)->Result<()>)->Result<Value>{
    read_inventory_reply_checked(replies,epoch,latest,alive,handoff,timeout,pending,
        |value|crate::audio_devices::verify_provider_receipt(value,provider),
        |reply,kind,current|{crate::audio_devices::verify_provider_receipt(reply,provider)?;remember(reply,kind,current)})
}
fn read_inventory_reply_checked(replies:&Receiver<Result<Value>>,epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64,timeout:Duration,pending:&mut Option<PendingInventory>,validate:impl FnOnce(&Value)->Result<()>,remember:impl FnOnce(&Value,crate::audio_devices::SnapshotKind,&dyn Fn()->bool)->Result<()>)->Result<Value>{
    read_inventory_reply_checked_fenced(replies,epoch,latest,alive,handoff,timeout,pending,ReadFence::Project(None),validate,remember)
}
fn read_inventory_reply_checked_fenced<R:std::borrow::Borrow<Value>>(replies:&Receiver<Result<R>>,epoch:u64,latest:&AtomicU64,alive:&AtomicBool,handoff:&AtomicU64,timeout:Duration,pending:&mut Option<PendingInventory>,fence:ReadFence,validate:impl FnOnce(&Value)->Result<()>,remember:impl FnOnce(&Value,crate::audio_devices::SnapshotKind,&dyn Fn()->bool)->Result<()>)->Result<R>{
    let (load_id, project_fenced) = match fence {
        ReadFence::Project(load) => (load, true),
        ReadFence::Startup => (Some(0), false),
    };
    let deadline=Instant::now()+timeout;
    let reply=loop {
        let remaining=deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {return Err(NativeCommandTimeout.into());}
        let reply=read_reply_while(replies, remaining, || if project_fenced {
            connection_read_allowed(epoch, latest, alive, handoff)
        } else {
            alive.load(Ordering::Acquire)
        })?;
        let value=reply.borrow();
        if let Some(expected)=load_id {
            let received=value["loadId"].as_u64().context("Missing native project load identity")?;
            if received!=expected {continue;}
            anyhow::ensure!(value["graphGeneration"].as_u64().is_some(),"Missing native session generation");
        }
        break reply;
    };
    let value=reply.borrow();

    // Reject current provenance before it can stage or promote any older facts.
    validate(&value)?;
    if value.get("deviceInventory").is_some() && value["ok"]==true {
        Status::parse(&value)?;
        crate::audio_devices::Inventory::parse(&value["deviceInventory"])?;
        *pending=Some(PendingInventory{source_epoch:epoch,
            output_uid:value["outputUid"].as_str().unwrap_or("").to_owned(),
            // Keep actual provenance while reducing away graph/project/transport
            // state. A copy handoff carries facts, never fabricated identity.
            reply:serde_json::json!({"deviceInventory":value["deviceInventory"].clone(),"provider":value["provider"].clone(),"backendProvider":value["backendProvider"].clone(),"fixture":value["fixture"].clone()})});
    }
    // Copy may transfer this same helper to its successor epoch. Retain an
    // unadmitted receipt locally, then require fresh valid status for the same
    // output before promoting its facts under the new owner. A new helper has
    // a separate pending slot; no old graph/status authority is transferred.
    if value["ok"]==true && pending.is_some() {
        Status::parse(&value)?;
        let current=||alive.load(Ordering::Acquire)&&latest.load(Ordering::Acquire)==epoch;
        if current() {
            let facts=pending.as_ref().unwrap();
            if value["outputUid"].as_str()==Some(facts.output_uid.as_str()) {
                let kind=if facts.source_epoch==epoch{crate::audio_devices::SnapshotKind::Current}else{crate::audio_devices::SnapshotKind::Retained};
                remember(&facts.reply,kind,&current)?;
            }
            if current(){*pending=None;}
        }
    }
    Ok(reply)
}
// Only Root-visible preference adoptions survive shutdown. Unapplied audio
// intent must neither execute hardware commands nor acquire persistent authority.
fn flush_metronome_adoptions(
    requests: &Receiver<Request>,
    first: Option<crate::beat::Metronome>,
    first_karaoke: Option<bool>,
    directory: &Path,
) -> Result<()> {
    let mut accepted = first;let mut carry=None;let mut karaoke=first_karaoke;
    for request in requests.try_iter() {
        match request{Request::AdoptMetronomePreferences(_,met)=>accepted=Some(met),Request::AdoptCarryPreferences(_,config)=>carry=Some(config),Request::KaraokePref(_,enabled)=>karaoke=Some(enabled),_=>{}}
    }
    // Each accepted choice has an independent file. A failed write must not
    // prevent another choice from being retained during shutdown.
    let mut first_error=None;
    let mut attempt=|result:Result<()>| {
        if let Err(error)=result {if first_error.is_none(){first_error=Some(error);}}
    };
    if let Some(enabled)=karaoke{attempt(crate::audio_devices::save_karaoke_at(directory,enabled).map(|_|()));}
    if let Some(config)=carry{attempt(crate::carry_line::retain(directory,&config));}
    if let Some(met) = accepted {
        attempt(crate::metronome_store::retain(directory, &met));
    }
    first_error.map_or(Ok(()),Err)
}

#[path="integration_jobs.rs"]
mod jobs;
#[path="integration_capture.rs"]
pub(crate) mod capture;
#[path="integration_transport.rs"]
mod transport_actor;
#[path="integration_voice.rs"]
mod voice_runtime;
#[path="integration_take_lane.rs"]
mod take_lane;

// Unwinding an actor revokes admission and wakes its peer. The global C-22
// hook owns the blocking internal-error notice; retain existing event text.
struct ActorExit {wake:Option<SyncSender<Request>>,events:mpsc::Sender<Event>,latest:Arc<AtomicU64>,alive:Arc<AtomicBool>}
impl ActorExit {fn new(events:mpsc::Sender<Event>,latest:Arc<AtomicU64>,alive:Arc<AtomicBool>)->Self{Self{wake:None,events,latest,alive}}fn with_wake(mut self,wake:SyncSender<Request>)->Self{self.wake=Some(wake);self}}
impl Drop for ActorExit {fn drop(&mut self){if thread::panicking(){self.alive.store(false,Ordering::Release);if let Some(wake)=&self.wake{let _=wake.try_send(Request::Wake);}let epoch=self.latest.fetch_add(1,Ordering::AcqRel);let _=self.events.send(Event::TransportFailed(epoch,"Native output is unavailable".into()));}}}
fn adopt_current(epoch:u64,serial:Option<(u64,&AtomicU64)>,latest:&AtomicU64,alive:&AtomicBool)->bool {
    alive.load(Ordering::Acquire)&&latest.load(Ordering::Acquire)==epoch&&serial.is_none_or(|(serial,intent)|intent.load(Ordering::Acquire)==serial)
}
trait RequestQueue<T> {fn try_request(&self,request:T)->std::result::Result<(),()>;}
impl<T> RequestQueue<T> for SyncSender<T> {fn try_request(&self,request:T)->std::result::Result<(),()>{self.try_send(request).map_err(|_|())}}
struct Admission(Arc<AtomicU64>);
impl Drop for Admission {fn drop(&mut self){self.0.fetch_sub(1,Ordering::AcqRel);}}
struct Requests {admitted:Arc<AtomicU64>,transport:SyncSender<Request>,jobs:jobs::Sender,alive:Arc<AtomicBool>}
impl Requests {
    fn try_send(&self,request:Request)->std::result::Result<(),()> {
        if !self.alive.load(Ordering::Acquire){return Err(());}
        if request.is_job(){
            self.jobs.slots.fetch_update(Ordering::AcqRel,Ordering::Acquire,|n|(n<128).then_some(n+1)).map_err(|_|())?;
            if self.jobs.send(jobs::Job::Request(request)).is_err(){self.jobs.slots.fetch_sub(1,Ordering::AcqRel);return Err(());}Ok(())
        }else{self.admitted.fetch_update(Ordering::AcqRel,Ordering::Acquire,|n|(n<128).then_some(n+1)).map_err(|_|())?;self.transport.try_send(Request::Admitted(Box::new(request),Admission(self.admitted.clone()))).map_err(|_|())}
    }
    #[cfg(test)]
    fn send(&self,request:Request)->std::result::Result<(),()> {self.try_send(request)}
}
impl RequestQueue<Request> for Requests {fn try_request(&self,request:Request)->std::result::Result<(),()>{self.try_send(request)}}
impl Request {
    fn is_preference(&self)->bool{matches!(self,Self::AdoptMetronomePreferences(..)|Self::AdoptCarryPreferences(..)|Self::KaraokePref(..)|Self::InputPrefs(..))}
    fn is_job(&self)->bool{
        #[cfg(test)] if matches!(self,Self::HoldJob(..)){return true;}
        matches!(self,Self::RecoverOutput(..)|Self::RecoverVoiceTake(..)|Self::Inventory|Self::InspectDelete(..)|Self::KaraokePref(..)|Self::InputPrefs(..)|Self::ReadPublication(..)|Self::Catalog(..)|Self::RetryLrclib|Self::ResolveLyrics(..)|Self::SearchLyrics(..)|Self::LyricsCapabilities|Self::AlignLyrics(..)|Self::LyricsEnvelope(..)|Self::DetectBeats(..)|Self::SaveLyrics(..)|Self::AdoptCarryPreferences(..))
    }
}

#[cfg(test)]
#[path="integration_custom_tracks_tests.rs"]
mod custom_tracks_tests;

#[cfg(test)]
#[path="integration_deletion_tests.rs"]
mod deletion_tests;

#[cfg(test)]
mod tests {
    use super::*;
    fn lyrics_review_project(root:&Path, bytes:&[u8]) -> Project {
        fs::create_dir_all(root.join("stems")).unwrap();
        fs::write(root.join("stems/vocals.wav"), b"wav").unwrap();
        fs::write(root.join("project.json"), br#"{"version":2,"name":"Review lyrics","settings":{}}"#).unwrap();
        fs::write(root.join("lyrics.json"), bytes).unwrap();
        let mut project = read_project(root).unwrap();
        project.lyrics_fingerprint = crate::lyrics_store::identity(&project.dir).unwrap();
        project.lyrics_raw = serde_json::from_slice(bytes).ok();
        project
    }
    fn isolated_publication_test(name:&str, body:impl FnOnce()) {
        if std::env::var("SINGZ_C10_PUBLICATION_TEST").as_deref()==Ok(name) {body();return;}
        let root=fixture(&format!("publication-config-{name}"));
        let output=fs::File::create(root.join("child.log")).unwrap();
        let mut child=Command::new(std::env::current_exe().unwrap())
            .args(["--exact",&format!("integration::tests::{name}"),"--nocapture"])
            .env("SINGZ_C10_PUBLICATION_TEST",name).env("SINGZ_GPUI_CONFIG_DIR",&root).env("SINGZ_MUTE","1")
            .stdout(output.try_clone().unwrap()).stderr(output).spawn().unwrap();
        let deadline=Instant::now()+Duration::from_secs(30);
        loop {
            if let Some(status)=child.try_wait().unwrap() {
                let log=fs::read_to_string(root.join("child.log")).unwrap();
                fs::remove_dir_all(root).unwrap();
                assert!(status.success(),"{log}");return;
            }
            if Instant::now()>=deadline {let _=child.kill();let _=child.wait();panic!("publication test exceeded 30 seconds");}
            thread::sleep(Duration::from_millis(10));
        }
    }
    fn replacement_proposal(source:&str)->crate::lyrics_resolution::Proposal {
        crate::lyrics_resolution::Proposal {
            raw:serde_json::json!({"source":source,"lines":[{"start":1,"end":2,"text":"Replacement lyrics"}]}),
            write:true,cached:false,check:None,warnings:vec![],
        }
    }
    fn assert_lookup_publication_backup(source:&str) {
        let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(102),None);
        for (case,bytes) in [("broken",b"{broken".as_slice()),("edited",br#"{"source":"edited","lines":[{"start":1,"end":2,"text":"My original words"}]}"#)] {
            let root=fixture(&format!("lyrics-backup-{source}-{case}"));
            let project=lyrics_review_project(&root,bytes);
            let result=publish_resolved_lyrics(&project,replacement_proposal(source),cx.text_system(),&||false,&||false).unwrap();
            assert!(result.written);
            assert_eq!(result.raw["source"],source);
            assert_eq!(fs::read(root.join("lyrics.json.bak")).unwrap(),bytes);
            assert_ne!(fs::read(root.join("lyrics.json")).unwrap(),bytes);
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn lyrics_refused_when_the_before_mark_is_cancelled_publish_nothing() {
        isolated_publication_test("lyrics_refused_when_the_before_mark_is_cancelled_publish_nothing",||{
            let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(103),None);
            let root=fixture("lyrics-before-mark");
            let project=lyrics_review_project(&root,b"{broken");
            fs::write(root.join("project.json"),br#"{"version":2,"settings":{}}"#).unwrap();
            // Quit is already requested: the first mark is cancelled, so nothing is written.
            let result=publish_resolved_lyrics(&project,replacement_proposal("whisper"),cx.text_system(),&||false,&||true);
            assert!(result.is_err());
            assert_eq!(fs::read(root.join("lyrics.json")).unwrap(),b"{broken");
            assert!(!root.join("lyrics.json.bak").exists());
            assert!(!crate::sync_dirty::snapshot().unwrap().dirs.contains_key(project.dir.to_str().unwrap()));
            fs::remove_dir_all(root).unwrap();
        });
    }
    #[test]
    fn lyrics_after_mark_failure_warns_and_the_project_stays_dirty() {
        isolated_publication_test("lyrics_after_mark_failure_warns_and_the_project_stays_dirty",||{
            let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(104),None);
            let root=fixture("lyrics-after-mark");
            let project=lyrics_review_project(&root,b"{broken");
            fs::write(root.join("project.json"),br#"{"version":2,"settings":{}}"#).unwrap();
            // Quit arrives once the lyrics bytes changed: the first mark ran, the second is cancelled.
            let lyrics=root.join("lyrics.json");
            let quit=||fs::read(&lyrics).is_ok_and(|bytes|bytes!=b"{broken");
            let result=publish_resolved_lyrics(&project,replacement_proposal("whisper"),cx.text_system(),&||false,&quit).unwrap();
            assert!(result.written);
            assert!(result.warnings.iter().any(|w|w.contains("already marked")),"{:?}",result.warnings);
            assert!(crate::sync_dirty::snapshot().unwrap().dirs.contains_key(project.dir.to_str().unwrap()));
            fs::remove_dir_all(root).unwrap();
        });
    }
    #[test]
    fn explicit_lyrics_save_superseded_while_the_first_mark_waits_publishes_nothing() {
        isolated_publication_test("explicit_lyrics_save_superseded_while_the_first_mark_waits_publishes_nothing",||{
            let root=fixture("lyrics-superseded-wait");
            let project=lyrics_review_project(&root,b"{broken");
            fs::write(root.join("project.json"),br#"{"version":2,"settings":{}}"#).unwrap();
            crate::sync_dirty::mark_library("initial").unwrap();
            let ledger=crate::audio_devices::directory().canonicalize().unwrap();
            let held=crate::sync_dirty::lease(&ledger).unwrap();
            let latest=std::sync::atomic::AtomicU64::new(1);
            let lines=serde_json::json!([{"start":1,"end":2,"text":"New words"}]);
            let result=thread::scope(|scope|{
                let job=scope.spawn(||super::jobs::save_lyrics_marked(&project.dir,None,&lines,None,&||false,&||latest.load(Ordering::Acquire)!=1));
                // The first mark is blocked on the live ledger lease; the epoch advances meanwhile.
                thread::sleep(Duration::from_millis(200));
                latest.store(2,Ordering::Release);
                drop(held);
                job.join().unwrap()
            });
            let error=result.err().expect("superseded save must be refused");
            assert!(format!("{error:#}").contains("superseded"),"{error:#}");
            assert_eq!(fs::read(root.join("lyrics.json")).unwrap(),b"{broken");
            fs::remove_dir_all(root).unwrap();
        });
    }
    #[test]
    fn transcribe_publication_backs_up_unreadable_and_edited_lyrics() {
        isolated_publication_test("transcribe_publication_backs_up_unreadable_and_edited_lyrics",||{
        assert_lookup_publication_backup("whisper");
        });
    }
    #[test]
    fn candidate_publication_backs_up_unreadable_and_edited_lyrics() {
        isolated_publication_test("candidate_publication_backs_up_unreadable_and_edited_lyrics",||{
        assert_lookup_publication_backup("lrclib");
        });
    }
    #[cfg(unix)]
    #[test]
    fn lookup_publication_backup_failure_blocks_both_replacements() {
        isolated_publication_test("lookup_publication_backup_failure_blocks_both_replacements",||{
        let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(103),None);
        for source in ["whisper","lrclib"] {
            let root=fixture(&format!("lyrics-backup-refusal-{source}"));
            let project=lyrics_review_project(&root,b"{broken");
            // Unusable backup names are skipped for the next one, so force the backup
            // step itself to fail (this test runs in its own isolated process).
            use std::sync::atomic::Ordering::SeqCst;
            crate::lyrics_store::FAIL_BACKUP_FOR_TESTS.store(true,SeqCst);
            let result=publish_resolved_lyrics(&project,replacement_proposal(source),cx.text_system(),&||false,&||false);
            crate::lyrics_store::FAIL_BACKUP_FOR_TESTS.store(false,SeqCst);
            let error=format!("{:#}",result.expect_err("a failed backup must block publication"));
            assert!(error.contains(&crate::i18n::t("lyrics.editor.backupFailed")),"{source}: not the backup failure: {error}");
            assert_eq!(fs::read(root.join("lyrics.json")).unwrap(),b"{broken");
            assert!(!root.join("lyrics.json.bak").exists());
            fs::remove_dir_all(root).unwrap();
        }
        });
    }
    #[test]
    fn lyrics_review_real_run_and_publication_preserve_healthy_and_unreadable_files() {
        let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(100), None);
        let root = fixture("lyrics-review-real-run");
        let raw = serde_json::json!({"source":"edited","lines":[{"start":1,"end":2,"text":"  Keep my words  "}],"foreign":true});
        let bytes = serde_json::to_vec_pretty(&raw).unwrap();
        let project = lyrics_review_project(&root, &bytes);
        let result = crate::lyrics_resolution::run(&project, crate::lyrics_resolution::Intent::Auto,
            &crate::lrclib::Client::with_base_url("http://127.0.0.1:9").unwrap(), &||false, &|_|{})
            .and_then(|proposal| publish_resolved_lyrics(&project, proposal, cx.text_system(), &||false,&||false)).unwrap();
        assert!(!result.written && result.cached);
        assert_eq!(result.raw, raw);
        assert_eq!(result.warnings, vec![crate::i18n::t("lyrics.panel.autoPreservedEdited")]);
        assert_eq!(fs::read(root.join("lyrics.json")).unwrap(), bytes);
        for bytes in [b"{broken".as_slice(), b"[]", b"{\"lines\":[]}"] {
            let project = lyrics_review_project(&root, bytes);
            let result = crate::lyrics_resolution::run(&project, crate::lyrics_resolution::Intent::Auto,
                &crate::lrclib::Client::with_base_url("http://127.0.0.1:9").unwrap(), &||false, &|_|{})
                .and_then(|proposal| publish_resolved_lyrics(&project, proposal, cx.text_system(), &||false,&||false));
            assert_eq!(result.unwrap_err().to_string(),crate::i18n::t("lyrics.panel.autoPreservedUnreadable"));
            assert_eq!(fs::read(root.join("lyrics.json")).unwrap(), bytes);
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn lyrics_review_editor_seed_survives_error_sidebar_and_auto_stays_ready() {
        // Isolate constructor preferences/demo mode without mutating the test
        // process environment or starting real backend services.
        if std::env::var_os("SINGZ_C10_REVIEW_CHILD").is_none() {
            let root = fixture("lyrics-review-ui-config");
            let output = fs::File::create(root.join("child.log")).unwrap();
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "integration::tests::lyrics_review_editor_seed_survives_error_sidebar_and_auto_stays_ready", "--nocapture"])
                .env("SINGZ_C10_REVIEW_CHILD", "1").env("SINGZ_GPUI_DEMO", "1")
                .env("SINGZ_GPUI_CONFIG_DIR", &root).env("SINGZ_MUTE", "1")
                .stdout(output.try_clone().unwrap()).stderr(output).spawn().unwrap();
            let deadline = Instant::now()+Duration::from_secs(30);
            loop {
                if let Some(status)=child.try_wait().unwrap() {
                    let log=fs::read_to_string(root.join("child.log")).unwrap();
                    fs::remove_dir_all(&root).unwrap();
                    assert!(status.success(), "{log}");break;
                }
                if Instant::now()>=deadline {let _=child.kill();let _=child.wait();panic!("lyrics UI child exceeded 30 seconds");}
                thread::sleep(Duration::from_millis(10));
            }
            return;
        }
        let mut cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(101),None);
        cx.update(gpui_kit::init);
        let root=fixture("lyrics-review-ui-project");
        let raw=serde_json::json!({"source":"edited","credit":"Singer","lines":[
            {"start":1,"end":2,"text":"  Keep my words  "},{"start":-1,"text":"skipped"}]});
        let project=lyrics_review_project(&root,&serde_json::to_vec(&raw).unwrap());
        let window=cx.add_window(crate::Player::new);
        window.update(&mut cx,|player,_,cx|{
            player.loading=false;
            player.lyric_document=Arc::new(crate::project_lyrics::from_value(&raw).unwrap().unwrap());
            player.project=Some(project.clone());
            player.lyrics_sidebar.update(cx,|s,cx|s.failure("fixture failure".into(),cx));
            player.open_lyrics_editor_intent(cx);
            assert_eq!(player.lyrics_editor.read(cx).rows()[0].text,"  Keep my words  ");
            assert_eq!(player.lyrics_editor_credit.as_deref(),Some("Singer"));
            assert_eq!(player.lyrics_editor.read(cx).notice.as_deref(),Some(crate::i18n::tv("lyrics.editor.skippedRows",&[("n","1".into())]).as_str()));
            let proposal=crate::lyrics_resolution::run(&project,crate::lyrics_resolution::Intent::Auto,
                &crate::lrclib::Client::with_base_url("http://127.0.0.1:9").unwrap(),&||false,&|_|{}).unwrap();
            let result=publish_resolved_lyrics(&project,proposal,cx.text_system(),&||false,&||false).unwrap();
            player.sidebar_resolved(Ok(result),cx);
            assert!(player.lyrics_sidebar.read(cx).is_ready());
            assert_eq!(player.notice.as_deref(),Some(crate::i18n::t("lyrics.panel.autoPreservedEdited").as_str()));
            player.open_lyrics_editor_intent(cx);
            assert_eq!(player.lyrics_editor.read(cx).rows()[0].text,"  Keep my words  ");
        }).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
    fn captured_lane_reply()->Value {
        let mut value:Value=serde_json::from_str(include_str!("../../../../tests/shared/gpui-first-lane-default-reply.json")).unwrap();
        let peak_count=value["peaks"].as_array().map_or(0,Vec::len);
        value["peaksValid"]=serde_json::json!(vec![true;peak_count]);
        value
    }
    #[test]
    fn periodic_status_reuses_only_acknowledged_visuals_and_recovers_from_a_bad_graph() {
        let decode = |cache: PollVisuals, packet: &Value| {
            cache.decode(packet, Status::parse(packet).unwrap(), packet["loadId"].as_u64().unwrap())
        };
        let mut full = captured_lane_reply();
        full["loadId"] = serde_json::json!(7);
        full["pollCache"] = serde_json::json!([19, 2, 2]);
        full["peaks"] = serde_json::json!([[0.25]]);
        full["peaksValid"] = serde_json::json!([true]);
        full["waveformSources"] = serde_json::json!(["original-source"]);
        full["graphNodeCount"] = serde_json::json!(1);
        full["graphConnectionCount"] = serde_json::json!(0);
        full["graphLatencyFrames"] = serde_json::json!(0);
        full["latencyCompensatedEdgeCount"] = serde_json::json!(0);
        full["graphSnapshot"] = serde_json::json!({
            "generation":"1", "formatVersion":1, "sampleRate":48000, "maximumFrames":512,
            "outputLatencyFrames":0, "latencyCompensatedConnectionCount":0, "connections":[],
            "nodes":[{
                "id":"1", "label":"Original", "role":"output", "kind":"physical-output",
                "typeHigh":"0", "typeLow":"0", "schemaVersion":1, "flags":0,
                "inputBusCount":0, "outputBusCount":0, "inputBusChannels":[], "outputBusChannels":[],
                "intrinsicLatencyFrames":0, "arrivalLatencyFrames":0, "outputLatencyFrames":0
            }]
        });

        let (original, cache) = decode(PollVisuals::default(), &full).unwrap();
        assert_eq!(cache.command(), "status-poll 19 2 2");
        let mut mismatched_sources = full.clone();
        mismatched_sources["waveformSources"] = serde_json::json!(["original-source", "extra"]);
        let (unmatched, cache_with_bad_sources) =
            decode(PollVisuals::default(), &mismatched_sources).unwrap();
        assert!(unmatched.waveform_sources.is_empty());
        assert_eq!(cache_with_bad_sources.command(), "status-poll 0 0 0");
        let mut lean = full.clone();
        for field in ["graphSnapshot", "peaks", "peaksValid", "waveformSources"] {
            lean.as_object_mut().unwrap().remove(field);
        }
        let (reused, _) = decode(cache, &lean).unwrap();
        assert!(Arc::ptr_eq(original.graph_snapshot.as_ref().unwrap(), reused.graph_snapshot.as_ref().unwrap()));
        assert_eq!(reused.waveform_peaks, vec![vec![0.25]]);
        assert_eq!(reused.waveform_sources, ["original-source"]);

        for (field, changed) in [
            ("loadId", serde_json::json!(8)),
            ("graphGeneration", serde_json::json!(2)),
            ("laneSetRevision", serde_json::json!(3)),
            ("laneIds", serde_json::json!(["replacement"])),
            ("pollCache", serde_json::json!([20, 2, 2])),
            ("pollCache", serde_json::json!([19, 3, 2])),
            ("pollCache", serde_json::json!([19, 2, 3])),
            ("pollCache", serde_json::json!([19, 2])),
            ("pollCache", serde_json::json!([19, 0, 0])),
            ("pollCache", Value::Null),
        ] {
            let (_, cache) = decode(PollVisuals::default(), &full).unwrap();
            let mut stale = lean.clone();
            stale[field] = changed;
            assert!(decode(cache, &stale).is_err(), "stale {field} was accepted");
        }

        let mut pending = full.clone();
        pending["pollCache"] = serde_json::json!([19, 2, 0]);
        pending["peaks"] = serde_json::json!([[]]);
        pending["peaksValid"] = serde_json::json!([false]);
        let (unmeasured, cache) = decode(PollVisuals::default(), &pending).unwrap();
        assert_eq!(unmeasured.waveform_peaks, vec![Vec::<f32>::new()]);
        assert_eq!(cache.command(), "status-poll 19 2 0");
        let mut measured = full.clone();
        measured.as_object_mut().unwrap().remove("graphSnapshot");
        let (ready, cache) = decode(cache, &measured).unwrap();
        assert_eq!(ready.waveform_peaks, vec![vec![0.25]]);
        assert_eq!(cache.command(), "status-poll 19 2 2");

        let (_, cache) = decode(PollVisuals::default(), &full).unwrap();
        full["graphSnapshot"]["nodes"][0]["kind"] = serde_json::json!("unrecognized");
        let (invalid, cache) = decode(cache, &full).unwrap();
        assert!(invalid.graph_error.is_some());
        assert_eq!(cache.command(), "status-poll 0 0 0");
        assert!(invalid.graph_snapshot.is_none());
        assert!(decode(cache, &lean).is_err());

        full["pollCache"] = serde_json::json!([20, 1, 1]);
        full["graphSnapshot"]["nodes"][0]["kind"] = serde_json::json!("physical-output");
        full["graphSnapshot"]["nodes"][0]["label"] = serde_json::json!("Replacement");
        full["peaks"] = serde_json::json!([[0.75]]);
        full["waveformSources"] = serde_json::json!(["new-source"]);
        let (replaced, cache) = decode(PollVisuals::default(), &full).unwrap();
        assert_eq!(replaced.graph_snapshot.unwrap().nodes[0].label, "Replacement");
        assert_eq!(replaced.waveform_peaks, vec![vec![0.75]]);
        assert_eq!(replaced.waveform_sources, ["new-source"]);
        assert_eq!(cache.command(), "status-poll 20 1 1");
    }

    #[test]
    fn status_waveform_mask_is_required_and_must_cover_every_lane() {
        let mut packet = captured_lane_reply();
        packet["peaks"] = serde_json::json!([[0.25], [0.75]]);
        packet["laneIds"] = serde_json::json!(["vocals", "bass"]);
        packet.as_object_mut().unwrap().remove("peaksValid");
        assert!(Status::parse(&packet).is_err(), "status must not trust unmasked peaks");
        assert_eq!(Status::parse_prepare(&packet).unwrap().waveform_peaks, vec![vec![0.25], vec![0.75]]);

        packet["peaksValid"] = serde_json::json!([true]);
        assert!(Status::parse(&packet).is_err(), "a short validity mask cannot be paired by index");

        packet["peaksValid"] = serde_json::json!([true, false]);
        let status = Status::parse(&packet).unwrap();
        assert_eq!(status.waveform_peaks, vec![vec![0.25], vec![]]);
        assert_eq!(status.lane_ids, vec!["vocals", "bass"]);
        assert!(lane_ids_match(&status.lane_ids, &["vocals".into(), "bass".into()]));
        assert!(!lane_ids_match(&status.lane_ids, &["bass".into(), "vocals".into()]));
        assert_eq!(status.waveform_peaks, vec![vec![0.25], vec![]]);
    }
    #[test]
    fn invalid_visualization_metadata_does_not_revoke_valid_audio_status() {
        let mut packet=captured_lane_reply();
        packet.as_object_mut().unwrap().remove("graphSnapshot");
        let absent=Status::parse(&packet).unwrap();
        assert!(absent.graph_snapshot.is_none() && absent.graph_error.is_none());
        packet["graphSnapshot"]=serde_json::json!({"generation":"999","nodes":[]});
        let malformed=Status::parse(&packet).unwrap();
        assert!(malformed.graph_snapshot.is_none() && malformed.graph_error.is_some());
        assert_eq!(malformed.duration,absent.duration);
        assert_eq!(malformed.playing,absent.playing);
        assert_eq!(malformed.graph_generation,absent.graph_generation);
    }
    #[test]
    fn a_paused_helper_is_polled_slowly_and_a_moving_one_at_the_playing_rate() {
        let mut packet=captured_lane_reply();
        packet["playing"]=serde_json::json!(false);
        packet["countingIn"]=serde_json::json!(false);
        // A decaying held peak far below audibility is not motion.
        packet["outputPeak"]=serde_json::json!(transport_actor::METER_REST/2.);
        packet.as_object_mut().unwrap().remove("countInHeard");
        let status=|packet:&Value|Status::parse(packet).unwrap();
        assert_eq!(transport_actor::status_period_for(&status(&packet),false,false),transport_actor::STATUS_IDLE);
        assert!(transport_actor::STATUS_IDLE>=Duration::from_millis(500));
        for (key,value) in [("playing",serde_json::json!(true)),("outputPeak",serde_json::json!(0.2))] {
            let mut moving=packet.clone();moving[key]=value;
            assert_eq!(transport_actor::status_period_for(&status(&moving),false,false),transport_actor::STATUS_ACTIVE,"{key}");
        }
        assert_eq!(transport_actor::status_period_for(&status(&packet),true,false),transport_actor::STATUS_ACTIVE,"input monitor");
        assert_eq!(transport_actor::status_period_for(&status(&packet),false,true),transport_actor::STATUS_ACTIVE,"training cue");
    }
    #[test]
    fn unknown_graph_transport_is_unavailable_without_breaking_playback() {
        let mut packet=captured_lane_reply();
        packet["playing"]=serde_json::json!(true);
        packet.as_object_mut().unwrap().remove("transportState");
        assert_eq!(Status::parse(&packet).unwrap().transport_state,2);
        for (key,value) in [("state",serde_json::json!(9)),("transportState",serde_json::json!(5)),
            ("transportState",serde_json::json!("unknown"))] {
            let mut bad=packet.clone();bad[key]=value;
            let parsed=Status::parse(&bad).unwrap();
            assert!(parsed.graph_snapshot.is_none() && parsed.graph_error.is_some());
            assert!(parsed.playing);
            if key=="state" { assert_eq!(parsed.state,9); }
        }
    }
    #[test]
    fn native_output_meter_admits_real_overload_and_rejects_malformed_telemetry() {
        let mut packet=captured_lane_reply();
        packet["outputPeak"]=serde_json::json!(3.25);
        packet["outputClippedBlocks"]=serde_json::json!(17);
        let status=Status::parse(&packet).unwrap();
        assert_eq!(status.output_peak,3.25);
        assert_eq!(status.output_clipped_blocks,17);
        for (key,value) in [("outputPeak",serde_json::json!(-1)),("outputPeak",serde_json::json!("loud")),
            ("outputClippedBlocks",serde_json::json!(-1)),("outputClippedBlocks",serde_json::json!(0.5)),
            ("outputClippedBlocks",serde_json::json!(4294967296_u64))] {
            let mut bad=packet.clone();bad[key]=value;assert!(Status::parse(&bad).is_err(),"{key}");
        }
    }
    #[test]
    fn playback_admission_rejection_cannot_revoke_current_and_armed_packets_publish_intent() {
        let intent=Arc::new(AtomicU64::new(8));
        let (sender,requests)=mpsc::sync_channel(1);
        sender.send(Arc::new(AtomicBool::new(true))).unwrap();
        assert!(admit_playback_request(&sender,&intent,9,|armed|{
            assert_eq!(intent.load(Ordering::Acquire),8);armed
        }).is_err());
        assert_eq!(intent.load(Ordering::Acquire),8);
        requests.recv().unwrap();
        let consumer_intent=intent.clone();
        let consumer=thread::spawn(move||{
            let armed=requests.recv_timeout(Duration::from_secs(1)).unwrap();
            let deadline=Instant::now()+Duration::from_secs(1);
            while !armed.load(Ordering::Acquire) {
                assert!(Instant::now()<deadline);thread::yield_now();
            }
            assert_eq!(consumer_intent.load(Ordering::Acquire),10);
        });
        admit_playback_request(&sender,&intent,10,|armed|armed).unwrap();
        consumer.join().unwrap();
    }
    #[test]
    fn playback_receipt_requires_own_callback_ticket_including_wrap_and_immediate_completion() {
        let reply=|queued:u32,applied:u32,playing:bool| {
            let mut value=captured_lane_reply();value["transportGeneration"]=7.into();
            value["transportCommandsQueued"]=queued.into();value["transportCommandsApplied"]=applied.into();
            value["playing"]=playing.into();value
        };
        let mut polls=0;
        let settled=settle_playback_receipt(reply(2,1,false),Duration::from_secs(1),||true,||{polls+=1;Ok(reply(2,2,true))}).unwrap();
        assert!(matches!(settled,PlaybackReceipt::Applied(status) if status.playing));assert_eq!(polls,1);
        // Identical paused endpoint is accepted only after THIS Resume ticket.
        let completed=settle_playback_receipt(reply(4,3,false),Duration::from_secs(1),||true,||Ok(reply(4,4,false))).unwrap();
        assert!(matches!(completed,PlaybackReceipt::Applied(status) if !status.playing));
        assert!(settle_playback_receipt(reply(4,3,false),Duration::ZERO,||true,||panic!("Old endpoint is not a receipt")).is_err());
        assert!(settle_playback_receipt(reply(4,3,false),Duration::ZERO,||false,||panic!("Supersession cannot hide a receipt timeout")).is_err());
        assert!(matches!(settle_playback_receipt(reply(4,4,true),Duration::from_secs(1),||false,||panic!("Superseded request must not poll")).unwrap(),PlaybackReceipt::Cancelled));
        let intent=AtomicU64::new(8);
        assert!(settle_playback_receipt(reply(4,3,false),Duration::from_secs(1),||intent.load(Ordering::Acquire)==8,
            ||{intent.store(9,Ordering::Release);Ok(reply(4,4,true))}).is_ok_and(|receipt|matches!(receipt,PlaybackReceipt::Cancelled)));
        intent.store(8,Ordering::Release);
        assert!(settle_playback_receipt(reply(4,3,false),Duration::from_secs(1),||intent.load(Ordering::Acquire)==8,
            ||{intent.store(9,Ordering::Release);Err(anyhow::anyhow!("Late read timed out"))}).is_err());
        intent.store(8,Ordering::Release);
        assert!(settle_playback_receipt(reply(4,3,false),Duration::from_secs(1),||intent.load(Ordering::Acquire)==8,
            ||{intent.store(9,Ordering::Release);Ok(serde_json::json!({"protocol":1,"ok":false,"error":"Broken reply"}))}).is_err());
        assert!(settle_playback_receipt(reply(0,u32::MAX,false),Duration::from_secs(1),||true,||Ok(reply(0,0,false))).is_ok());
        assert!(settle_playback_receipt(reply(u32::MAX,0,false),Duration::ZERO,||true,||panic!("Wrapped ticket was already applied")).is_ok());
        let mut missing=reply(1,1,true);missing.as_object_mut().unwrap().remove("transportCommandsApplied");
        assert!(settle_playback_receipt(missing,Duration::ZERO,||true,||panic!()).is_err());
        assert!(settle_playback_receipt(captured_lane_reply(),Duration::ZERO,||true,||panic!()).is_err());
        assert!(settle_playback_receipt(reply(4,3,false),Duration::from_secs(1),||true,||{let mut newer=reply(4,4,true);newer["transportGeneration"]=8.into();Ok(newer)}).is_err());
    }
    #[test]
    fn rejected_output_requires_fresh_proof_that_the_previous_transport_survived() {
        let before=captured_lane_reply();let mut rejected=before.clone();rejected["ok"]=false.into();rejected["error"]="Missing output".into();
        assert!(retained_output(&before,&rejected,&before).is_ok());
        for (key,value) in [("outputUid",serde_json::json!("foreign output")),("graphGeneration",serde_json::json!(99)),("masterGain",serde_json::json!(0.5)),("playbackRate",serde_json::json!(0.7)),("playing",serde_json::json!(true)),("state",serde_json::json!(6))] {
            let mut after=before.clone();after[key]=value;
            assert!(retained_output(&before,&rejected,&after).is_err(),"Uncertain {key} was retained as a clean refusal");
        }
        let mut rejected=rejected;rejected["outputUid"]="changed despite refusal".into();
        assert!(retained_output(&before,&rejected,&before).is_err());
    }
    #[test]
    fn restored_missing_output_requires_the_reported_system_default() {
        // Windows playback only accepts provider-scoped output IDs.
        let [saved, default, other] = if cfg!(windows) { ["wasapi:saved", "wasapi:default", "wasapi:other"] } else { ["saved", "default", "other"] };
        let mut reply = serde_json::json!({
            "outputFallback": true,
            "selectedOutput": saved,
            "deviceInventory": {"protocol": 1, "ok": true, "defaultOutputUid": default,
                "devices": [
                    {"uid": default, "label": "Default", "sampleRate": 48000, "inputChannels": 0, "outputChannels": 2},
                    {"uid": other, "label": "Other", "sampleRate": 48000, "inputChannels": 0, "outputChannels": 2}
                ]}
        });
        assert!(verify_restored_output(&reply, saved, default).is_ok());
        assert!(verify_restored_output(&reply, saved, other).is_err());
        assert!(verify_restored_output(&reply, "another preference", default).is_err());
        reply["deviceInventory"]["devices"][1]["uid"] = saved.into();
        assert!(verify_restored_output(&reply, saved, default).is_err());
        reply["outputFallback"] = false.into();
        assert!(verify_restored_output(&reply, saved, saved).is_ok());
    }
    #[test]
    fn route_refusal_copy_checks_the_retained_active_device_and_requested_selection() {
        let mut before = captured_lane_reply();
        before["outputUid"] = "previous".into();
        before["selectedOutput"] = "previous".into();
        before["physicalOutputReleased"] = false.into();
        let mut rejected = before.clone();
        rejected["ok"] = false.into();
        let active = retained_output(&before, &rejected, &before).unwrap();
        assert!(retained_switch_device("requested", &before, &active));
        assert!(!retained_switch_device("previous", &before, &active));
        let mut idle = before.clone();
        idle["physicalOutputReleased"] = true.into();
        rejected["physicalOutputReleased"] = true.into();
        let released = retained_output(&idle, &rejected, &idle).unwrap();
        assert!(!retained_switch_device("requested", &idle, &released));
        before["selectedOutput"] = "".into();
        assert!(!retained_switch_device("", &before, &active));
    }
    #[test]
    fn accepted_output_requires_the_requested_route_and_retained_audio_controls() {
        let before=captured_lane_reply();let mut reply=before.clone();reply["outputUid"]="new selected output".into();reply["graphGeneration"]=9.into();
        assert!(accepted_output(&before,&reply,"new selected output").is_ok());
        assert!(accepted_output(&before,&reply,"different requested output").is_err());
        for (key,value) in [("playing",serde_json::json!(true)),("masterGain",serde_json::json!(0.5)),("transpose",serde_json::json!(7)),("explicitGraph",serde_json::json!(true)),("duration",serde_json::json!(10))] {
            let mut changed=reply.clone();changed[key]=value;
            assert!(accepted_output(&before,&changed,"new selected output").is_err(),"Output selection changed {key}");
        }
    }
    fn provider_inventory_fixture()->Value {
        let mut value=captured_lane_reply();
        value["provider"]="wasapi".into();value["backendProvider"]="fake".into();value["fixture"]=true.into();value
    }
    #[test]
    fn connection_provider_boundary_admits_current_and_copy_retained_actual_provenance() {
        let (send,replies)=mpsc::channel();let latest=AtomicU64::new(7);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(0);let mut pending=None;
        let value=provider_inventory_fixture();send.send(Ok(value.clone())).unwrap();let mut kinds=vec![];
        let received=read_provider_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|facts,kind,current|{
            assert!(current());assert_eq!(facts.as_object().unwrap().len(),4);
            assert_eq!(facts["provider"],"wasapi");assert_eq!(facts["backendProvider"],"fake");assert_eq!(facts["fixture"],true);
            assert_eq!(facts["deviceInventory"],value["deviceInventory"]);kinds.push(kind);Ok(())
        }).unwrap();assert_eq!(received,value);assert_eq!(kinds,vec![crate::audio_devices::SnapshotKind::Current]);
        latest.store(8,Ordering::Release);handoff.store(8,Ordering::Release);send.send(Ok(value.clone())).unwrap();
        read_provider_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Drained owner admitted facts")).unwrap();
        assert!(pending.is_some());let mut status=value.clone();status.as_object_mut().unwrap().remove("deviceInventory");
        handoff.store(0,Ordering::Release);send.send(Ok(status)).unwrap();
        read_provider_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|facts,kind,current|{
            assert!(current());assert_eq!(kind,crate::audio_devices::SnapshotKind::Retained);
            assert_eq!(facts["provider"],"wasapi");assert_eq!(facts["backendProvider"],"fake");assert_eq!(facts["fixture"],true);Ok(())
        }).unwrap();assert!(pending.is_none());
    }
    #[test]
    fn connection_provider_boundary_refuses_missing_foreign_and_stale_receipts_before_admission() {
        let latest=AtomicU64::new(7);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(0);
        for key in ["provider","backendProvider","fixture"] {
            let (send,replies)=mpsc::channel();let mut value=provider_inventory_fixture();value.as_object_mut().unwrap().remove(key);send.send(Ok(value)).unwrap();let mut pending=None;
            assert!(read_provider_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Missing identity admitted facts")).is_err());assert!(pending.is_none());
        }
        let (send,replies)=mpsc::channel();let mut foreign=provider_inventory_fixture();foreign["provider"]="asio".into();send.send(Ok(foreign)).unwrap();let mut pending=None;
        assert!(read_provider_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Foreign provider admitted facts")).is_err());assert!(pending.is_none());
        // A valid retained slot cannot be promoted by a foreign current status.
        latest.store(8,Ordering::Release);handoff.store(8,Ordering::Release);send.send(Ok(provider_inventory_fixture())).unwrap();
        read_provider_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Drained owner admitted facts")).unwrap();
        let mut foreign=provider_inventory_fixture();foreign.as_object_mut().unwrap().remove("deviceInventory");foreign["provider"]="asio".into();handoff.store(0,Ordering::Release);send.send(Ok(foreign)).unwrap();
        assert!(read_provider_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Foreign status promoted retained facts")).is_err());
        assert!(pending.is_some());
        latest.store(9,Ordering::Release);send.send(Ok(provider_inventory_fixture())).unwrap();
        assert!(read_provider_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,crate::audio_devices::Provider::Wasapi,|_,_,_|panic!("Stale owner admitted facts")).is_err());
    }
    #[test]
    fn copy_handoff_promotes_deferred_facts_only_for_the_retained_helpers_confirmed_output() {
        let (send,replies)=mpsc::channel();let latest=AtomicU64::new(8);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(8);let mut pending=None;
        send.send(Ok(captured_lane_reply())).unwrap();
        read_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|panic!("Drained owner published facts")).unwrap();
        assert!(pending.is_some());
        let mut status=captured_lane_reply();status.as_object_mut().unwrap().remove("deviceInventory");
        handoff.store(0,Ordering::Release);send.send(Ok(status.clone())).unwrap();let mut adopted=None;
        read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|reply,kind,current|{
            assert_eq!(kind,crate::audio_devices::SnapshotKind::Retained);assert!(current());
            adopted=Some(crate::audio_devices::Inventory::parse(&reply["deviceInventory"])?);Ok(())
        }).unwrap();
        // This recorded Linux/fake reply qualifies retained capability facts,
        // not Windows provider-scoped playback selection.
        let adopted=adopted.unwrap();assert_eq!(adopted.default_output,"singz:fake-new-default");
        assert!(adopted.devices.iter().any(|d|d.uid==adopted.default_output&&d.outputs==8));assert!(pending.is_none());
        send.send(Ok(status.clone())).unwrap();
        read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|panic!("Ordinary status replayed facts again")).unwrap();
        // A different connection has no authority to borrow another helper's slot.
        let mut unrelated=None;send.send(Ok(status.clone())).unwrap();
        read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut unrelated,|_,_,_|panic!("New helper borrowed old facts")).unwrap();
        handoff.store(8,Ordering::Release);send.send(Ok(captured_lane_reply())).unwrap();
        read_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|panic!("Drained owner published facts")).unwrap();
        status["outputUid"]="different output".into();handoff.store(0,Ordering::Release);send.send(Ok(status)).unwrap();
        read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|panic!("Changed output inherited old facts")).unwrap();assert!(pending.is_none());
    }
    #[test]
    fn raw_transaction_reader_admits_capabilities_from_the_current_native_owner() {
        let (send,replies)=mpsc::channel();let value=captured_lane_reply();send.send(Ok(value.clone())).unwrap();
        let latest=AtomicU64::new(7);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(0);
        let mut cached=None;let mut pending=None;
        let received=read_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|reply,kind,current|{
            assert_eq!(kind,crate::audio_devices::SnapshotKind::Current);
            let inventory=crate::audio_devices::Inventory::parse(&reply["deviceInventory"])?;
            if current(){cached=Some(inventory);}Ok(())
        }).unwrap();
        assert_eq!(received,value);assert_eq!(received["lanesCommitted"],true);
        let cached=cached.expect("Raw native lane admission discarded its device capabilities");
        // Assert the recorded Linux owner's admitted facts on every host;
        // Windows routing policy is independently tested with scoped UIDs.
        assert_eq!(cached.default_output,"singz:fake-new-default");
        assert_eq!(cached.devices.iter().find(|d|d.uid==cached.default_output).unwrap().outputs,8);
    }
    #[test]
    fn native_inventory_intake_refuses_old_drained_failed_malformed_and_revoked_authority() {
        let latest=AtomicU64::new(8);let alive=AtomicBool::new(true);let handoff=AtomicU64::new(8);
        let (send,replies)=mpsc::channel();send.send(Ok(captured_lane_reply())).unwrap();
        let mut calls=0;let mut pending=None;
        read_inventory_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|{calls+=1;Ok(())}).unwrap();
        assert_eq!(calls,0,"Copy handoff granted the drained old owner cache authority");
        let mut refused=captured_lane_reply();refused["ok"]=false.into();send.send(Ok(refused)).unwrap();
        read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|{calls+=1;Ok(())}).unwrap();assert_eq!(calls,0);
        let mut malformed=captured_lane_reply();malformed["cueNowHostNs"]="invalid".into();send.send(Ok(malformed)).unwrap();
        assert!(read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,_|{calls+=1;Ok(())}).is_err());assert_eq!(calls,0);
        for revoke_epoch in [true,false] {
            latest.store(8,Ordering::Release);alive.store(true,Ordering::Release);send.send(Ok(captured_lane_reply())).unwrap();let mut cached=false;
            read_inventory_reply(&replies,8,&latest,&alive,&handoff,Duration::from_millis(100),&mut pending,|_,_,current|{
                if revoke_epoch{latest.store(9,Ordering::Release);}else{alive.store(false,Ordering::Release);}
                // The real cache checks again while holding its mutation lock.
                if current(){cached=true;}Ok(())
            }).unwrap();assert!(!cached);
        }
    }

    #[test]
    fn copy_handoff_consumes_the_inflight_reply_before_reading_the_new_epoch_reply(){
        let (send,replies)=mpsc::channel();
        let latest=AtomicU64::new(40);let handoff=AtomicU64::new(0);let alive=AtomicBool::new(true);
        assert!(connection_read_allowed(40,&latest,&alive,&handoff));
        // Match the production order: arm before revocation, then finish the
        // already-issued old status/control command through its normal reader.
        handoff.store(41,Ordering::Release);latest.store(41,Ordering::Release);
        send.send(Ok(serde_json::json!({"reply":"old in-flight command"}))).unwrap();
        send.send(Ok(serde_json::json!({"reply":"fresh copy status"}))).unwrap();
        assert_eq!(read_connection_reply(&replies,40,&latest,&alive,&handoff,Duration::from_millis(100)).unwrap()["reply"],"old in-flight command");
        // ImportLibrary relabels the retained connection only after the first
        // reply has been consumed, then revokes the temporary exception.
        handoff.store(0,Ordering::Release);
        assert_eq!(read_connection_reply(&replies,41,&latest,&alive,&handoff,Duration::from_millis(100)).unwrap()["reply"],"fresh copy status");
        assert!(replies.try_recv().is_err());
    }
    #[test]
    fn copy_handoff_never_permits_later_navigation_unarmed_epochs_or_shutdown(){
        let (send,replies)=mpsc::channel();send.send(Ok(serde_json::json!({"old":true}))).unwrap();
        let latest=AtomicU64::new(8);let handoff=AtomicU64::new(8);let alive=AtomicBool::new(true);
        // Only the immediate predecessor of the specific armed Copy may read.
        for old in [6,9]{assert!(read_connection_reply(&replies,old,&latest,&alive,&handoff,Duration::from_millis(10)).is_err());}
        handoff.store(0,Ordering::Release);assert!(read_connection_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(10)).is_err());
        handoff.store(8,Ordering::Release);latest.store(9,Ordering::Release);assert!(read_connection_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(10)).is_err());
        latest.store(8,Ordering::Release);alive.store(false,Ordering::Release);assert!(read_connection_reply(&replies,7,&latest,&alive,&handoff,Duration::from_millis(10)).is_err());
        // Refusal did not consume an unrelated reply or hide a real error.
        assert_eq!(replies.try_recv().unwrap().unwrap()["old"],true);
    }
    #[test]
    fn copy_handoff_keeps_real_reader_failures_and_timeout_visible(){
        let (send,replies)=mpsc::channel::<Result<Value>>();let latest=AtomicU64::new(2);let handoff=AtomicU64::new(2);let alive=AtomicBool::new(true);
        send.send(Err(anyhow::anyhow!("malformed helper reply"))).unwrap();
        assert!(read_connection_reply(&replies,1,&latest,&alive,&handoff,Duration::from_millis(1)).unwrap_err().to_string().contains("malformed"));
        assert!(read_connection_reply(&replies,1,&latest,&alive,&handoff,Duration::from_millis(1)).unwrap_err().to_string().contains("timed out"));
        drop(send);assert!(read_connection_reply(&replies,1,&latest,&alive,&handoff,Duration::from_millis(1)).unwrap_err().is::<HelperEof>());
    }
    fn fixture(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("singz-rust-project-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("stems")).unwrap();
        root
    }
    #[test]
    fn shutdown_karaoke_failure_still_retains_other_preferences() {
        let root=fixture("karaoke-shutdown-write-failure");
        fs::write(root.join("audio.json"),b"broken").unwrap();
        let (sender,requests)=mpsc::sync_channel(4);
        let met=crate::beat::Metronome{volume:0.41,..Default::default()};
        sender.send(Request::KaraokePref(1,true)).unwrap();
        sender.send(Request::AdoptMetronomePreferences(1,met.clone())).unwrap();
        assert!(flush_metronome_adoptions(&requests,None,None,&root).is_err());
        assert_eq!(fs::read(root.join("audio.json")).unwrap(),b"broken");
        assert_eq!(crate::metronome_store::load(&root).unwrap(),met);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn shutdown_retains_received_and_latest_queued_karaoke_choice_without_audio() {
        let root=fixture("karaoke-shutdown");
        fs::write(root.join("audio.json"),br#"{"outputUid":"keep","future":{"token":7}}"#).unwrap();
        let (sender,requests)=mpsc::sync_channel(8);
        // Models a preference already received by recv_timeout when Drop
        // sets alive=false: it must survive the early shutdown match arm.
        flush_metronome_adoptions(&requests,None,Some(true),&root).unwrap();
        let read=||serde_json::from_slice::<Value>(&fs::read(root.join("audio.json")).unwrap()).unwrap();
        assert!(crate::audio_devices::karaoke(&read()));
        // Remaining FIFO requests supersede that received choice, without
        // starting queued playback or opening a new project during teardown.
        sender.send(Request::KaraokePref(2,true)).unwrap();
        sender.send(Request::Control(1,"play".into())).unwrap();
        sender.send(Request::Open(3,root.join("must-not-open"),None,None,None,None)).unwrap();
        sender.send(Request::KaraokePref(3,false)).unwrap();
        flush_metronome_adoptions(&requests,None,Some(true),&root).unwrap();
        let saved=read();
        assert!(!crate::audio_devices::karaoke(&saved));
        assert_eq!(saved["outputUid"],"keep");assert_eq!(saved["future"]["token"],7);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn shutdown_flushes_last_visible_adoption_but_not_queued_audio_intent() {
        let root = fixture("metronome-shutdown");
        let first = crate::beat::Metronome {
            grid: true,
            ..Default::default()
        };
        let last = crate::beat::Metronome {
            click: true,
            volume: 0.42,
            count_in_bars: 2,
            accent: false,
            grid: true,
        };
        let unapplied = crate::beat::Metronome {
            volume: 0.9,
            grid: false,
            ..Default::default()
        };
        let (sender, requests) = mpsc::sync_channel(8);
        sender.send(Request::Control(2, "play".into())).unwrap();
        sender
            .send(Request::AdoptMetronomePreferences(1, last.clone()))
            .unwrap();
        sender
            .send(Request::Open(3, root.join("must-not-open"), None, None, None, None))
            .unwrap();
        sender
            .send(Request::Metronome(3, 99, unapplied.clone(), None))
            .unwrap();
        flush_metronome_adoptions(&requests, Some(first), None, &root).unwrap();
        assert_eq!(crate::metronome_store::load(&root).unwrap(), last);
        let saved = fs::read(root.join("metronome.json")).unwrap();
        sender
            .send(Request::Metronome(4, 100, unapplied, None))
            .unwrap();
        flush_metronome_adoptions(&requests, None, None, &root).unwrap();
        assert_eq!(fs::read(root.join("metronome.json")).unwrap(), saved);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn shutdown_preference_failure_is_reported_without_overwriting_future_data() {
        let root = fixture("metronome-shutdown-refusal");
        let future = br#"{"version":2,"grid":true,"future":"keep"}"#;
        fs::write(root.join("metronome.json"), future).unwrap();
        let (sender, requests) = mpsc::sync_channel(1);
        sender
            .send(Request::AdoptMetronomePreferences(1, Default::default()))
            .unwrap();
        assert!(flush_metronome_adoptions(&requests, None, None, &root).is_err());
        assert_eq!(fs::read(root.join("metronome.json")).unwrap(), future);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn project_versions_mix_and_flac_preference() {
        let root = fixture("versions");
        fs::write(root.join("stems/vocals.wav"), b"wav").unwrap();
        fs::write(root.join("stems/vocals.flac"), b"flac").unwrap();
        for version in [1, 2] {
            fs::write(root.join("project.json"),format!(r#"{{"version":{version},"name":"A voice","settings":{{"transpose":0,"tracks":{{"vocals":{{"volume":0.4,"muted":true}}}}}}}}"#)).unwrap();
            let mut project = read_project(&root).unwrap();
            assert_eq!(project.name, "A voice");
            assert_eq!(project.gain[0], 0.4);
            assert!(project.muted[0]);
            assert_eq!(project.lanes[0].1.extension().unwrap(), "flac");
            assert!(crate::project_analysis::needed(&project));
            Arc::make_mut(&mut project.pitch).det_version = 5.;
            assert!(
                !crate::project_analysis::needed(&project),
                "Newer detector results must not be downgraded"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn original_yields_only_to_a_complete_split_and_leaves_cached_beat_untouched() {
        let root = fixture("split-completeness");
        fs::write(root.join("original.wav"), b"original").unwrap();
        let beat = serde_json::json!({"bpm":100,"beats":[0,0.6,1.2,1.8,2.4],"beatsPerBar":4});
        let metadata = serde_json::to_vec(&serde_json::json!({
            "version": 2, "songFile": "original.wav", "settings": {
                "beat": beat, "tracks": {"original":{"volume":0.65,"muted":true}}
            }
        })).unwrap();
        fs::write(root.join("project.json"), &metadata).unwrap();
        for (files, stem_files, expected) in [
            (&[][..], 0, &["original"][..]),
            (&["vocals.wav", "other.flac"][..], 2, &["original"][..]),
            (&["drums.wav", "bass.flac"][..], 4, &["vocals", "drums", "bass", "other"][..]),
            (&["guitar.wav", "piano.wav", "vocals.flac"][..], 6, &["vocals", "drums", "bass", "guitar", "piano", "other"][..]),
        ] {
            for file in files {
                fs::write(root.join("stems").join(file), file).unwrap();
            }
            let project = read_project(&root).unwrap();
            assert_eq!(project.lane_specs.iter().map(|lane| lane.id.as_str()).collect::<Vec<_>>(), expected);
            // The song list counts the files even while the original still plays.
            assert_eq!(project.stem_files, stem_files);
            assert_eq!(project.raw["settings"]["beat"], beat);
            if expected == ["original"] {
                assert!(project.original && project.beat.is_none() && project.muted[5]);
                assert_eq!(project.gain[5], 0.65);
            } else {
                assert!(!project.original);
                assert_eq!(project.beat.unwrap().bpm, 100.);
                assert_eq!(project.lanes[0].1.extension().unwrap(), if expected.len() == 4 { "wav" } else { "flac" });
            }
            assert_eq!(fs::read(root.join("project.json")).unwrap(), metadata);
            for file in fs::read_dir(root.join("stems")).unwrap() {
                let file = file.unwrap();
                assert_eq!(fs::read(file.path()).unwrap(), file.file_name().to_str().unwrap().as_bytes());
            }
        }
        assert_eq!(fs::read_dir(root.join("stems")).unwrap().count(), 7);
        assert_eq!(fs::read(root.join("original.wav")).unwrap(), b"original");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn catalog_retains_graph_projects_without_claiming_playback_support() {
        let root=fixture("catalog-graph");
        fs::write(root.join("stems/vocals.wav"), b"wav").unwrap();
        fs::write(root.join("project.json"), br#"{"version":2,"name":"Graph song","graphHash":{"format":1,"md5":"missing"},"settings":{}}"#).unwrap();
        let row=read_project_mode(&root,false).unwrap();
        assert_eq!(row.name,"Graph song");
        assert_eq!(row.dir,root.canonicalize().unwrap());
        assert!(read_project(&root).unwrap_err().to_string().contains("saved graph"));
        assert!(!root.join("graph.json").exists());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn rejects_unhandled_semantics_and_damaged_sources() {
        let root = fixture("invalid");
        fs::write(root.join("stems/vocals.wav"), b"wav").unwrap();
        for meta in [
            r#"{"version":3}"#,
            r#"{"settings":42}"#,
            r#"{"settings":{"transpose":25}}"#,
            r#"{"graphHash":{}}"#,
            r#"{"settings":{"selection":{"s":2,"e":1}}}"#,
            r#"{"stemHashes":{"vocals.wav":{"size":1000}}}"#,
        ] {
            fs::write(root.join("project.json"), meta).unwrap();
            assert!(read_project(&root).is_err(), "Accepted {meta}");
        }
        fs::write(root.join("project.json"),r#"{"settings":{"custom":[{}]}}"#).unwrap();
        let skipped=read_project(&root).unwrap();assert_eq!(skipped.track_warnings.len(),1);assert_eq!(skipped.raw["settings"]["custom"],serde_json::json!([{}]));
        fs::remove_file(root.join("stems/vocals.wav")).unwrap();
        fs::write(
            root.join("project.json"),
            r#"{"songFile":"../outside.wav"}"#,
        )
        .unwrap();
        assert!(read_project(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(test)]
#[path="integration_empty_project_tests.rs"]
mod empty_project_tests;

#[cfg(test)]
#[path="integration_carry_line_tests.rs"]
mod carry_line_tests;

#[cfg(test)]
#[path="integration_transport_timing_tests.rs"]
mod transport_timing_tests;

#[cfg(test)]
#[path="integration_timeline_tests.rs"]
mod timeline_tests;

#[cfg(test)]
#[path="integration_actor_tests.rs"]
mod actor_tests;

impl Request {
    fn helper_epoch(&self)->Option<u64>{match self{Self::Admitted(request,_)=>request.helper_epoch(),Self::Playback(e,..)|Self::Control(e,..)|Self::Rate(e,..)|Self::Metronome(e,..)|Self::Carry(e,..)|Self::Region(e,..)|Self::RestoreSeek(e,..)|Self::Training(e,..)|Self::Voice(e,..)=>Some(*e),_=>None}}
    fn admitted(self,permit:Option<Admission>)->Self{match permit{Some(permit)=>Self::Admitted(Box::new(self),permit),None=>self}}
}

#[cfg(test)]
#[path="integration_project_tests.rs"]
mod project_tests;
