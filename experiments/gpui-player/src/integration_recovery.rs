//! Reprepare audio from an owned document snapshot; never reopen its editor.
use super::*;

pub struct AudioRecovery {
    pub replace: bool,
    pub restore_saved_output: bool,
    pub project: Project,
    pub mix: crate::project_store::Mix,
    pub position: f64,
}
pub struct RecoveredMedia {
    pub peaks: Vec<Vec<f32>>,
    pub vocal_duration: Option<f64>,
}
pub struct RecoveredAudio {
    pub media: Option<RecoveredMedia>,
    pub status: Status,
    pub preference_error: Option<String>,
}
#[derive(Clone)]
pub struct Publication {
    pub path: PathBuf,
    pub metadata_hash: String,
}

pub(super) fn read_publication(publication: &Publication) -> Result<Project> {
    let project = read_project(&publication.path)?;
    anyhow::ensure!(
        project.metadata_hash == publication.metadata_hash,
        "Saved project changed before its publication could be adopted"
    );
    verify_media(&project)?;
    Ok(project)
}

pub(super) fn verify_media(project: &Project) -> Result<()> {
    anyhow::ensure!(
        fs::symlink_metadata(&project.dir)?.file_type().is_dir()
            && project.dir.canonicalize()? == project.dir,
        "Loaded project folder changed"
    );
    let (_, hash) = crate::project_store::read(&project.dir, "project.json")?;
    anyhow::ensure!(
        hash == project.metadata_hash,
        "Project metadata changed since loading; retained edits have not been overwritten"
    );
    anyhow::ensure!(
        project.lanes.len() == project.lane_stamps.len(),
        "Missing loaded audio identities"
    );
    native_lane_sources(project)?;
    for ((_, path), expected) in project.lanes.iter().zip(&project.lane_stamps) {
        anyhow::ensure!(
            fs::symlink_metadata(path)?.file_type().is_file()
                && path.canonicalize()? == *path
                && crate::project_analysis::stamp(path)? == *expected,
            "Loaded audio changed before output recovery: {}",
            path.display()
        );
    }
    // Recheck the saved graph's original hash; use the owned prepared projection.
    crate::native_graph::read(&project.dir, &project.raw)?;
    Ok(())
}

pub(super) fn captured_project(request: &AudioRecovery) -> Result<Project> {
    let mut project = request.project.clone();
    let mix = &request.mix;
    anyhow::ensure!(
        request.position.is_finite() && request.position >= 0.,
        "Invalid recovery position"
    );
    anyhow::ensure!(
        mix.original == project.original
            && mix.lanes
                == project
                    .lanes
                    .iter()
                    .map(|(slot, _)| *slot)
                    .collect::<Vec<_>>()
            && mix.custom == project.custom_tracks(),
        "Recovery track identity differs from the retained document"
    );
    crate::project_store::update_mix(project.raw.clone(), mix)?;
    project.gain = mix.gain;
    project.muted = mix.muted;
    project.solo = mix.solo;
    project.master = mix.master;
    project.tempo = mix.tempo;
    project.transpose = mix.transpose;
    project.looping = mix.looping;
    project.selection = mix.selection;
    project.view = Some(mix.view);
    project.metronome = mix.metronome.clone();
    project.beat = mix.beat.clone();
    project.carry = mix.carry.clone();
    verify_media(&project)?;
    Ok(project)
}

pub(super) fn prepare(
    request: &AudioRecovery,
    epoch: u64,
    latest: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    handoff: Arc<AtomicU64>,
    uid: &str,
    provider:crate::audio_devices::Provider,
    provider_retired:Arc<AtomicU64>,
    manifest:Option<jobs::Manifest>,
    existing:&mut Option<Connection>,
    restore_saved_output:bool,
) -> Result<(Status, RecoveredMedia)> {
    anyhow::ensure!(
        uid.len() <= 2000 && !uid.contains('\0'),
        "Invalid output device"
    );
    let mut project = request.project.clone();
    if existing.is_none() {
        *existing = Some(Connection::open(None,StartupEpoch::Project(epoch),latest.clone(),alive.clone(),handoff,uid,provider,provider_retired,None)?.0);
    }
    let child = existing.as_mut().unwrap();
    child.epoch=epoch;
    let retain_route = request.restore_saved_output && child.load_id == epoch
        && child.project_dir.as_ref().is_some_and(|dir| dir != &project.dir);
    // Provider/output is established before master, then the paused project.
    // A healthy same-project recovery uses the existing in-process route seam.
    if child.ownership["parked"]==true {child.command("unpark")?;}
    if !restore_saved_output && !retain_route {
        child.output_route(uid).map_err(|error|anyhow::anyhow!("{}",match error {
            OutputRouteFailure::Refused { detail, .. } | OutputRouteFailure::Disconnected(detail) => detail,
        }))?;
    } else if retain_route {
        child.command("pause")?;
        let receipt = settle_playback_receipt(child.ownership.clone(), Duration::from_secs(2),
            || alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
            || child.raw_command_for("status", Duration::from_secs(10)))?;
        anyhow::ensure!(matches!(receipt, PlaybackReceipt::Applied(status) if !status.playing),
            "Native playback did not pause for the saved media rebind");
    }
    child.command(&format!("master {}",project.master))?;
    let receipt=if child.load_id==epoch {
        // A publication reanchors this same open song to its saved files. It
        // is not another Open epoch: use the existing lane transaction rather
        // than recycling a project loadId or replacing the process.
        if child.project_dir.as_ref()!=Some(&project.dir) {
            child.replace_lanes(&project).map_err(|error|anyhow::anyhow!("{}",match error {
                LaneReplaceFailure::Refused(e)|LaneReplaceFailure::Disconnected(e)|LaneReplaceFailure::Committed(e)=>e}))?;
            // Same open song and take owner. A new load clears this in-memory alias.
            if child.voice_song_dir.is_none() { child.voice_song_dir = child.project_dir.clone(); }
            child.project_dir=Some(project.dir.clone());child.loaded_stamps=project.lane_stamps.clone();
            child.loaded_lanes=project.lanes.iter().filter_map(|(slot,_)|project.lane_specs.iter().find(|lane|lane.slot==*slot).cloned()).collect();
        }
        child.raw_command_for("status",Duration::from_secs(10))?
    }else {child.load_project(&project,epoch,manifest)?};
    let initial = Status::parse_prepare(&receipt)?;
    let media = RecoveredMedia {
        peaks: peaks_from(&receipt, true)?,
        vocal_duration: vocal_lane_duration(&receipt)?,
    };
    child.command(&format!("master {}", project.master))?;
    for (lane, (slot, _)) in project.lanes.iter().enumerate() {
        child.command(&format!(
            "lane {lane} {} {} {}",
            project.gain[*slot],
            u8::from(project.muted[*slot]),
            u8::from(project.solo[*slot])
        ))?;
    }
    let mut status = if project.has_audio() {
        child.metronome(&crate::beat::commands(
            &project.metronome,
            project.beat.as_ref(),
        )?)?;
        if let Some((start, end)) = effective_loop(&project, initial.duration) {
            child.command(&format!("loop {start} {end}"))?;
        }
        if let Some(plan) = open_carry_plan(&mut project, initial.duration as f64)? {
            child.carry_with_arming(&plan, false)?;
        }
        settled_seek(child, request.position)?
    } else {
        let status = child.command("status")?;
        anyhow::ensure!(
            status.empty_project
                && !status.playing
                && status.position == 0.
                && status.physical_output_released,
            "Empty project recovery opened song audio"
        );
        status
    };
    status.waveform_sources = initial.waveform_sources;
    if restore_saved_output {
        // The replacement starts with the saved preference; validate the
        // effective route against the inventory used by project prepare.
        verify_restored_output(&receipt, uid, &status.output_uid)?;
    } else if !retain_route {
        anyhow::ensure!(uid.is_empty() || status.output_uid == uid,
            "Native output differs from the selected device");
    }
    anyhow::ensure!(
        alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
        "Output recovery superseded"
    );
    Ok((status, media))
}

fn effective_loop(project: &Project, duration: f64) -> Option<(f64, f64)> {
    // None preserves the document's implicit full-song selection. Only the
    // native command needs concrete bounds from the newly opened media.
    project.looping.then(|| project.selection.unwrap_or((0., duration)))
}

/// A source handoff must finish the callback-applied paused seek before a
/// queued Loop/Play can be mistaken for its acknowledgement.
pub(super) fn settled_seek(child: &mut Connection, position: f64) -> Result<Status> {
    anyhow::ensure!(
        position.is_finite() && position >= 0.,
        "Invalid restored position"
    );
    let before = child.command("status")?;
    anyhow::ensure!(
        !before.playing && !before.training_only && !before.empty_project,
        "Restoration requires a paused song graph"
    );
    let target = position.min(before.duration);
    child.command(&format!("seek {target}"))?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let status = child.command("status")?;
        if !status.playing
            && !status.counting_in
            && status.seek_count > before.seek_count
            && (status.position - target).abs() <= 0.025
        {
            return Ok(status);
        }
        anyhow::ensure!(
            Instant::now() < deadline,
            "Restored native seek did not settle paused"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

#[derive(Default)]
pub(crate) struct AutomaticRecoveryBudget {
    epoch:u64,
    consecutive:u8,
    automatic_serial:Option<u64>,
}
impl AutomaticRecoveryBudget {
    pub(crate) fn permits(&self,epoch:u64)->bool {self.epoch!=epoch || self.consecutive<3}
    pub(crate) fn admitted(&mut self,epoch:u64,serial:u64) {
        if self.epoch!=epoch {self.reset(epoch);}
        assert!(self.permits(epoch));
        self.consecutive+=1;
        self.automatic_serial=Some(serial);
    }
    pub(crate) fn finished(&mut self,epoch:u64,serial:u64,success:bool) {
        if self.epoch==epoch && self.automatic_serial==Some(serial) {
            // A paused automatic restore alone must not enable an endless
            // crash/restore loop. Normal Open, manual reload or Play resets it.
            self.automatic_serial=None;
        }else if success {self.reset(epoch);}
    }
    pub(crate) fn reset(&mut self,epoch:u64) {self.epoch=epoch;self.consecutive=0;self.automatic_serial=None;}
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "singz-audio-recovery-{}",
                crate::drive_http::random_id().unwrap()
            ));
            fs::create_dir_all(dir.join("stems")).unwrap();
            fs::write(
                dir.join("stems/vocals.wav"),
                b"captured native media identity",
            )
            .unwrap();
            fs::write(
                dir.join("project.json"),
                br#"{"version":2,"name":"Recovery","settings":{},"foreign":{"keep":true}}"#,
            )
            .unwrap();
            Self(dir.canonicalize().unwrap())
        }
        fn request(&self) -> AudioRecovery {
            let project = read_project(&self.0).unwrap();
            let mix = crate::project_store::Mix {
                carry: project.carry.clone(),
                metronome: project.metronome.clone(),
                beat: project.beat.clone(),
                original: project.original,
                lanes: project.lanes.iter().map(|(slot, _)| *slot).collect(),
                custom: project.custom_tracks(),
                gain: project.gain,
                muted: project.muted,
                solo: project.solo,
                master: project.master,
                transpose: project.transpose,
                tempo: project.tempo,
                looping: false,
                selection: Some((0., 10.)),
                view: (0., 10.),
            };
            AudioRecovery {
                replace: true,
                restore_saved_output: false,
                project,
                mix,
                position: 2.,
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn recovery_uses_unsaved_accepted_mix_without_readopting_disk_settings() {
        let fixture = Fixture::new();
        let mut request = fixture.request();
        let before = fs::read(fixture.0.join("project.json")).unwrap();
        request.mix.master = 0.31;
        request.mix.gain[0] = 0.47;
        request.mix.muted[0] = true;
        request.mix.tempo = 0.8;
        request.mix.transpose = 2;
        request.mix.looping = true;
        request.mix.selection = Some((1., 4.));
        let captured = captured_project(&request).unwrap();
        assert_eq!(captured.master, 0.31);
        assert_eq!(captured.gain[0], 0.47);
        assert!(captured.muted[0]);
        assert_eq!(captured.tempo, 0.8);
        assert_eq!(captured.transpose, 2);
        assert_eq!(captured.selection, Some((1., 4.)));
        assert_eq!(captured.metadata_hash, request.project.metadata_hash);
        assert_eq!(captured.raw, request.project.raw);
        assert_eq!(fs::read(fixture.0.join("project.json")).unwrap(), before);
    }
    #[test]
    fn recovery_without_selection_restores_full_song_loop_without_materializing_selection() {
        let fixture = Fixture::new();
        let mut request = fixture.request();
        request.mix.looping = true;
        request.mix.selection = None;
        let mut project = captured_project(&request).unwrap();
        let raw = project.raw.clone();
        assert_eq!(effective_loop(&project, 12.), Some((0., 12.)));
        assert_eq!(project.selection, None);
        assert_eq!(project.raw, raw);
        project.selection = Some((1., 4.));
        assert_eq!(effective_loop(&project, 12.), Some((1., 4.)));
        project.looping = false;
        assert_eq!(effective_loop(&project, 12.), None);
    }
    #[test]
    fn recovery_refuses_missing_or_changed_media_metadata_and_track_inventory() {
        let fixture = Fixture::new();
        let mut request = fixture.request();
        request.mix.lanes.clear();
        assert!(captured_project(&request).is_err());
        let mut request = fixture.request();
        request.position = f64::NAN;
        assert!(captured_project(&request).is_err());
        let mut request = fixture.request();
        request.project.lane_stamps.clear();
        assert!(captured_project(&request).is_err());
        let request = fixture.request();
        // Both old fixture strings were accidentally 30 bytes; a filesystem
        // can give two immediate writes the same timestamp. Exercise the
        // size-and-mtime identity contract with a guaranteed size change.
        let replacement = b"changed retained audio with a distinct length";
        assert_ne!(replacement.len() as u64, request.project.lane_stamps[0].0);
        fs::write(fixture.0.join("stems/vocals.wav"), replacement).unwrap();
        assert!(
            captured_project(&request)
                .unwrap_err()
                .to_string()
                .contains("Loaded audio changed")
        );
        let request = fixture.request();
        fs::write(
            fixture.0.join("project.json"),
            br#"{"version":2,"settings":{},"name":"Foreign replacement"}"#,
        )
        .unwrap();
        assert!(
            captured_project(&request)
                .unwrap_err()
                .to_string()
                .contains("metadata changed")
        );
    }
    #[test]
    fn publication_adoption_is_bound_to_the_writers_exact_metadata_hash() {
        let fixture = Fixture::new();
        let request = fixture.request();
        let publication = Publication {
            path: fixture.0.clone(),
            metadata_hash: request.project.metadata_hash.clone(),
        };
        assert_eq!(
            read_publication(&publication).unwrap().metadata_hash,
            publication.metadata_hash
        );
        fs::write(
            fixture.0.join("project.json"),
            br#"{"version":2,"settings":{},"name":"Replaced after Save"}"#,
        )
        .unwrap();
        assert!(
            read_publication(&publication)
                .unwrap_err()
                .to_string()
                .contains("publication could be adopted")
        );
    }
    #[cfg(unix)]
    #[test]
    fn recovery_refuses_linked_media_even_when_its_stamp_is_preserved() {
        let fixture = Fixture::new();
        let request = fixture.request();
        let source = fixture.0.join("stems/vocals.wav");
        let moved = fixture.0.join("original.wav");
        fs::rename(&source, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &source).unwrap();
        assert!(captured_project(&request).is_err());
    }
}
