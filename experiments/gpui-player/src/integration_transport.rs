//! The helper's single owner. Helper messages and continuations share one FIFO.
use super::*;
#[derive(Clone, Copy, PartialEq, Eq)]
enum PendingAdoption {
    Open(u64),
    Lanes(u64, u64),
    Recovery(u64, u64),
}
impl PendingAdoption {
    fn epoch(self) -> u64 {
        match self {
            Self::Open(e) | Self::Lanes(e, _) | Self::Recovery(e, _) => e,
        }
    }
    fn holds(self, request: &Request) -> bool {
        if matches!(request, Request::Output(..)) {
            return true;
        }
        if request.helper_epoch() != Some(self.epoch()) {
            return false;
        }
        match self {
            Self::Open(_) | Self::Recovery(..) => true,
            Self::Lanes(..) => match request {
                // These operate on the adopted graph while joins prepare its
                // successor. Future-graph mix edits wait for that transaction.
                Request::Playback(..)
                | Request::Rate(..)
                | Request::Metronome(..)
                | Request::RestoreSeek(..) => false,
                Request::Control(_, command) => {
                    !matches!(command.as_str(), "play" | "pause" | "stop" | "status")
                        && !command.starts_with("seek ")
                }
                _ => true,
            },
        }
    }
}

/// Status cadence while playing, counting in, cueing or monitoring.
pub(super) const STATUS_ACTIVE: Duration = Duration::from_millis(33);
/// Status cadence for a paused helper: nothing moves, so a status only has to
/// notice a lost device or an external change. Every command resets to
/// `STATUS_ACTIVE`, so the first status after a Play is not delayed by it.
pub(super) const STATUS_IDLE: Duration = Duration::from_millis(500);
/// An output meter below this (-80 dBFS) is at rest: the helper's held peak only
/// decays geometrically and takes tens of seconds to reach exactly zero.
pub(super) const METER_REST: f32 = 1.0e-4;
/// How often to ask the helper for status given what the last one reported.
pub(super) fn status_period_for(status: &Status, monitor_running: bool, training: bool) -> Duration {
    if status.playing || status.counting_in || status.cue.active || status.output_peak > METER_REST || monitor_running || training {
        STATUS_ACTIVE
    } else {
        STATUS_IDLE
    }
}
pub(super) fn run(
    requests: Receiver<Request>,
    jobs: jobs::Sender,
    events: mpsc::Sender<Event>,
    latest: Arc<AtomicU64>,
    alive: Arc<AtomicBool>,
    telemetry: Arc<Mutex<Option<(u64, Status)>>>,
    training_intent: Arc<AtomicU64>,
    copy_handoff: Arc<AtomicU64>,
    save_reanchors: save_worker::Reanchors,
    playback_intent: Arc<AtomicU64>,
    provider_selected: Arc<AtomicU64>,
    provider_pending: Arc<AtomicU64>,
    provider_retired: Arc<AtomicU64>,
    mut output_uid: String,
    mut provider_state: provider_control::ProviderState,
    owner_busy: Arc<AtomicBool>,
) {
    let _exit = ActorExit::new(events.clone(), latest.clone(), alive.clone());
    let mut connection: Option<Connection> = None;
    let mut active_training: Option<(u64, u64)> = None;
    let mut capture_cleanup = None;
    let mut poll = Instant::now();
    let mut route_poll = Instant::now();
    let mut status_period = STATUS_ACTIVE;
    let mut recovery_inflight = None;
    let mut provider_inflight = false;
    let mut pending_adoption: Option<PendingAdoption> = None;
    let mut pending_lane_met: Option<PendingLaneMet> = None;
    let mut pending_recovery: Option<(
        u64,
        u64,
        Connection,
        Option<provider_control::PendingWork>,
    )> = None;
    let mut deferred = std::collections::VecDeque::<Request>::new();
    let mut ready = std::collections::VecDeque::<Request>::new();
    let mut voice_session = voice_runtime::Session::default();
    while alive.load(Ordering::Acquire) {
        if expire_voice_quarantine(&mut connection,&events,&latest) {
            active_training=None;training_intent.store(0,Ordering::Release);
            *telemetry.lock().unwrap_or_else(|e|e.into_inner())=None;
        }
        if let Some(child) = connection.as_mut() { child.cleanup_late_voice_begin(); }
        if let Some(generation) = capture_cleanup {
            // A timed-out begin/end may already have applied. Drain its reply
            // before retrying the same generation's release on this pipe.
            if connection.as_mut().is_none_or(|child| {
                child.end_capture(generation).is_ok()
                    || child.pipe_closed.load(Ordering::Acquire)
            }) {
                capture_cleanup = None;
            }
        }
        let current_epoch = latest.load(Ordering::Acquire);
        if pending_adoption.is_some_and(|pending| pending.epoch() != current_epoch) {
            reject_deferred(
                &mut deferred,
                retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                &events,
            );
            pending_lane_met = None;
        }
        if pending_recovery
            .as_ref()
            .is_some_and(|(epoch, ..)| *epoch != current_epoch)
        {
            if let Some((_,_,child,_))=pending_recovery.take() {child.retire();}
            recovery_inflight = None;
        }
        if pending_adoption.is_none() && !provider_inflight {
            if connection.is_none() && voice_session.wants_idle_capture(current_epoch) {
                // No project snapshot exists to drive the usual paused
                // recovery. Attempt the no-song owner once for this loss.
                voice_session.idle_epoch = None;
                let result = Connection::open(
                    None, StartupEpoch::Shared(current_epoch), latest.clone(), alive.clone(), copy_handoff.clone(),
                    &output_uid, crate::audio_devices::Provider::from_code(provider_selected.load(Ordering::Acquire)),
                    provider_retired.clone(), None,
                );
                match result {
                    Ok((child, _)) => connection = Some(child),
                    Err(error) => { let _ = events.send(Event::Voice(crate::voice::Notice::Rearmed(Err(error.to_string())))); }
                }
            }
            if let Some(child) = connection.as_mut().filter(|child| child.epoch == latest.load(Ordering::Acquire)) {
                voice_session.restore(child, &events);
            }
        }
        let idle_helper=connection.as_ref().is_some_and(|c|c.project_dir.is_none())
            && active_training.is_none() && training_intent.load(Ordering::Acquire)==0
            && connection.as_ref().is_none_or(|c|!c.voice_busy() && c.awaiting_late_reply.is_none());
        let logical_owner=connection.is_some() && !idle_helper;
        owner_busy.store(logical_owner || pending_recovery.is_some() || active_training.is_some(),Ordering::Release);
        provider_state.publish(&events,latest.load(Ordering::Acquire),logical_owner || pending_recovery.is_some(),
            active_training.is_some(),training_intent.load(Ordering::Acquire),idle_helper);
        // Cancellation intent bypasses the bounded command queue. Navigation
        // must still retire a live cue if that queue is full.
        if let Some((epoch, generation)) = active_training {
            if training_intent.load(Ordering::Acquire) != generation
            {
                if let Some(child) = connection.as_mut().filter(|c| c.epoch == epoch) {
                    if let Err(error)=child.command(&format!("cue-cancel {generation}")) {retire_failed_connection(&mut connection,&error);}
                }
                active_training = None;
            }
        }
        let request = if let Some(request) = ready.pop_front() {
            Ok(request)
        } else if connection.as_ref().is_none_or(|child| {
            child.project_dir.is_none() && !child.voice_busy() && child.awaiting_late_reply.is_none()
        }) && active_training.is_none() && capture_cleanup.is_none() {
            #[cfg(test)]
            jobs.hooks.idle_recv.store(true, Ordering::Release);
            let received = requests
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected);
            #[cfg(test)]
            jobs.hooks.idle_recv.store(false, Ordering::Release);
            received
        } else {
            requests.recv_timeout(status_period.saturating_sub(poll.elapsed()))
        };
        let (request, mut admission) = match request {
            Ok(Request::Admitted(request, permit)) => (Ok(*request), Some(permit)),
            request => (request, None),
        };
        // Any command can change what the helper is doing: poll at the playing
        // rate until a status shows it at rest again.
        if request.as_ref().is_ok_and(|request| !matches!(request, Request::Wake)) {
            status_period = STATUS_ACTIVE;
        }
        if alive.load(Ordering::Acquire)
            && request
                .as_ref()
                .is_ok_and(|request| pending_adoption.is_some_and(|pending| pending.holds(request)))
        {
            // Whatever ends this wait, the previous input is no longer wanted.
            if matches!(&request, Ok(Request::Voice(_, crate::voice::Request::Arm { .. }, ..))) {
                voice_session.forget_arm();
            }
            deferred.push_back(request.unwrap().admitted(admission.take()));
            continue;
        }
        #[cfg(test)]
        jobs.hooks.wakes.fetch_add(1, Ordering::Relaxed);
        // Save completion is memory-only here. Do this after waiting, so a
        // command sent in response to Saved cannot overtake its cache update.
        let reanchors =
            std::mem::take(&mut *save_reanchors.lock().unwrap_or_else(|e| e.into_inner()));
        for saved in reanchors {
            if let Some(child) = connection.as_mut().filter(|child| {
                child.epoch == saved.epoch && child.project_dir.as_ref() == Some(&saved.dir)
            }) {
                for (index, lane) in child.loaded_lanes.iter_mut().enumerate() {
                    if let Some(source) = saved.custom.iter().find(|source| source.id == lane.id) {
                        lane.file = source.file.clone();
                        if let Some((_, stamp)) = saved.stamps.iter().find(|(id, _)| id == &lane.id)
                        {
                            if let Some(target) = child.loaded_stamps.get_mut(index) {
                                *target = *stamp;
                            }
                        }
                    }
                }
            }
        }
        if request.as_ref().is_ok_and(|r| {
            provider_control::ownership_request(r)
                || matches!(r, Request::AdoptOpen(..) | Request::AdoptRecovery(..))
                || matches!(r, Request::Voice(..))
        }) {
            owner_busy.store(true, Ordering::Release);
        }
        let mut _provider_work = request
            .as_ref()
            .ok()
            .filter(|r| provider_control::ownership_request(r))
            .map(|_| {
                provider_control::PendingWork(provider_pending.clone(), jobs.transport.clone())
            });
        match request {
            Ok(request) if !alive.load(Ordering::Acquire) => {
                if request.is_preference() {
                    let _ = jobs.send(jobs::Job::Forward(request, None));
                }
                break;
            }
            Ok(Request::Wake) => {}
            Ok(Request::Voice(epoch, request, reply, _lease)) => {
                let arming = matches!(request, crate::voice::Request::Arm { .. });
                let result = (|| {
                    ensure_project_load_current(epoch, &latest)?;
                    ensure!(!provider_inflight, "Native audio is busy");
                    if connection.is_none() {
                        #[cfg(test)]
                        jobs.hooks.enter("voice-start", &alive);
                        let (child, _) = Connection::open(
                            None, StartupEpoch::Shared(epoch), latest.clone(), alive.clone(), copy_handoff.clone(),
                            &output_uid, crate::audio_devices::Provider::from_code(provider_selected.load(Ordering::Acquire)),
                            provider_retired.clone(), None,
                        )?;
                        connection = Some(child);
                        ensure_project_load_current(epoch, &latest)?;
                    }
                    let child = connection.as_mut().filter(|child| child.epoch == epoch).context("Voice song changed")?;
                    voice_session.request(child, &events, request)
                })();
                if arming && result.is_err() { voice_session.forget_arm(); }
                if let Err(error) = &result {
                    if error.is::<take_lane::Fault>() && connection.is_some() {
                        let event = transport_failure_event(epoch,error,last_native_position(&connection));
                        retire_failed_connection(&mut connection,error);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,event);
                    }
                }
                if connection.as_ref().is_some_and(|child| child.pipe_closed.load(Ordering::Acquire)) {
                    let position = last_native_position(&connection);
                    discard_connection(&mut connection, ConnectionEnd::HelperExit);
                    let _ = events.send(Event::HelperExited(epoch, HelperEof.to_string(), position, None));
                }
                let _ = reply.send(result.map_err(|error| error.to_string()));
            }
            Ok(Request::Microphone(command, reply, _permit)) => {
                let begin = matches!(&command, capture::Command::Begin(..));
                let cleanup = match &command {
                    capture::Command::Begin(generation,..) | capture::Command::End(generation) => Some(*generation),
                    _ => None,
                };
                let epoch = latest.load(Ordering::Acquire);
                let result = (|| {
                    if begin && connection.is_none() {
                        anyhow::ensure!(pending_recovery.is_none(), "Audio recovery is in progress");
                        let (child, _) = Connection::open(
                            None, StartupEpoch::Shared(epoch), latest.clone(), alive.clone(), copy_handoff.clone(),
                            &output_uid,
                            crate::audio_devices::Provider::from_code(provider_selected.load(Ordering::Acquire)),
                            provider_retired.clone(), None,
                        )?;
                        connection = Some(child);
                        ensure_project_load_current(epoch, &latest)?;
                    }
                    anyhow::ensure!(!begin || capture_cleanup.is_none(), "Previous microphone release is pending");
                    connection.as_mut().ok_or(capture::OwnerGone)?.capture_request(command)
                })();
                if let Err(error) = &result {
                    if connection.as_ref().is_some_and(|child| {
                        helper_exited(error) || child.pipe_closed.load(Ordering::Acquire)
                    }) {
                        let failed_epoch = connection.as_ref().unwrap().epoch;
                        let failure = transport_failure_event(failed_epoch, &HelperEof.into(), last_native_position(&connection));
                        discard_connection(&mut connection, ConnectionEnd::HelperExit);
                        capture_cleanup = None;
                        active_training = None;
                        training_intent.store(0, Ordering::Release);
                        *telemetry.lock().unwrap_or_else(|e|e.into_inner()) = None;
                        if failed_epoch == latest.load(Ordering::Acquire) {
                            let _ = events.send(failure);
                        }
                        let _ = reply.send(Err(capture::OwnerGone.into()));
                        continue;
                    }
                    if capture_cleanup.is_none() && connection.is_some() && !error.is::<ReadCancelled>() {
                        capture_cleanup = cleanup;
                    }
                }
                let _ = reply.send(result);
            }
            Ok(Request::OpenPreparationFailed(epoch, error)) => {
                if pending_adoption == Some(PendingAdoption::Open(epoch)) {
                    if adopt_current(epoch, None, &latest, &alive)
                        && let Some(child) = connection.as_mut().filter(|child| child.project_dir.is_none())
                    {
                        if let Some((_, generation)) = active_training.filter(|(cue_epoch, _)| *cue_epoch == child.epoch) {
                            active_training = Some((epoch, generation));
                        }
                        // Keep the native load ID. Only the Rust owner moves to the current epoch.
                        child.epoch = epoch;
                    }
                    reject_deferred_with_error(
                        &mut deferred,
                        retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                        &events,
                        &error,
                        true,
                    );
                    let _ = events.send(Event::Error(epoch, error, Severity::Fatal));
                }
            }
            Ok(Request::LanePreparationFailed(epoch, serial, error, refused)) => {
                if pending_adoption == Some(PendingAdoption::Lanes(epoch, serial)) {
                    let _ = events.send(Event::LanesReplaced(epoch, serial, Err(error.clone())));
                    reject_deferred_with_error(
                        &mut deferred,
                        retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                        &events,
                        &error,
                        true,
                    );
                    let _ = jobs.send(jobs::Job::Restart(refused, epoch));
                }
            }
            Ok(Request::AdoptMetronomePreferences(epoch, met)) => {
                jobs.record_metronome(epoch, 0, met);
            }
            Ok(Request::Open(epoch, path, fallback, confirmed, overlay, voice_target)) => {
                if !adopt_current(epoch, None, &latest, &alive) {
                    continue;
                }
                if let Some((_,_,child,_))=pending_recovery.take() {child.retire();}
                recovery_inflight = None;
                if pending_adoption.is_none_or(|pending| pending.epoch() != epoch) {
                    reject_deferred(
                        &mut deferred,
                        retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                        &events,
                    );
                }
                pending_lane_met = None;
                pending_adoption = Some(PendingAdoption::Open(epoch));
                let fallback = fallback.or_else(|| {
                    Some(
                        jobs.metronome
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .clone(),
                    )
                });
                let request = Request::Open(epoch, path, fallback, confirmed, overlay, voice_target)
                    .admitted(admission.take());
                let _ = jobs.send(jobs::Job::Forward(request, _provider_work.take()));
            }
            #[cfg(test)]
            Ok(Request::ProbeVoiceLeases(reply)) => {
                let _=reply.send(connection.as_ref().map(|c|(c.helper.id().unwrap(),c.voice.capture_generation,c.voice.monitor_generation,c.voice.take_generation.is_some())));
            }
            #[cfg(test)]
            Ok(Request::ActorBarrier(ack)) => {
                let _ = ack.send(());
            }
            #[cfg(test)]
            Ok(Request::InstallTestConnection(child, ack)) => {
                connection = Some(child);
                let _ = ack.send(());
            }
            #[cfg(test)]
            Ok(Request::ReceiptFence(epoch, serial, reply)) => {
                if let Some((e, status)) = &*telemetry.lock().unwrap() {
                    if *e == epoch {
                        let _ = reply.send((epoch, serial, status.clone()));
                    }
                }
            }
            Ok(Request::Training(epoch, phrase)) => {
                let generation = phrase.generation;
                if epoch != latest.load(Ordering::Acquire)
                    || training_intent.load(Ordering::Acquire) != generation
                {
                    continue;
                }
                let cue_started = Instant::now();
                let mut refused=false;
                let result = (|| -> Result<Option<Status>> {
                    if connection.is_none() {
                        let (child, _) = Connection::open(
                            None,
                            StartupEpoch::Shared(epoch),
                            latest.clone(),
                            alive.clone(),
                            copy_handoff.clone(),
                            &output_uid,
                            crate::audio_devices::Provider::from_code(
                                provider_selected.load(Ordering::Acquire),
                            ),
                            provider_retired.clone(),
                            None,
                        )?;
                        connection = Some(child);
                        ensure_project_load_current(epoch, &latest)?;
                        if training_intent.load(Ordering::Acquire) != generation {
                            return Ok(None);
                        }
                    }
                    let child = connection
                        .as_mut()
                        .filter(|c| c.epoch == epoch)
                        .context("Training audio project changed")?;
                    let status = match child.classified_command(&phrase.command()?) {
                        CommandOutcome::Applied(status)=>status,
                        CommandOutcome::Refused {error,retained}=>{
                            refused=true;
                            *telemetry.lock().unwrap_or_else(|e|e.into_inner())=Some((epoch,retained));
                            bail!("{error}");
                        },
                        CommandOutcome::Fault(error)=>return Err(error),
                    };
                    if training_intent.load(Ordering::Acquire) != generation {
                        child.command(&format!("cue-cancel {generation}"))?;
                        return Ok(None);
                    }
                    Ok(Some(status))
                })();
                if let Err(error) = &result && !refused {
                    retire_failed_connection(&mut connection,error);
                    *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch, format!("{error:#}")));
                }
                if let Ok(Some(status))=&result {
                    crate::diagnostics::info("training", format!("cue setup · shared native host · {:.1} ms",
                        crate::diagnostics::elapsed_ms(cue_started)));
                    active_training = Some((epoch, generation));
                    // This receipt also changes the song's output ownership
                    // (notably a zero-lane document). Publish it with the cue
                    // event instead of leaving UI state at its pre-cue poll.
                    *telemetry.lock().unwrap_or_else(|e|e.into_inner())=Some((epoch,status.clone()));
                }
                let _ = events.send(Event::Training(
                    epoch,
                    generation,
                    result.map_err(|e| format!("{e:#}")),
                ));
            }
            Ok(Request::CancelTraining(epoch, generation)) => {
                if active_training == Some((epoch, generation)) {
                    active_training = None;
                }
                let result = (|| -> Result<Option<Status>> {
                    if let Some(child) = connection.as_mut().filter(|c| c.epoch == epoch) {
                        let status = child.command(&format!("cue-cancel {generation}"))?;
                        // A skipped Training request never replaces the helper's
                        // previous cue generation. A different generation means
                        // there is no cue for this cancel to report.
                        if status.cue.generation != generation {
                            return Ok(None);
                        }
                        if status.training_only
                            && training_intent.load(Ordering::Acquire) == 0
                            && !status.cue.active
                            && status.cue.start_host_ns == 0
                        {
                            return Ok(None);
                        }
                        return Ok(Some(status));
                    }
                    Ok(None)
                })();
                if let Err(error) = &result {
                    retire_failed_connection(&mut connection,error);
                    *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch, format!("{error:#}")));
                }
                *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                let _ = events.send(Event::Training(
                    epoch,
                    generation,
                    result.map_err(|e| format!("{e:#}")),
                ));
            }
            #[cfg(feature = "ui-tests")]
            Ok(Request::FailOwnedAudio(epoch)) => {
                if epoch == latest.load(Ordering::Acquire)
                    && std::env::var("SINGZ_MUTE").as_deref() == Ok("1")
                {
                    if let Some(child) = connection.as_mut().filter(|c| c.epoch == epoch) {
                        // Fault only this backend's child, and reap/publish before
                        // a queued command can misclassify its resulting broken pipe.
                        let _ = child.helper.kill();
                        discard_connection(&mut connection,ConnectionEnd::HelperExit);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        training_intent.store(0, Ordering::Release);
                        active_training = None;
                        publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch, crate::i18n::t("player.failure.providerFailure")));
                    }
                }
            }
            #[cfg(feature = "ui-tests")]
            Ok(Request::ProbeOwnedAudio(epoch, reply)) => {
                let result = (|| -> Result<OwnedAudioProbe> {
                    anyhow::ensure!(
                        alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
                        "Native probe superseded"
                    );
                    let child = connection
                        .as_mut()
                        .filter(|c| c.epoch == epoch)
                        .context("No matching owned helper for native probe")?;
                    let helper_pid = child.helper.id()?;
                    let status = child.command("status")?;
                    anyhow::ensure!(
                        alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
                        "Native probe superseded"
                    );
                    Ok(OwnedAudioProbe {
                        epoch,
                        helper_pid,
                        monitor_leased: child.voice.monitor_generation != 0,
                        active_training,
                        status,
                    })
                })()
                .map_err(|error| format!("{error:#}"));
                let _ = reply.send(result);
            }
            Ok(Request::Rate(epoch, serial, rate, transpose)) => {
                if epoch != latest.load(Ordering::Acquire) {
                    let _ = events.send(Event::Rate(
                        epoch,
                        serial,
                        Err("Tempo request superseded".into()),
                    ));
                    continue;
                }
                let result = if active_training.is_some() {
                    Err(RateFailure::Refused(
                        "Stop training before changing tempo".into(),
                    ))
                } else {
                    match connection.as_mut().filter(|c| c.epoch == epoch) {
                        Some(child) => child.rate(rate, transpose),
                        None => Err(RateFailure::Refused("Native project is unavailable".into())),
                    }
                };
                #[cfg(feature = "ui-tests")]
                if result.is_ok() && (std::env::var_os("SINGZ_GPUI_TRANSPORT_TIMING_TEST").is_some()
                    || std::env::var_os("SINGZ_GPUI_DURING_SAVE_TEST").is_some())
                {
                    if let Some(gate) = std::env::var_os("SINGZ_GPUI_RATE_RECEIPT_GATE")
                        .map(PathBuf::from)
                        .filter(|p| p.exists())
                    {
                        let _ = fs::write(gate.with_extension("ready"), b"native-rate-applied");
                        let deadline = Instant::now() + Duration::from_secs(5);
                        while gate.exists()
                            && alive.load(Ordering::Acquire)
                            && latest.load(Ordering::Acquire) == epoch
                            && Instant::now() < deadline
                        {
                            thread::sleep(Duration::from_millis(5));
                        }
                    }
                }
                match result {
                    Ok(status) => {
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((epoch, status.clone()));
                        let _ = events.send(Event::Rate(epoch, serial, Ok(status)));
                    }
                    Err(RateFailure::Refused(error)) => {
                        let _ = events.send(Event::Rate(epoch, serial, Err(error)));
                    }
                    Err(RateFailure::Transport(error)) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        let _ = jobs.send(jobs::Job::Stop(epoch));
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::RateTransportFailed(epoch, serial, error));
                    }
                }
            }
            Ok(Request::Carry(epoch, serial, plan, intent)) => {
                if epoch != latest.load(Ordering::Acquire)
                    || intent.load(Ordering::Acquire) != serial
                {
                    let _ = events.send(Event::Carry(
                        epoch,
                        serial,
                        Err("Carry the line request superseded".into()),
                    ));
                    continue;
                }
                let result = if active_training.is_some() {
                    Err(LaneReplaceFailure::Refused(
                        "Stop training before changing Carry the line"
                            .into(),
                    ).into())
                } else {
                    match connection.as_mut().filter(|c| c.epoch == epoch) {
                        Some(child) => child.carry(&plan),
                        None => Err(LaneReplaceFailure::Refused(
                            "Native project is unavailable".into(),
                        ).into()),
                    }
                };
                #[cfg(feature = "ui-tests")]
                if result.is_ok() && std::env::var_os("SINGZ_GPUI_CARRY_TEST").is_some() {
                    if let Some(gate) = std::env::var_os("SINGZ_GPUI_CARRY_GATE")
                        .map(PathBuf::from)
                        .filter(|path| path.exists())
                    {
                        // The real native transaction has finished. Hold only
                        // delivery, retaining its actual outcome on timeout or
                        // navigation rather than fabricating a failed apply.
                        let _ = fs::write(gate.with_extension("ready"), b"native-carry-applied");
                        let deadline = Instant::now() + Duration::from_secs(5);
                        while gate.exists()
                            && alive.load(Ordering::Acquire)
                            && latest.load(Ordering::Acquire) == epoch
                            && intent.load(Ordering::Acquire) == serial
                            && Instant::now() < deadline
                        {
                            thread::sleep(Duration::from_millis(5));
                        }
                    }
                }
                match result {
                    Ok(status) => {
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((epoch, status.clone()));
                        let _ =
                            events.send(Event::Carry(epoch, serial, Ok((plan.desired, status))));
                    }
                    Err(CarryFailure::Transaction(LaneReplaceFailure::Refused(error))) => {
                        let _ = events.send(Event::Carry(epoch, serial, Err(error)));
                    }
                    Err(CarryFailure::Cancelled) => {
                        retire_failed_connection(&mut connection, &ReadCancelled.into());
                        let _ = events.send(Event::Carry(epoch, serial, Err(ReadCancelled.to_string())));
                    }
                    Err(CarryFailure::Transaction(LaneReplaceFailure::Disconnected(error))) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        let _ = jobs.send(jobs::Job::Stop(epoch));
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::CarryTransportFailed(epoch, serial, error));
                    }
                    Err(CarryFailure::Transaction(LaneReplaceFailure::Committed(error))) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        let _ = jobs.send(jobs::Job::Stop(epoch));
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::CarryCommittedFailed(
                            epoch,
                            serial,
                            plan.desired,
                            error,
                        ));
                    }
                }
            }
            Ok(Request::Metronome(epoch, serial, met, beat)) => {
                if epoch != latest.load(Ordering::Acquire) {
                    continue;
                }
                let commands = match crate::beat::commands(&met, beat.as_ref()) {
                    Ok(v) => v,
                    Err(e) => {
                        let _ = events.send(Event::Metronome(
                            epoch,
                            serial,
                            met.clone(),
                            beat,
                            Err(e.to_string()),
                        ));
                        continue;
                    }
                };
                let mut refused=false;
                let result = (|| -> Result<Status> {
                    let child = connection
                        .as_mut()
                        .filter(|c| c.epoch == epoch)
                        .context("Metronome project changed")?;
                    match child.classified_metronome(&commands) {
                        CommandOutcome::Applied(status)=>Ok(status),
                        CommandOutcome::Refused {error,retained}=>{
                            refused=true;
                            *telemetry.lock().unwrap_or_else(|e|e.into_inner())=Some((epoch,retained));
                            bail!("{error}");
                        },
                        CommandOutcome::Fault(error)=>Err(error),
                    }
                })();
                if result.is_err() && !refused {
                    retire_failed_connection(&mut connection,result.as_ref().unwrap_err());
                    *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    publish_connection_failure(&mut connection,&events,Event::TransportFailed(
                        epoch,
                        "Native metronome update failed; retry the output route in Settings".into(),
                    ));
                }
                if let Ok(status) = &result {
                    *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some((epoch, status.clone()));
                }
                if result.is_ok() {
                    if let Some(PendingAdoption::Lanes(e, lane_serial)) =
                        pending_adoption.filter(|pending| pending.epoch() == epoch)
                    {
                        pending_lane_met = Some((e, lane_serial, met.clone(), beat.clone()));
                    }
                    jobs.record_metronome(epoch, serial, met.clone());
                }
                let _ = events.send(Event::Metronome(
                    epoch,
                    serial,
                    met.clone(),
                    beat,
                    result.map_err(|e| format!("{e:#}")),
                ));
            }
            Ok(Request::Playback(epoch, serial, command, armed)) => {
                while !armed.load(Ordering::Acquire) && alive.load(Ordering::Acquire) {
                    thread::yield_now();
                }
                let current = || {
                    alive.load(Ordering::Acquire)
                        && latest.load(Ordering::Acquire) == epoch
                        && playback_intent.load(Ordering::Acquire) == serial
                };
                if !current() {
                    continue;
                }
                let result = (|| -> Result<PlaybackReceipt> {
                    validate_playback_command(&command)?;
                    let child = connection
                        .as_mut()
                        .filter(|child| child.epoch == epoch)
                        .context("Native playback project is unavailable")?;
                    match child.classified_command(&command) {
                        CommandOutcome::Applied(_)=>{},
                        CommandOutcome::Refused {error,retained}=>return Ok(PlaybackReceipt::Refused {error,retained}),
                        CommandOutcome::Fault(error)=>return Err(error),
                    }
                    let reply=child.ownership.clone();
                    let receipt =
                        settle_playback_receipt(reply, Duration::from_secs(2), current, || {
                            child.raw_command_for("status", Duration::from_secs(10))
                        })?;
                    if let PlaybackReceipt::Applied(status) = &receipt {
                        admit_lane_revision(&mut child.lane_revision, status)?;
                        admit_carry_revision(&mut child.carry_revision, status)?;
                    }
                    Ok(receipt)
                })();
                match result {
                    Ok(PlaybackReceipt::Applied(status)) if current() => {
                        publish_playback_receipt(&events, &telemetry, epoch, serial, status)
                    }
                    Ok(PlaybackReceipt::Refused {error,retained})=>{
                        if current() {
                            publish_playback_receipt(&events,&telemetry,epoch,serial,retained);
                            let _=events.send(Event::Error(epoch,error,Severity::Refused(RefusedCommand::Other)));
                        }
                    }
                    Ok(_) => {} // Fully drained clean cancellation; keep the helper for Pause.
                    Err(error) => {
                        // A failed read may leave a late reply in the stream.
                        // Supersession cannot make a faulted connection safe to reuse.
                        let failure=transport_failure_event(epoch,&error,last_native_position(&connection));
                        retire_failed_connection(&mut connection,&error);
                        training_intent.store(0, Ordering::Release);
                        active_training = None;
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        if alive.load(Ordering::Acquire) && epoch == latest.load(Ordering::Acquire)
                        {
                            publish_connection_failure(&mut connection,&events,failure);
                        }
                    }
                }
            }
            Ok(Request::RestoreSeek(epoch, position)) => {
                if epoch != latest.load(Ordering::Acquire) {
                    continue;
                }
                let result = connection
                    .as_mut()
                    .filter(|c| c.epoch == epoch)
                    .context("Native restoration project is unavailable")
                    .and_then(|child| recovery::settled_seek(child, position));
                match result {
                    Ok(status) => {
                        #[cfg(feature = "ui-tests")]
                        let _ = events.send(Event::SourceSeekRestored(epoch, status.clone()));
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((epoch, status));
                    }
                    Err(error) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        training_intent.store(0, Ordering::Release);
                        active_training = None;
                        publish_connection_failure(&mut connection,&events,Event::TransportFailed(
                            epoch,
                            format!("Native source restoration failed: {error:#}"),
                        ));
                    }
                }
            }
            Ok(Request::Region(epoch, serial, target, duration)) => {
                if epoch != latest.load(Ordering::Acquire) {
                    continue;
                }
                let result = if active_training.is_some() {
                    Err(RateFailure::Refused("Stop training before changing the playback region".into()))
                } else {
                    match connection.as_mut().filter(|c| c.epoch == epoch) {
                        Some(child) => child.region(target, duration),
                        None => Err(RateFailure::Refused("Native project is unavailable".into())),
                    }
                };
                match result {
                    Ok(status) => {
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((epoch, status.clone()));
                        let _ = events.send(Event::Region(epoch, serial, Ok(status)));
                    }
                    Err(RateFailure::Refused(error)) => {
                        let _ = events.send(Event::Region(epoch, serial, Err(error)));
                    }
                    Err(RateFailure::Transport(error)) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch, error));
                    }
                }
            }
            Ok(Request::Control(epoch, command)) => {
                if epoch != latest.load(Ordering::Acquire) {
                    continue;
                }
                if let Some(child) = connection.as_mut().filter(|c| c.epoch == epoch) {
                    match child.classified_command(&command) {
                        CommandOutcome::Applied(s) => {
                            *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = Some((epoch, s));
                        }
                        CommandOutcome::Refused {error,retained}=>{
                            *telemetry.lock().unwrap_or_else(|e|e.into_inner())=Some((epoch,retained));
                            let mut words=command.split_whitespace();
                            let refused=match (words.next(),words.next(),words.next()) {
                                (Some("seek"),Some(target),None)=>target.parse::<f64>().ok()
                                    .filter(|target|target.is_finite())
                                    .map(|target|RefusedCommand::Seek {target})
                                    .unwrap_or(RefusedCommand::Other),
                                _=>RefusedCommand::Other,
                            };
                            let _=events.send(Event::Error(epoch,error,Severity::Refused(refused)));
                        }
                        CommandOutcome::Fault(e) => {
                            let failure=transport_failure_event(epoch,&e,last_native_position(&connection));
                            retire_failed_connection(&mut connection,&e);
                            *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            training_intent.store(0, Ordering::Release);
                            active_training = None;
                            publish_connection_failure(&mut connection,&events,failure);
                        }
                    }
                }
            }
            Ok(Request::AdoptOpen(prepared)) => {
                let jobs::Open {
                    admission: _open_admission,
                    epoch,
                    path,
                    confirmed,
                    mut project,
                    met_commands,
                    manifest,
                    pending: _pending,
                } = prepared;
                if !adopt_current(epoch, None, &latest, &alive) {
                    continue;
                }
                let adoption_started = Instant::now();
                let mut opening_audio = false;
                let result = (|| -> Result<(Project, Status, Vec<Vec<f32>>)> {
                    // Validate the recovery path before releasing the previous project.
                    if let Some(target) = confirmed.as_ref() {
                        verify_delete_recovery_path(&path, target)?;
                    }
                    let _ = events.send(Event::OpenName(epoch, project.name.clone()));
                    opening_audio = true;
                    if connection.is_none() {
                        let (child,_)=Connection::open(
                            None,StartupEpoch::Shared(epoch),latest.clone(),alive.clone(),copy_handoff.clone(),
                            &output_uid,crate::audio_devices::Provider::from_code(provider_selected.load(Ordering::Acquire)),
                            provider_retired.clone(),None)?;
                        connection=Some(child);
                    }
                    ensure_project_load_current(epoch, &latest)?;
                    let child = connection.as_mut().unwrap();
                    if child.project_dir.is_none() {
                        voice_session.restore_buffers(child, &events)?;
                        ensure_project_load_current(epoch, &latest)?;
                    }
                    if !project.original && project.has_audio() {
                        let _ = events.send(Event::Opening(epoch, OpenStage::ReadingStems));
                    }
                    crate::diagnostics::open_step(epoch, "audio helper available", adoption_started);
                    let value=child.load_project(&project,epoch,manifest)?;
                    let value=checked_delete_recovery(&path,confirmed.as_ref(),value)?;
                    let mix_started = Instant::now();
                    child.command(&format!("master {}", project.master))?;
                    // Prepare even gridless intent: previews and the global
                    // count-in preference must survive songs without settings.
                    if project.has_audio() {
                        child.metronome(&met_commands)?;
                    }
                    for (lane, (i, _)) in project.lanes.iter().enumerate() {
                        child.command(&format!(
                            "lane {lane} {} {} {}",
                            project.gain[*i],
                            u8::from(project.muted[*i]),
                            u8::from(project.solo[*i])
                        ))?;
                    }
                    crate::diagnostics::open_step(epoch, "restored mixer and metronome", mix_started);
                    let timeline_started = Instant::now();
                    ensure_project_load_current(epoch,&latest)?;
                    let status = Status::parse_prepare(&value)?;
                    let expected_lane_ids: Vec<String> = project.lanes.iter()
                        .filter_map(|(slot, _)| project.lane_id(*slot).map(str::to_owned))
                        .collect();
                    anyhow::ensure!(
                        crate::integration::lane_ids_match(&expected_lane_ids, &status.lane_ids),
                        "Native prepared lane IDs differ from the requested project"
                    );
                    project.vocal_duration = vocal_lane_duration(&value)?;
                    Arc::make_mut(&mut project.pitch)
                        .bind_duration_for_lane(status.duration, project.vocal_duration);
                    if project.has_audio() && (project.looping || project.selection.is_some()) {
                        let target = crate::region_gesture::Target {
                            selection: project.selection,
                            looping: project.looping,
                        };
                        child.command(&target.command(status.duration))?;
                    }
                    if !project.original && project.has_audio() {
                        let _ = events.send(Event::Opening(epoch, OpenStage::DrawingWaveforms));
                    }
                    crate::diagnostics::open_step(epoch, "bound timeline and playback region", timeline_started);
                    let peaks_started = Instant::now();
                    let peaks = peaks_from(&value, true)?;
                    crate::diagnostics::open_step(epoch, "decoded initial envelope reply", peaks_started);
                    if !project.original && project.has_audio() {
                        let _ = events.send(Event::Opening(epoch, OpenStage::StartingPlayback));
                    }
                    let carry_started = Instant::now();
                    let mut configured = if let Some(carry) =
                        open_carry_plan(&mut project, status.duration as f64)?
                    {
                        child.carry_with_arming(&carry, false)?
                    } else {
                        // A genuine empty document has no training-duck graph.
                        // Retain disabled preferences, and confirm its actual
                        // released native state instead of issuing graph IPC.
                        child.command("status")?
                    };
                    configured.waveform_sources = status.waveform_sources;
                    crate::diagnostics::open_step(epoch, "confirmed cue and playback ownership", carry_started);
                    checked_delete_recovery(
                        &path,
                        confirmed.as_ref(),
                        (project, configured, peaks),
                    )
                })();
                match result {
                    Ok((mut project, status, peaks)) => {
                        crate::diagnostics::open_step(epoch, "audio adoption complete", adoption_started);
                        if let Some((_,generation))=active_training {active_training=Some((epoch,generation));}
                        if pending_adoption == Some(PendingAdoption::Open(epoch)) {
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met);
                            ready.append(&mut deferred);
                        }
                        if crate::project_analysis::needed(&project) {
                            let snapshot = project.clone();
                            Arc::make_mut(&mut project.pitch).warning =
                                Some("Analyzing song…".into());
                            // Start after Opened is published so the result cannot overtake its project.
                            let _ = events.send(Event::Opened(epoch, project, status, peaks));
                            let _ = jobs.send(jobs::Job::Restart(Some(snapshot), epoch));
                            continue;
                        }
                        let _ = events.send(Event::Opened(epoch, project, status, peaks));
                    }
                    Err(e) => {
                        let error = format!("{e:#}");
                        if pending_adoption == Some(PendingAdoption::Open(epoch)) {
                            reject_deferred_with_error(
                                &mut deferred,
                                retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                                &events,
                                &error,
                                true,
                            );
                        }
                        if e.is::<ProjectLoadRefused>() {
                            if let Some(child)=connection.as_mut() {
                                if let Err(error)=child.unload_project(epoch){retire_failed_connection(&mut connection,&error);}
                            }
                        }else {retire_failed_connection(&mut connection,&e);}
                        if connection.as_ref().is_some_and(Connection::voice_busy) {
                            publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch,error.clone()));
                        }
                        let message = NativeFailure::report(&e);
                        let severity = if opening_audio && confirmed.is_none() {
                            let failure = NativeFailure::from_error(&e);
                            Severity::OpenPlayback {
                                path,
                                kind: failure.and_then(|failure| failure.kind),
                                lane: failure.and_then(|failure| failure.lane.clone()),
                                technical: NativeFailure::open_technical(failure),
                            }
                        } else {
                            Severity::Fatal
                        };
                        let _ = events.send(Event::Error(epoch, message, severity));
                    }
                }
            }
            Ok(Request::ReplaceLanes(epoch, serial, candidate, additions, intent)) => {
                if latest.load(Ordering::Acquire) != epoch
                    || intent.load(Ordering::Acquire) != serial
                {
                    let _ = events.send(Event::LanesReplaced(
                        epoch,
                        serial,
                        Err("Track edit superseded".into()),
                    ));
                    continue;
                }
                let refused_analysis = connection
                    .as_ref()
                    .filter(|c| c.epoch == epoch && c.project_dir.as_ref() == Some(&candidate.dir))
                    .and_then(|c| {
                        accepted_analysis_snapshot(&candidate, &c.loaded_lanes, &c.loaded_stamps)
                    });
                let Some(child) = connection
                    .as_ref()
                    .filter(|c| c.epoch == epoch && c.project_dir.as_ref() == Some(&candidate.dir))
                else {
                    let _ = events.send(Event::LanesReplaced(
                        epoch,
                        serial,
                        Err("Native project is unavailable".into()),
                    ));
                    continue;
                };
                if active_training.is_some() {
                    let _ = events.send(Event::LanesReplaced(
                        epoch,
                        serial,
                        Err("Stop training before editing tracks".into()),
                    ));
                    continue;
                }
                let live_met = pending_lane_met.take().filter(|(e, s, ..)| {
                    *e == epoch && pending_adoption == Some(PendingAdoption::Lanes(*e, *s))
                });
                if pending_adoption != Some(PendingAdoption::Lanes(epoch, serial)) {
                    reject_deferred(
                        &mut deferred,
                        retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                        &events,
                    );
                }
                pending_adoption = Some(PendingAdoption::Lanes(epoch, serial));
                pending_lane_met = live_met.map(|(_, _, met, beat)| (epoch, serial, met, beat));
                let _ = jobs.send(jobs::Job::Lanes(jobs::Lanes {
                    epoch,
                    serial,
                    candidate,
                    additions,
                    intent,
                    previous: child.loaded_lanes.clone(),
                    stamps: child.loaded_stamps.clone(),
                    refused: refused_analysis,
                }));
            }
            Ok(Request::AdoptLanes(prepared)) => {
                let jobs::Lanes {
                    epoch,
                    serial,
                    mut candidate,
                    intent,
                    previous,
                    stamps,
                    refused: refused_analysis,
                    ..
                } = prepared;
                if !adopt_current(epoch, Some((serial, &intent)), &latest, &alive) {
                    if pending_adoption == Some(PendingAdoption::Lanes(epoch, serial)) {
                        reject_deferred(
                            &mut deferred,
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                            &events,
                        );
                    }
                    continue;
                }
                let Some(child) = connection
                    .as_ref()
                    .filter(|c| c.epoch == epoch && c.project_dir.as_ref() == Some(&candidate.dir))
                else {
                    if pending_adoption == Some(PendingAdoption::Lanes(epoch, serial)) {
                        reject_deferred(
                            &mut deferred,
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                            &events,
                        );
                    }
                    continue;
                };
                if active_training.is_some()
                    || child.loaded_lanes != previous
                    || child.loaded_stamps != stamps
                {
                    let _ = events.send(Event::LanesReplaced(
                        epoch,
                        serial,
                        Err("Track edit superseded".into()),
                    ));
                    if pending_adoption == Some(PendingAdoption::Lanes(epoch, serial)) {
                        reject_deferred_with_error(
                            &mut deferred,
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                            &events,
                            "Track edit superseded",
                            true,
                        );
                    }
                    continue;
                }
                if let Some((_, _, met, beat)) = pending_lane_met
                    .as_ref()
                    .filter(|(e, s, ..)| (*e, *s) == (epoch, serial))
                {
                    candidate.metronome = met.clone();
                    candidate.beat = beat.clone();
                }
                let child = connection.as_mut().unwrap();
                let was_empty = child.loaded_lanes.is_empty();
                let result =
                    child
                        .replace_lanes(&candidate)
                        .and_then(|(status, peaks, vocal_duration)| {
                            let configured =
                                configure_fresh_graph(was_empty, &candidate, |commands| {
                                    child.metronome(commands)
                                })?;
                            let status = if let Some(mut configured) = configured {
                                configured.waveform_sources = status.waveform_sources;
                                configured
                            } else { status };
                            Ok((status, peaks, vocal_duration))
                        });
                let adopted = result.is_ok();
                let adoption_error = result.as_ref().err().map(|failure| match failure {
                    LaneReplaceFailure::Refused(error)
                    | LaneReplaceFailure::Disconnected(error)
                    | LaneReplaceFailure::Committed(error) => error.clone(),
                });
                match result {
                    Ok((status, peaks, vocal_duration)) => {
                        candidate.tempo = status.rate;
                        candidate.transpose = status.transpose;
                        candidate.vocal_duration = if candidate.empty_tracks {
                            None
                        } else {
                            vocal_duration.or(candidate.vocal_duration)
                        };
                        let child = connection.as_mut().unwrap();
                        child.loaded_lanes = candidate.lane_specs.clone();
                        child.loaded_stamps = candidate.lane_stamps.clone();
                        Arc::make_mut(&mut candidate.pitch)
                            .bind_duration_for_lane(status.duration, candidate.vocal_duration);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some((epoch, status.clone()));
                        let snapshot =
                            crate::project_analysis::needed(&candidate).then(|| candidate.clone());
                        let _ = events.send(Event::LanesReplaced(
                            epoch,
                            serial,
                            Ok((candidate, status, peaks)),
                        ));
                        let _ = jobs.send(jobs::Job::Restart(snapshot, epoch));
                    }
                    Err(LaneReplaceFailure::Refused(error)) => {
                        let _ = events.send(Event::LanesReplaced(epoch, serial, Err(error)));
                        let _ = jobs.send(jobs::Job::Restart(refused_analysis, epoch));
                    }
                    Err(LaneReplaceFailure::Disconnected(error)) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::LanesTransportFailed(epoch, serial, error));
                    }
                    Err(LaneReplaceFailure::Committed(error)) => {
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        publish_connection_failure(&mut connection,&events,Event::LanesCommittedFailed(epoch, serial, candidate, error));
                    }
                }
                if pending_adoption == Some(PendingAdoption::Lanes(epoch, serial)) {
                    if adopted {
                        retire_adoption(&mut pending_adoption, &mut pending_lane_met);
                        ready.append(&mut deferred);
                    } else {
                        reject_deferred_with_error(
                            &mut deferred,
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                            &events,
                            adoption_error.as_deref().unwrap(),
                            true,
                        );
                    }
                }
            }
            Ok(Request::ImportLibrary(epoch, input)) => {
                if !adopt_current(epoch, None, &latest, &alive) {
                    let _ = copy_handoff.compare_exchange(
                        epoch,
                        0,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    );
                    continue;
                }
                if input.mode == crate::project_import::Mode::Copy {
                    if let Some(child) = &mut connection {
                        child.epoch = epoch;
                    }
                } else if let Some(child)=connection.as_mut() {
                    if let Err(error)=child.unload_project(epoch){retire_failed_project_connection(&mut connection,&error,epoch,&events);}
                }
                let _ =
                    copy_handoff.compare_exchange(epoch, 0, Ordering::AcqRel, Ordering::Acquire);
                *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                let _ = jobs.send(jobs::Job::Import(epoch, input, _provider_work.take()));
            }
            Ok(Request::ImportCompleted(epoch, mut outcome, copying, _pending)) => {
                if !adopt_current(epoch, None, &latest, &alive) {
                    continue;
                }
                let status = if copying {
                    connection.as_mut().filter(|c|c.epoch==epoch).and_then(|child|match child.command("status"){Ok(status)=>Some(status),Err(error)=>{if outcome.warning.is_none(){outcome.warning=Some(format!("Could not refresh playback after adding the project: {error:#}"));}None}})
                } else {
                    None
                };
                let _ = events.send(Event::ImportedLibrary(epoch, outcome, status));
            }
            Ok(Request::Rename(epoch, dir, expected, name, voice_owner)) => {
                if !adopt_current(epoch, None, &latest, &alive) {
                    continue;
                }
                if let Some(child)=connection.as_mut(){if let Err(error)=child.unload_project(epoch){retire_failed_project_connection(&mut connection,&error,epoch,&events);}}
                *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                let _ = jobs.send(jobs::Job::Rename(
                    epoch,
                    dir,
                    expected,
                    name,
                    voice_owner,
                    _provider_work.take(),
                ));
            }
            Ok(Request::Delete(serial, epoch, was_loaded, target, armed)) => {
                while armed.load(Ordering::Acquire) == 0 && alive.load(Ordering::Acquire) {
                    thread::yield_now();
                }
                let result = (|| -> Result<()> {
                    anyhow::ensure!(
                        alive.load(Ordering::Acquire) && armed.load(Ordering::Acquire) == 1,
                        "Project deletion was not accepted"
                    );
                    if was_loaded {
                        anyhow::ensure!(
                            latest.load(Ordering::Acquire) == epoch,
                            "Project changed before deletion could start"
                        );
                        active_training = None;
                        if let Some(child)=connection.as_mut(){if let Err(error)=child.unload_project(epoch){retire_failed_project_connection(&mut connection,&error,epoch,&events);}}
                        copy_handoff.store(0, Ordering::Release);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                    } else {
                        anyhow::ensure!(
                            !connection
                                .as_ref()
                                .is_some_and(|c| c.project_dir.as_ref() == Some(&target.dir)),
                            "Project became active before deletion; reopen its confirmation"
                        );
                    }
                    Ok(())
                })();
                if let Err(error) = result {
                    let _ = events.send(Event::Deleted(
                        serial,
                        epoch,
                        was_loaded,
                        Err(format!("{error:#}")),
                    ));
                    continue;
                }
                let _ = jobs.send(jobs::Job::Delete(
                    serial,
                    epoch,
                    was_loaded,
                    target,
                    _provider_work.take(),
                ));
            }
            Ok(Request::Provider(serial, revision, epoch, renderer, provider)) => {
                if connection.as_ref().is_some_and(Connection::voice_busy) {
                    provider_state.snapshot.revision+=1;
                    let mut refused=provider_state.snapshot.clone();refused.request=serial;
                    refused.can_change=false;refused.error=provider_control::require_voice_idle(true).err().map(|e|e.to_string());
                    let _=events.send(Event::Provider(refused));continue;
                }
                // Keep admission reserved across the complete jobs round trip;
                // new owners must never see a new provider with the old UID.
                if provider_inflight || provider_state.reserved.load(Ordering::Acquire) {
                    let mut refused = provider_state.snapshot.clone();
                    provider_state.snapshot.revision += 1;
                    refused.revision = provider_state.snapshot.revision;
                    refused.request = serial;
                    refused.error =
                        Some("Audio provider eligibility changed; refresh Settings".into());
                    let _ = events.send(Event::Provider(refused));
                    continue;
                }
                // Provider factories are process-fixed. Reap an idle helper
                // only for an explicitly admitted provider-change request.
                if idle_helper && revision==provider_state.snapshot.revision && epoch==latest.load(Ordering::Acquire) {
                    if let Ok(Some(child))=take_connection(&mut connection,ConnectionEnd::ProviderChange){child.retire();}
                }
                let state = provider_state.clone();
                {
                    let _gate = provider_state
                        .gate
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    provider_state.reserved.store(true, Ordering::Release);
                }
                provider_inflight = true;
                let _ = jobs.send(jobs::Job::ChooseProvider(
                    serial,
                    revision,
                    epoch,
                    renderer,
                    provider,
                    state,
                    connection.is_some(),
                    active_training.is_some(),
                ));
            }
            Ok(Request::ProviderChosen(state, uid, quarantined)) => {
                if state.snapshot.selected != provider_state.snapshot.selected {
                    output_uid = uid;
                }
                let revision = provider_state
                    .snapshot
                    .revision
                    .max(state.snapshot.revision);
                provider_state = state;
                provider_state.snapshot.revision = revision;
                provider_state
                    .reserved
                    .store(quarantined, Ordering::Release);
                provider_inflight = false;
                provider_state.publish(
                    &events,
                    latest.load(Ordering::Acquire),
                    connection.is_some(),
                    active_training.is_some(),
                    training_intent.load(Ordering::Acquire),
                    false,
                );
                if provider_state.snapshot.revision == revision {
                    provider_state.snapshot.revision += 1;
                    let _ = events.send(Event::Provider(provider_state.snapshot.clone()));
                }
            }
            Ok(Request::Output(uid)) => {
                let epoch = connection.as_ref().map_or(0, |c| c.epoch);
                let result = (|| -> Result<Option<Status>> {
                    anyhow::ensure!(
                        uid.len() <= 2000 && !uid.contains('\0'),
                        "Invalid output device"
                    );
                    if let Some(child) = connection
                        .as_mut()
                        .filter(|c| c.epoch == latest.load(Ordering::Acquire))
                    {
                        let routed = child.output_route(&uid);
                        let status = match routed {
                            Ok(status) => status,
                            Err(OutputRouteFailure::Refused { detail, retained_device }) => {
                                bail!("{}", output_switch_failure(detail, retained_device));
                            }
                            Err(OutputRouteFailure::Disconnected(error)) => {
                                discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                                *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                publish_connection_failure(&mut connection,&events,Event::TransportFailed(epoch, error.clone()));
                                bail!("{error}");
                            }
                        };
                        anyhow::ensure!(
                            uid.is_empty() || status.output_uid == uid,
                            "Native output differs from the selected device"
                        );
                        Ok(Some(status))
                    } else {
                        let _ = jobs.send(jobs::Job::OutputProbe(uid.clone()));
                        return Ok(None);
                    }
                })();
                match result {
                    Ok(status) => {
                        if let Some(status) = status {
                            output_uid = uid.clone();
                            let _ = jobs.send(jobs::Job::PersistOutput(epoch, uid, Some(status)));
                        }
                    }
                    Err(error) => {
                        let _ = events.send(Event::OutputChanged(
                            epoch,
                            output_uid.clone(),
                            None,
                            Some(format!("{error:#}")),
                        ));
                    }
                }
            }
            Ok(Request::OutputProbed(uid, result)) => {
                if connection.is_some() {
                    let _ = events.send(Event::OutputChanged(
                        0,
                        output_uid.clone(),
                        None,
                        Some("Playback project changed during monitoring handoff".into()),
                    ));
                    continue;
                }
                match result {
                    Ok(()) => {
                        output_uid = uid.clone();
                        let _ = jobs.send(jobs::Job::PersistOutput(0, uid, None));
                    }
                    Err(error) => {
                        let _ = events.send(Event::OutputChanged(
                            0,
                            output_uid.clone(),
                            None,
                            Some(error),
                        ));
                    }
                }
            }
            Ok(Request::AdoptRecovery(
                epoch,
                serial,
                request,
                uid,
                pending,
                prepared,
                manifest,
            )) => {
                if !adopt_current(epoch, None, &latest, &alive) {
                    continue;
                }
                if !prepared
                    && !(!request.replace && connection.as_ref().is_some_and(|c| c.epoch == epoch))
                {
                    let _ = jobs.send(jobs::Job::PrepareRecovery(
                        epoch, serial, request, uid, pending,
                    ));
                    continue;
                }
                let _pending = pending;
                recovery_inflight = Some((epoch, serial));
                let result = (|| -> Result<(RecoveredAudio, Option<Connection>)> {
                    anyhow::ensure!(
                        alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
                        "Output recovery superseded"
                    );
                    anyhow::ensure!(
                        uid.len() <= 2000 && !uid.contains('\0'),
                        "Invalid output device"
                    );
                    let (status, media, prepared_child) = if !request.replace
                        && connection.as_ref().is_some_and(|c| c.epoch == epoch)
                    {
                        let routed = connection.as_mut().unwrap().output_route(&uid);
                        let status = match routed {
                            Ok(status) => status,
                            Err(OutputRouteFailure::Refused { detail, retained_device }) => {
                                bail!("{}", output_switch_failure(detail, retained_device));
                            }
                            Err(OutputRouteFailure::Disconnected(error)) => {
                                discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                                *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                                bail!("{error}");
                            }
                        };
                        anyhow::ensure!(uid.is_empty() || status.output_uid == uid,
                            "Native output differs from the selected device");
                        (status, None, None)
                    } else {
                        let rebind = connection.as_ref().is_some_and(|child|
                            child.load_id == epoch && child.project_dir.as_ref().is_some_and(|dir| dir != &request.project.dir));
                        let reason = if rebind { ConnectionEnd::PublicationRebind } else { ConnectionEnd::RecoveryTransfer };
                        let mut existing=take_connection(&mut connection,reason)?;
                        let restore_saved_output=request.restore_saved_output && existing.is_none();
                        if existing.is_none() && voice_session.has_buffers() {
                            let (mut child, _) = Connection::open(
                                None, StartupEpoch::Project(epoch), latest.clone(), alive.clone(), copy_handoff.clone(), &uid,
                                crate::audio_devices::Provider::from_code(provider_selected.load(Ordering::Acquire)),
                                provider_retired.clone(), None,
                            )?;
                            voice_session.restore_buffers(&mut child, &events)?;
                            existing = Some(child);
                        }
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        active_training = None;
                        training_intent.store(0, Ordering::Release);
                        let prepared = recovery::prepare(
                            &request,
                            epoch,
                            latest.clone(),
                            alive.clone(),
                            copy_handoff.clone(),
                            &uid,
                            crate::audio_devices::Provider::from_code(
                                provider_selected.load(Ordering::Acquire),
                            ),
                            provider_retired.clone(),
                            manifest,
                            &mut existing,
                            restore_saved_output,
                        );
                        if let Err(error) = &prepared && rebind {
                            connection = existing.take();
                            retire_failed_connection(&mut connection, error);
                        }
                        let (status, media) = prepared?;
                        (status, Some(media), existing)
                    };
                    anyhow::ensure!(
                        alive.load(Ordering::Acquire) && latest.load(Ordering::Acquire) == epoch,
                        "Output recovery superseded"
                    );
                    let preference_error = None;
                    Ok((
                        RecoveredAudio {
                            status,
                            preference_error,
                            media,
                        },
                        prepared_child,
                    ))
                })()
                .map_err(|e| NativeFailure::report(&e));
                if result.is_err()
                    && connection.is_none()
                    && epoch == latest.load(Ordering::Acquire)
                {
                    publish_connection_failure(&mut connection,&events,Event::TransportFailed(
                        epoch,
                        "Native output is unavailable".into(),
                    ));
                }
                match result {
                    Ok((recovered, prepared_child)) => {
                        if let Some(child) = prepared_child {
                            pending_recovery = Some((epoch, serial, child, _pending));
                            reject_deferred(
                                &mut deferred,
                                retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                                &events,
                            );
                            pending_adoption = Some(PendingAdoption::Recovery(epoch, serial));
                            let _ = jobs.send(jobs::Job::VerifyRecovery(
                                epoch,
                                serial,
                                request.project,
                                uid.clone(),
                                recovered,
                            ));
                        } else {
                            output_uid = uid.clone();
                            recovery_inflight = None;
                            let _ = jobs.send(jobs::Job::PersistRecovery(
                                epoch,
                                serial,
                                output_uid.clone(),
                                recovered,
                            ));
                        }
                    }
                    Err(error) => {
                        let _ = events.send(Event::OutputRecovered(
                            epoch,
                            serial,
                            output_uid.clone(),
                            Err(error),
                        ));
                    }
                }
            }
            Ok(Request::RecoveryVerified(epoch, serial, uid, result)) => {
                if !adopt_current(epoch, None, &latest, &alive)
                    || recovery_inflight != Some((epoch, serial))
                {
                    continue;
                }
                recovery_inflight = None;
                match result {
                    Ok(recovered) => {
                        let Some((owned_epoch, owned_serial, child, _pending)) =
                            pending_recovery.take()
                        else {
                            continue;
                        };
                        if (owned_epoch, owned_serial) != (epoch, serial) {
                            continue;
                        }
                        let expected_lane_ids: Vec<String> = child.loaded_lanes.iter().map(|lane| lane.id.clone()).collect();
                        if !lane_ids_match(&expected_lane_ids, &recovered.status.lane_ids) {
                            child.retire();
                            if pending_adoption == Some(PendingAdoption::Recovery(epoch, serial)) {
                                reject_deferred(
                                    &mut deferred,
                                    retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                                    &events,
                                );
                            }
                            discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                            *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                            let error = format!("Recovered playback lane IDs differed from the loaded project (expected {}, received {})", expected_lane_ids.len(), recovered.status.lane_ids.len());
                            let _ = events.send(Event::OutputRecovered(epoch, serial, uid, Err(error)));
                            continue;
                        }
                        if connection.as_ref().is_some_and(Connection::voice_busy) {
                            child.retire();
                            let _=events.send(Event::OutputRecovered(epoch,serial,uid,Err(provider_control::VoiceActive.to_string())));
                            continue;
                        }
                        connection = Some(child);
                        output_uid = uid.clone();
                        if pending_adoption == Some(PendingAdoption::Recovery(epoch, serial)) {
                            retire_adoption(&mut pending_adoption, &mut pending_lane_met);
                            ready.append(&mut deferred);
                        }
                        let _ =
                            jobs.send(jobs::Job::PersistRecovery(epoch, serial, uid, recovered));
                    }
                    Err(error) => {
                        pending_recovery.take();
                        if pending_adoption == Some(PendingAdoption::Recovery(epoch, serial)) {
                            reject_deferred(
                                &mut deferred,
                                retire_adoption(&mut pending_adoption, &mut pending_lane_met),
                                &events,
                            );
                        }
                        discard_connection(&mut connection,ConnectionEnd::CommandFailure);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        let _ = events.send(Event::OutputRecovered(epoch, serial, uid, Err(error)));
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Ok(_) => unreachable!("jobs request sent to transport actor"),
        }
        if !alive.load(Ordering::Acquire) {
            break;
        }
        if poll.elapsed() >= status_period {
            poll = Instant::now();
            if let Some(child) = connection
                .as_mut()
                .filter(|c| c.epoch == latest.load(Ordering::Acquire))
            {
                let epoch = child.epoch;
                let reconcile = !output_uid.is_empty()
                    && child.project_dir.is_some()
                    && !child.voice_recording()
                    && child.ownership["outputFallback"].is_boolean()
                    && route_poll.elapsed() >= Duration::from_secs(2);
                let status = if reconcile {
                    route_poll = Instant::now();
                    match child.classified_command("route-reconcile") {
                        CommandOutcome::Applied(_) | CommandOutcome::Refused { .. } => child.command("status"),
                        CommandOutcome::Fault(error) => Err(error),
                    }
                } else {
                    child.command("status")
                };
                match status {
                    Ok(s) => {
                        child.starvation.observe(&s, &child.ownership, Instant::now());
                        status_period = status_period_for(&s, child.voice.monitor_generation != 0, active_training.is_some());
                        if child.voice_recording() {
                            status_period = STATUS_ACTIVE;
                            if let Err(error) = child.sample_voice() {
                                child.voice_notice(crate::voice::Notice::Failed(error.to_string()));
                            }
                        }
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = Some((epoch, s));
                    }
                    Err(e) => {
                        if !e.is::<ReadCancelled>() {
                            crate::diagnostics::failure("dsp", crate::diagnostics::Level::Warn,
                                &format!("playback stopped · project generation {epoch}"), &e);
                        }
                        let failure=transport_failure_event(epoch,&e,last_native_position(&connection));
                        retire_failed_connection(&mut connection,&e);
                        *telemetry.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        training_intent.store(0, Ordering::Release);
                        active_training = None;
                        // Navigation can cancel an old status read while the
                        // next Open is preparing. That is retirement, not a
                        // transport failure for either adopted epoch.
                        if alive.load(Ordering::Acquire) && epoch == latest.load(Ordering::Acquire)
                        {
                            publish_connection_failure(&mut connection,&events,failure);
                        }
                    }
                }
            }
        }
    }
    retire_connection(&mut connection);
    if let Some((_,_,child,_))=pending_recovery.take() {child.retire();}
    // Preserve all admitted visible preferences when Drop races recv_timeout.
    for request in requests.try_iter() {
        let request = match request {
            Request::Admitted(request, _) => *request,
            request => request,
        };
        if request.is_preference() {
            let _ = jobs.send(jobs::Job::Forward(request, None));
        }
    }
}

// The host already consumes these operation-specific failure events. Control
// has no separate receipt: pending mix edits belong to the lane transaction's
// (epoch, serial), while a new-song Control belongs to that Open's epoch.
fn reject_deferred(
    deferred: &mut std::collections::VecDeque<Request>,
    pending: Option<PendingAdoption>,
    events: &mpsc::Sender<Event>,
) {
    let message = match pending {
        Some(PendingAdoption::Open(_)) => "Project load superseded",
        Some(PendingAdoption::Lanes(..)) => "Track edit superseded",
        _ => "Output recovery superseded",
    };
    reject_deferred_with_error(deferred, pending, events, message, false);
}
fn reject_deferred_with_error(
    deferred: &mut std::collections::VecDeque<Request>,
    pending: Option<PendingAdoption>,
    events: &mpsc::Sender<Event>,
    message: &str,
    mut transaction_reported: bool,
) {
    while let Some(request) = deferred.pop_front() {
        let (request, _permit) = match request {
            Request::Admitted(request, permit) => (*request, Some(permit)),
            request => (request, None),
        };
        let error = message.to_owned();
        let event = match request {
            Request::Rate(e, s, ..) => Event::Rate(e, s, Err(error)),
            Request::Metronome(e, s, met, beat) => Event::Metronome(e, s, met, beat, Err(error)),
            Request::Carry(e, s, _, _) => Event::Carry(e, s, Err(error)),
            Request::Region(e, s, ..) => Event::Region(e, s, Err(error)),
            Request::Training(e, phrase) => Event::Training(e, phrase.generation, Err(error)),
            Request::Voice(_, _, reply, _lease) => {
                let _ = reply.send(Err(error));
                continue;
            }
            Request::Output(uid) => Event::OutputChanged(
                pending.map_or(0, PendingAdoption::epoch),
                uid,
                None,
                Some(error),
            ),
            Request::Control(e, _) | Request::RestoreSeek(e, _) | Request::Playback(e, ..) => {
                // These operations have no independent host error handler.
                // Their transaction owns one notice, including supersession.
                if transaction_reported {
                    continue;
                }
                transaction_reported = true;
                match pending {
                    Some(PendingAdoption::Lanes(_, serial)) => {
                        Event::LanesReplaced(e, serial, Err(error))
                    }
                    _ => Event::Error(e, error, Severity::Fatal),
                }
            }
            _ => unreachable!("only helper-affecting requests are held for adoption"),
        };
        let _ = events.send(event);
    }
}

type PendingLaneMet = (u64, u64, crate::beat::Metronome, Option<crate::beat::Beats>);

// All completion and rejection paths retire the transaction and its overlay
// together. A later edit must never inherit intent from an already failed edit.
fn retire_adoption(
    pending: &mut Option<PendingAdoption>,
    met: &mut Option<PendingLaneMet>,
) -> Option<PendingAdoption> {
    *met = None;
    pending.take()
}
