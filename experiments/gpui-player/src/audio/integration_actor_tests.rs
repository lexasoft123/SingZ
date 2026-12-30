//! Exercise the real facade, actor, Connection reader and typed receipts. The
//! fixture replaces only the external audio endpoint, not queueing or delivery.
use super::*;

fn fixture_connection(backend: &Backend, log: Option<&Path>) -> Connection {
    fixture_connection_mode(backend, log, "")
}
fn fixture_connection_mode(backend: &Backend, log: Option<&Path>, mode: &str) -> Connection {
    #[cfg(feature = "ui-tests")]
    if std::env::var_os("SINGZ_C17_NATIVE_LATENCY").is_some() && log.is_none() {
        let root = crate::audio_devices::directory().join("native-latency");
        fs::create_dir_all(root.join("stems")).unwrap();
        // A 120-second deterministic tone; all native output remains muted by
        // SINGZ_MUTE. This run measures receipts, not audible qualification.
        let rate = 16000u32;
        let frames = rate * 120;
        let bytes = frames * 2;
        let mut wave = Vec::with_capacity(bytes as usize + 44);
        wave.extend_from_slice(b"RIFF");
        wave.extend_from_slice(&(bytes + 36).to_le_bytes());
        wave.extend_from_slice(b"WAVEfmt ");
        wave.extend_from_slice(&16u32.to_le_bytes());
        wave.extend_from_slice(&1u16.to_le_bytes());
        wave.extend_from_slice(&1u16.to_le_bytes());
        wave.extend_from_slice(&rate.to_le_bytes());
        wave.extend_from_slice(&(rate * 2).to_le_bytes());
        wave.extend_from_slice(&2u16.to_le_bytes());
        wave.extend_from_slice(&16u16.to_le_bytes());
        wave.extend_from_slice(b"data");
        wave.extend_from_slice(&bytes.to_le_bytes());
        for frame in 0..frames {
            let sample = ((frame as f64 * 220. * std::f64::consts::TAU / rate as f64).sin() * 1000.)
                .round() as i16;
            wave.extend_from_slice(&sample.to_le_bytes());
        }
        fs::write(root.join("stems/vocals.wav"), wave).unwrap();
        fs::write(
            root.join("project.json"),
            br#"{"version":2,"name":"Native latency","settings":{}}"#,
        )
        .unwrap();
        let project = read_project(&root).unwrap();
        return Connection::open(
            Some(&project),
            StartupEpoch::Project(1),
            backend.epoch.clone(),
            backend.alive.clone(),
            backend.copy_handoff.clone(),
            "",
            crate::audio_devices::Provider::platform_default(),
            backend.provider_retired.clone(),
            None,
        )
        .unwrap()
        .0;
    }
    let script = r#"import sys,json,time,os,struct
v={"loadId":1,"protocol":1,"provider":"coreaudio","backendProvider":"fake","fixture":True,"ok":True,"state":3,"duration":600,"position":2,"playing":False,"graphGeneration":1,"laneSetRevision":1,"carryRevision":1,"transportGeneration":1,"transportCommandsQueued":0,"transportCommandsApplied":0,"cueGeneration":0,"cueStartHostNs":"0","cueEndHostNs":"0","cueNowHostNs":"0","cueActive":False,"cueOutputLatencyMs":0,"cueNotes":[]}
v['provider']=sys.argv[1]
mode=sys.argv[3] if len(sys.argv)>3 else ''
if mode=='retained-training':v.update(state=0,duration=0,position=0,trainingOnly=True,cueGeneration=1)
if mode=='unload-revisions':v.update(graphGeneration=4,laneSetRevision=2,carryRevision=2,laneIds=['vocals'],playing=True)
if mode.startswith('voice'):
 v.update(voice=1,voiceActive=True,captureArmed=True,monitorActive=True,takeActive=mode in ('voice-take','voice-timeout-take'),captureGeneration=17,monitorGeneration=29,takeId='old-song',takeDirectory='/old-song')
if mode.startswith('poll-'):
 v.update(playing=True,laneIds=['vocals'])
 polls=0
 poll_node=dict(id='1', label='Current output',role='output',kind='physical-output',
                typeHigh='0',typeLow='0',schemaVersion=1,flags=0,inputBusCount=0,
                outputBusCount=0,inputBusChannels=[],outputBusChannels=[],
                intrinsicLatencyFrames=0,arrivalLatencyFrames=0,outputLatencyFrames=0)
 def full_poll(generation):
  graph=dict(generation=str(generation),formatVersion=1,sampleRate=48000,maximumFrames=512,
             outputLatencyFrames=0,latencyCompensatedConnectionCount=0,nodes=[poll_node],connections=[])
  return dict(v,graphGeneration=generation,graphNodeCount=1,graphConnectionCount=0,
              graphLatencyFrames=0,latencyCompensatedEdgeCount=0,graphSnapshot=graph,
              position=2 if generation==1 else 42,peaks=[[.25 if generation==1 else .75]],
              peaksValid=[True],waveformSources=['fixture'])
short_take=mode.startswith('voice-short-')
if short_take:
 v.update(captureArmed=False,monitorActive=False,captureGeneration=0,monitorGeneration=0,
          playing=True,transportState=2,transportTelemetryQuality=2,seekCount=4,loopCount=2,
          playbackRate=1,transpose=0,laneIds=[])
 short_finished=False
 short_presentations=0
 short_final_status=False
unloads=0
no_song=dict(state=0,duration=0,position=0,playing=False,trainingOnly=True,graphGeneration=0,laneIds=[],cueGeneration=1)
for line in sys.stdin:
 c=line.strip()
 unload=c.startswith('project-unload ');unloads+=unload
 if len(sys.argv)>2 and sys.argv[2]!='-':
  with open(sys.argv[2],"a") as log:print(c,file=log,flush=True)
 if c=='quit':sys.exit(0)
 if mode.startswith('poll-') and c.startswith('status-poll '):
  polls+=1
  if polls==2:
   print(json.dumps(dict(v,graphGeneration=2,pollCache=[19,2,2],
                        laneSetRevision=0 if mode=='poll-backwards' else 1)),flush=True)
  else:
   generation=1 if polls==1 else 2
   print(json.dumps(dict(full_poll(generation),pollCache=[19,generation,generation])),flush=True)
  continue
 if mode.startswith('poll-') and c=='status':
  print(json.dumps(full_poll(2)),flush=True);continue
 if short_take:
  import pathlib,shlex
  action=c.split()[0]
  reply=v.copy()
  if action=='capture-begin':
   generation=int(c.split()[1])
   v.update(captureArmed=True,captureGeneration=generation)
   reply=dict(v,voiceCommand=action,generation=generation,sampleRate=48000,bufferFrames=240)
  elif action=='capture-stats':
   host=2007812500 if short_finished else 2000000000
   reply.update(voiceCommand=action,ownershipGeneration=generation,sampleRate=48000,
                lastSampleHostNs=str(host),takeFrameHostNs=str(host),takeFrame=375 if short_finished else 0,
                firstSampleCaptured=v['takeActive'],firstSampleHostNs='2000000000',firstSampleQuality='hardware',
                inputLatencyFrames=0,inputLatencySource='reported')
  elif action=='presentation':
   short_presentations+=1
   reply.update(voiceCommand=action,found=short_presentations!=3,generation=1,latestGeneration=1,
                songSeconds=2.0078125,sampleRate=48000,rate=1,outputLatencyFrames=480,
                mappingStartHostNs='1900000000',faultSerial=0,discontinuitySerial=0)
   if not short_finished and short_presentations==4:
    if mode=='voice-short-history-pause':reply['paused']=True
    if mode=='voice-short-history-seek':reply['nonAffine']=True
   if short_finished and mode=='voice-short-discontinuity':reply['faultSerial']=1
   if short_finished and mode=='voice-short-late-edge':reply['mappingStartHostNs']='1991000000'
  elif action=='take-start':
   _,_,take,folder=shlex.split(c)
   wav=pathlib.Path(folder)/(take+'.wav')
   v.update(takeActive=True,takeId=take)
   reply=dict(v,voiceCommand=action,generation=generation)
  elif action=='take-finish':
   frames=375
   wav.write_bytes(struct.pack('<4sI4s4sIHHIIHH4sI',b'RIFF',36+frames*2,b'WAVE',b'fmt ',16,
                               1,1,48000,96000,2,16,b'data',frames*2)+bytes(frames*2))
   short_finished=True
   v.update(takeActive=False)
   reply=dict(v,voiceCommand=action,generation=generation,frames=frames,sampleRate=48000)
  elif action=='status' and short_finished and not short_final_status:
   short_final_status=True
   if mode=='voice-short-timeout':time.sleep(.15)
   if mode in ('voice-short-delayed', 'voice-short-delayed-exit'):
    # Release the late reply only after publication and a further delay.
    # This proves that publication does not wait on the pipe.
    deadline=time.monotonic()+2
    while time.monotonic()<deadline:
     # Windows can refuse a read while the app replaces the file.
     try:published=json.loads(wav.with_suffix('.json').read_text())['status']=='partial-error'
     except PermissionError:published=False
     if published:
      pathlib.Path(sys.argv[2]).with_suffix('.published').touch()
      break
     time.sleep(.005)
    time.sleep(.15)
    if mode=='voice-short-delayed-exit':sys.exit(0)
   if mode=='voice-short-missing-status':continue
   if mode=='voice-short-exit':sys.exit(0)
   if mode=='voice-short-stale-load':reply['loadId']+=1
   if mode=='voice-short-stale-generation':reply['transportGeneration']+=1
   if mode=='voice-short-stale-telemetry':reply['transportTelemetryQuality']=1
   if mode=='voice-short-seek':reply['seekCount']+=1
   if mode=='voice-short-loop':reply['loopCount']+=1
   if mode=='voice-short-paused':reply['transportState']=3
   if mode in ('voice-short-cancelled','voice-short-newer-epoch'):
    gate=pathlib.Path(sys.argv[2])
    gate.with_suffix('.waiting').touch()
    deadline=time.monotonic()+2
    while not gate.with_suffix('.release').exists() and time.monotonic()<deadline:time.sleep(.001)
  elif action=='project-begin':
   v.update(loadId=int(c.split()[1]),graphGeneration=0,playing=False,state=0,duration=0,position=0,
            emptyProject=True,trainingOnly=False,lanes=[],laneDurations=[],peaks=[],physicalOutputReleased=True,
            cleanupProof=dict(neverClaimed=True,generation=0,physicalOwnershipRetained=False,retainedBytes=0,
                              parkedLaneBytes=0,quarantineBytes=0,quarantinePoisoned=False))
   reply=v.copy()
  elif action=='project-unload':
   reply.update(no_song,unloadAnswer=unloads)
  elif action=='next-status':
   reply.update(position=42)
  print(json.dumps(reply),flush=True);continue
 if mode.startswith('held-carry-') and c == mode.removeprefix('held-'):
  import pathlib,socket
  port=int((pathlib.Path(sys.argv[2]).parent/'actor-port').read_text())
  with socket.create_connection(('127.0.0.1',port),timeout=5) as gate:gate.recv(1)
 if mode.startswith('unload-') and unload:
  # Unread answers to an older status, project-cancel and refused command.
  if mode!='unload-disconnect':
   for old in (v,dict(v,**no_song),dict(v,ok=False,error='An older refusal')):print(json.dumps(old),flush=True)
  if mode=='unload-revisions':
   print(json.dumps(dict(v,**no_song,loadId=0,unloadAnswer=unloads)),flush=True)
   v.update(no_song,laneSetRevision=1,carryRevision=1)
  elif mode!='unload-stale':sys.exit(0)
 if mode.startswith('voice-eof-'):
  trigger={'rate':'rate ','region':'region ','lanes':'lanes-begin ','output':'output ','restore':'seek ','recovery':'output '}[mode.removeprefix('voice-eof-')]
  if c.startswith(trigger):sys.exit(0)
 if mode=='voice-broken-pipe' and c=='test-close-input':
  os.close(0);print(json.dumps(v),flush=True)
  while True:time.sleep(.01)
 if mode.startswith('voice-timeout') and c.startswith('region '):
  if mode=='voice-timeout-take':
   with open(sys.argv[2]+'.wav','wb') as f:f.write(struct.pack('<4sI4s4sIHHIIHH4sI',b'RIFF',36,b'WAVE',b'fmt ',16,1,1,48000,96000,2,16,b'data',0)+bytes(2048))
  with open(sys.argv[2]+'.blocked','w') as f:f.write(c)
  while not os.path.exists(sys.argv[2]+'.release'):time.sleep(.002)
  print(json.dumps(dict(v,loadId=0,position=77)),flush=True)
  print(json.dumps(dict(v,position=99)),flush=True);continue
 if mode=='stall-status' and c=='status':time.sleep(.1)
 if not mode or mode in ('stall-status','voice-timeout'):
  if c in ('play','pause'):
   v['playing']=c=='play';v['transportCommandsQueued']+=1;v['transportCommandsApplied']=v['transportCommandsQueued']
  if c.startswith('seek '):v['position']=float(c.split()[1]);v['seekCount']=v.get('seekCount',0)+1
 if mode.startswith('voice') and c.startswith('take-finish '):
  v.update(takeActive=False,lastTake=dict(ok=True,path='/old-song/old-song.wav',frames=1024))
  if mode=='voice-timeout-take':
   with open(sys.argv[2]+'.wav','r+b') as f:
    f.seek(4);f.write(struct.pack('<I',36+2048));f.seek(40);f.write(struct.pack('<I',2048))
 reply=v.copy()
 if mode=='unload-revisions' and c=='status-stale':reply['laneSetRevision']=0
 if mode=='held-carry-cancel' and c.startswith('carry-begin '):
  reply.update(ok=False,error='Injected Carry staging refusal')
 if mode.startswith('voice') and c.startswith('take-finish '):reply.update(voiceCommand='take-finish',generation=int(c.split()[1]))
 if mode.startswith('voice') and c.startswith(('project-begin ','project-unload ','output ')):
  reply.update(ok=False,error='Injected project cleanup or route failure')
  if c.startswith('project-begin '):v['loadId']=int(c.split()[1]);reply['loadId']=v['loadId']
  if mode=='voice-route' and c.startswith('output '):v['graphGeneration']+=1
 if mode not in ('','stall-status','retained-training','voice-timeout') and (c.startswith(('seek ','cue ','cue-timed ')) or c in ('play','met-apply') or (mode=='met-first' and c.startswith('met-begin '))):
  reply['ok']=False;reply['error']='scripted command refusal'
  if c=='met-apply':reply['error']='Metronome count-in exceeds the cue event limit'
  if c.startswith(('cue ','cue-timed ')):reply['error']='Native training cue capacity exceeded'
  if mode=='malformed':print('{',flush=True);continue
  if mode in ('6','7'):reply['state']=int(mode)
  if mode=='ownership':v['graphGeneration']+=1
  if mode=='loop-drift':reply.update(looping=True,loopStart=1,loopEnd=4)
  if mode=='region-drift':v.update(regionEnabled=True,regionStart=1,regionEnd=4)
 if unload:
  reply['unloadAnswer']=unloads
  if not mode.startswith('voice'):reply.update(no_song)
 print(json.dumps(reply),flush=True)
"#;
    let mut command = Command::new("python3");
    command
        .args(["-u", "-c", script])
        .arg(crate::audio_devices::Provider::platform_default().as_str());
    command.arg(log.unwrap_or_else(||Path::new("-"))).arg(mode);
    let child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let (helper, output) = Helper::adopt(child, backend.provider_retired.clone()).unwrap();
    let (tx, replies) = mpsc::channel();
    let pipe_closed=Arc::new(AtomicBool::new(false));
    let reader_closed=pipe_closed.clone();
    let voice_wire=voice_runtime::Wire::new();
    let reader_wire=voice_wire.clone();
    thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let result = line
                .map_err(anyhow::Error::from)
                .and_then(|line| serde_json::from_str(&line).map(|body|reader_wire.received(body)).map_err(Into::into));
            let failed=result.is_err();
            if failed {reader_closed.store(true,Ordering::Release);}
            if tx.send(result).is_err() || failed {
                break;
            }
        }
        reader_closed.store(true,Ordering::Release);
    });
    Connection {
        pipe_closed,
        awaiting_late_reply:None,
        voice: VoiceLeases::default(),
        voice_wire,
        voice_service: None,
        voice_events: None,
        voice_capable: false,
        voice_cleanup: None,
        final_voice_read: None,
        take_lane: None,
        provider: crate::audio_devices::Provider::platform_default(),
        pending_inventory: None,
        carry_revision: 0,
        lane_revision: 0,
        loaded_lanes: vec![],
        loaded_stamps: vec![],
        project_dir: None,
        voice_song_id: None,
        helper,
        ownership: serde_json::json!({"graphGeneration":1,"laneSetRevision":1,"carryRevision":1}),
        status_poll_supported: mode.starts_with("poll-"),
        logged_poll_fallback: false,
        poll_visuals: PollVisuals::default(),
        starvation: StarvationWatch::default(),
        replies,
        epoch: 1,
        load_id:1,
        unloads:0,
        latest: backend.epoch.clone(),
        alive: backend.alive.clone(),
        copy_handoff: backend.copy_handoff.clone(),
    }
}

#[test]
fn held_job_transport_round_trip_bound() {
    measure_transport_load(false);
}
#[test]
fn catalog_load_transport_round_trip_bound() {
    measure_transport_load(true);
}
fn measure_transport_load(catalog: bool) {
    let name = if catalog {
        "catalog_load_transport_round_trip_bound"
    } else {
        "held_job_transport_round_trip_bound"
    };
    let Some(root) = isolated(name) else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(417), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let (ack, ready) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(
            fixture_connection(&backend, None),
            ack,
        ))
        .unwrap();
    ready.recv_timeout(Duration::from_secs(10)).unwrap();
    if catalog {
        let library = library_root();
        for index in 0..512 {
            let dir = library.join(format!("catalog-{index:04}"));
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("project.json"),
                format!(r#"{{"version":2,"name":"Catalog {index}","settings":{{"nativeEmptyTracks":true,"custom":[]}}}}"#),
            )
            .unwrap();
        }
    }
    let mut catalog_receipts = 0;
    let mut metrics = vec![];
    let mut serial = 0;
    // Both phases begin with the same settled endpoint. Native output startup
    // and graph warm-up are helper-side work, outside the C-17 queueing bound.
    for _ in 0..5 {
        for command in ["play", "pause", "seek 17"] {
            serial += 1;
            if command == "seek 17" {
                backend.control(1, command.into()).unwrap();
            } else {
                backend.playback(1, serial, command.into()).unwrap();
            }
            let (tx, rx) = mpsc::sync_channel(1);
            backend
                .requests
                .send(Request::ReceiptFence(1, serial, tx))
                .unwrap();
            rx.recv_timeout(Duration::from_secs(3)).unwrap();
            backend.drain();
        }
    }
    for held in [false, true] {
        let mut samples: [Vec<f64>; 3] = Default::default();
        let mut held_throughout = true;
        // Four batches retain 200 samples per command while keeping every
        // native command inside a live two-second job gate. No timeout grows.
        for _batch in 0..4 {
            let (release, gate) = mpsc::channel();
            if held && !catalog {
                let (entered, ready) = mpsc::sync_channel(1);
                backend
                    .requests
                    .send(Request::HoldJob(entered, gate))
                    .unwrap();
                ready.recv_timeout(Duration::from_secs(5)).unwrap();
            }
            // 200 alternating play/pause/seek cycles, including an exact queue fence
            // for Control's telemetry-only receipt (there is no public seek event).
            for cycle in 0..50 {
                if held && catalog && cycle % 5 == 0 {
                    backend.catalog();
                }
                for (index, command) in ["play", "pause", "seek 17"].into_iter().enumerate() {
                    serial += 1;
                    let started = Instant::now();
                    if index < 2 {
                        backend.playback(1, serial, command.into()).unwrap();
                    } else {
                        backend.control(1, command.into()).unwrap();
                    }
                    let (tx, rx) = mpsc::sync_channel(1);
                    backend
                        .requests
                        .send(Request::ReceiptFence(1, serial, tx))
                        .unwrap();
                    let receipt = rx.recv_timeout(Duration::from_secs(3)).unwrap();
                    let elapsed = started.elapsed().as_secs_f64() * 1000.;
                    assert_eq!((receipt.0, receipt.1), (1, serial));
                    if index < 2 {
                        assert_eq!(receipt.2.playing, index == 0);
                        let mut found = false;
                        for event in backend.drain() {
                            if let Event::Catalog(_, _, projects) = &event {
                                assert_eq!(
                                    projects.len(),
                                    512,
                                    "real Catalog load did not enumerate its fixture"
                                );
                                catalog_receipts += 1;
                            }
                            if let Event::Playback(epoch, id, status) = event {
                                assert_eq!((epoch, id), (1, serial));
                                assert_eq!(status.playing, index == 0);
                                found = true;
                            }
                        }
                        assert!(found, "typed playback receipt missing");
                    } else if std::env::var_os("SINGZ_C17_NATIVE_LATENCY").is_none() {
                        assert_eq!(receipt.2.position, 17.);
                    }
                    samples[index].push(elapsed);
                }
            }
            held_throughout &= !held || catalog || release.send(()).is_ok();
        }
        let stats = samples.map(|mut values| {
            values.sort_by(f64::total_cmp);
            [values[99], values[197], values[199]]
        });
        for (command, [p50, p99, max]) in ["play", "pause", "seek"].into_iter().zip(stats) {
            println!(
                "C17 load={} held={held} command={command} n=200 p50_ms={p50:.3} p99_ms={p99:.3} max_ms={max:.3}",
                if catalog { "catalog" } else { "job" }
            );
        }
        metrics.push((stats, held_throughout));
    }
    for (stats, _) in &metrics {
        for [_, p99, max] in stats {
            assert!(*p99 <= 30., "p99 {p99} > 30ms");
            assert!(*max <= 100., "max {max} > 100ms");
        }
    }
    // The bound is that a held job never makes a command more than 5 ms slower
    // at p99. A held phase that happens to be faster (the unheld phase caught
    // unrelated machine load) is not a regression, so this is one-sided.
    for index in 0..3 {
        let (unheld, held) = (metrics[0].0[index][1], metrics[1].0[index][1]);
        assert!(
            held - unheld <= 5.,
            "held job slowed p99 by more than 5ms ({unheld} -> {held})"
        );
    }
    assert!(
        metrics.iter().all(|(_, held)| *held),
        "job gate expired before the command run ended"
    );
    if catalog {
        // The deterministic pipe can finish its samples before the final scan
        // publishes; still require the actual 512-project scan to finish.
        let deadline = Instant::now() + Duration::from_secs(2);
        while catalog_receipts == 0 {
            for event in backend.drain() {
                if let Event::Catalog(_, _, projects) = event {
                    assert_eq!(projects.len(), 512);
                    catalog_receipts += 1;
                }
            }
            assert!(
                Instant::now() < deadline,
                "real Catalog load did not finish"
            );
            thread::sleep(Duration::from_millis(2));
        }
        println!("C17 actual_catalog_receipts={catalog_receipts} projects=512");
    }
    // Accepted visible preferences must survive shutdown even with a held job
    // ahead of them. Audio intent admitted after the preference is not applied.
    let (release, gate) = mpsc::channel();
    let (entered, ready) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::HoldJob(entered, gate))
        .unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let met = crate::beat::Metronome {
        volume: 0.42,
        ..Default::default()
    };
    backend.adopt_metronome_preferences(1, met.clone()).unwrap();
    backend.karaoke_pref(1, true).unwrap();
    let input = crate::microphone::Prefs {
        channel: 2,
        ..Default::default()
    };
    backend.input_prefs(1, input.clone()).unwrap();
    backend.control(1, "seek 99".into()).unwrap();
    backend.alive.store(false, Ordering::Release);
    release.send(()).unwrap();
    drop(backend);
    assert_eq!(crate::metronome_store::load(&root).unwrap(), met);
    assert!(crate::audio_devices::karaoke(
        &crate::audio_devices::load().unwrap()
    ));
    assert_eq!(
        crate::microphone::Prefs::read(&crate::audio_devices::load().unwrap())
            .unwrap(),
        input
    );
}

#[test]
fn actor_exit_guard_revokes_admission_and_reports_the_owned_epoch() {
    let (events, receipts) = mpsc::channel();
    let latest = Arc::new(AtomicU64::new(7));
    let alive = Arc::new(AtomicBool::new(true));
    let args = (events, latest.clone(), alive.clone());
    assert!(
        thread::spawn(move || {
            let (events, latest, alive) = args;
            let _exit = ActorExit::new(events, latest, alive);
            panic!("C17 actor exit negative control");
        })
        .join()
        .is_err()
    );
    assert!(
        !alive.load(Ordering::Acquire),
        "a dead actor still admits requests"
    );
    assert_ne!(
        latest.load(Ordering::Acquire),
        7,
        "jobs in the dead actor's epoch remain current"
    );
    assert!(matches!(
        receipts.recv_timeout(Duration::from_millis(100)),
        Ok(Event::TransportFailed(7, _))
    ));
    assert!(
        receipts.try_recv().is_err(),
        "actor published duplicate exit events"
    );
}

// Every subprocess has an isolated profile and a total deadline; a deadlock in
// either actor cannot strand the test runner or access real user preferences.
fn isolated(name: &str) -> Option<PathBuf> {
    if std::env::var("SINGZ_C17_CASE").as_deref() == Ok(name) {
        return Some(PathBuf::from(
            std::env::var_os("SINGZ_GPUI_CONFIG_DIR").unwrap(),
        ));
    }
    let root = std::env::temp_dir().join(format!("singz-c17-{}-{name}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let log = fs::File::create(root.join("test.log")).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            &format!("integration::actor_tests::{name}"),
            "--nocapture",
            "--include-ignored",
        ])
        .env("SINGZ_C17_CASE", name)
        .env("SINGZ_GPUI_CONFIG_DIR", &root)
        .env("SINGZ_GPUI_PROJECTS_ROOT", root.join("library"))
        .env("SINGZ_MUTE", "1")
        .env("SINGZ_NO_SYNC", "1")
        .stdout(log.try_clone().unwrap())
        .stderr(log)
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(20);
    let result = loop {
        if let Some(result) = child.try_wait().unwrap() {
            break result;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("C17 {name} exceeded its 20-second deadline");
        }
        thread::sleep(Duration::from_millis(5));
    };
    let log = fs::read_to_string(root.join("test.log")).unwrap();
    let _ = fs::remove_dir_all(root);
    print!("{log}");
    assert!(result.success(), "{log}");
    None
}

#[test]
fn superseded_open_lane_and_import_handoffs_do_not_touch_the_helper() {
    let Some(root) = isolated("superseded_open_lane_and_import_handoffs_do_not_touch_the_helper")
    else {
        return;
    };
    let dir = root.join("project");
    fs::create_dir_all(dir.join("stems")).unwrap();
    fs::write(
        dir.join("stems/vocals.wav"),
        b"identity fixture, never decoded",
    )
    .unwrap();
    fs::write(
        dir.join("project.json"),
        br#"{"version":2,"name":"Handoff fixture","settings":{}}"#,
    )
    .unwrap();
    let project = read_project(&dir).unwrap();
    let log = root.join("commands.log");
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(418), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(2, Ordering::Release);
    let mut child = fixture_connection(&backend, Some(&log));
    child.project_dir = Some(project.dir.clone());
    child.loaded_lanes = project.lane_specs.clone();
    child.loaded_stamps = project.lane_stamps.clone();
    let (ack, ready) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(child, ack))
        .unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    // Prepare epoch 1, then navigate to epoch 2 before any adoption. The stale
    // connection deliberately remains installed, making a missing fence observable.
    backend
        .requests
        .transport
        .send(Request::AdoptOpen(jobs::Open {
            admission: None,
            epoch: 1,
            path: project.dir.clone(),
            confirmed: None,
            project: project.clone(),
            met_commands: vec![],
            manifest: None,
            pending: None,
        }))
        .unwrap();
    backend
        .requests
        .transport
        .send(Request::AdoptLanes(jobs::Lanes {
            epoch: 1,
            serial: 3,
            candidate: project.clone(),
            additions: vec![],
            intent: Arc::new(AtomicU64::new(3)),
            previous: project.lane_specs.clone(),
            stamps: project.lane_stamps.clone(),
            refused: None,
        }))
        .unwrap();
    backend
        .requests
        .transport
        .send(Request::ImportCompleted(
            1,
            crate::project_import::Outcome {
                dir: project.dir.clone(),
                imported: true,
                moved: false,
                warning: None,
            },
            true,
            None,
        ))
        .unwrap();
    let (ack, ready) = mpsc::sync_channel(1);
    backend.requests.send(Request::ActorBarrier(ack)).unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        backend.provider_retired.load(Ordering::Acquire),
        1,
        "stale handoff retired or replaced the owned helper"
    );
    assert!(
        !log.exists(),
        "stale handoff touched the helper: {}",
        fs::read_to_string(&log).unwrap_or_default()
    );
    assert!(
        !backend.drain().iter().any(|event| matches!(
            event,
            Event::Opened(..)
                | Event::ImportedLibrary(..)
                | Event::LanesReplaced(..)
                | Event::Error(..)
        )),
        "stale preparation published an adoption receipt"
    );
    // Same-epoch lane edits also need the exact serial. Re-label only the test
    // connection; source identity and the stale candidate remain identical.
    let mut child = fixture_connection(&backend, Some(&log));
    child.epoch = 2;
    child.project_dir = Some(project.dir.clone());
    child.loaded_lanes = project.lane_specs.clone();
    child.loaded_stamps = project.lane_stamps.clone();
    let (ack, ready) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(child, ack))
        .unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    backend
        .requests
        .transport
        .send(Request::AdoptLanes(jobs::Lanes {
            epoch: 2,
            serial: 3,
            candidate: project.clone(),
            additions: vec![],
            intent: Arc::new(AtomicU64::new(4)),
            previous: project.lane_specs.clone(),
            stamps: project.lane_stamps.clone(),
            refused: None,
        }))
        .unwrap();
    let (ack, ready) = mpsc::sync_channel(1);
    backend.requests.send(Request::ActorBarrier(ack)).unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 1);
    assert!(
        fs::read_to_string(&log)
            .unwrap_or_default()
            .lines()
            .all(|line| line == "status"),
        "superseded serial issued a helper mutation"
    );
    assert!(!backend.drain().iter().any(|event| matches!(
        event,
        Event::LanesReplaced(..)
            | Event::LanesCommittedFailed(..)
            | Event::LanesTransportFailed(..)
    )));
}

/// Hooks park the real operation at its I/O/join boundary, not its dispatcher.
#[derive(Default)]
pub(super) struct Hooks {
    gates:
        Mutex<std::collections::HashMap<&'static str, (mpsc::SyncSender<()>, Receiver<()>, bool)>>,
    pub wakes: AtomicU64,
    pub idle_recv: AtomicBool,
    pub met_writes: AtomicU64,
}
impl Hooks {
    fn hold(&self, operation: &'static str, cancellable: bool) -> (Receiver<()>, mpsc::Sender<()>) {
        let (entered, ready) = mpsc::sync_channel(1);
        let (release, gate) = mpsc::channel();
        assert!(
            self.gates
                .lock()
                .unwrap()
                .insert(operation, (entered, gate, cancellable))
                .is_none()
        );
        (ready, release)
    }
    pub fn enter(&self, operation: &'static str, alive: &AtomicBool) {
        let gate = self.gates.lock().unwrap().remove(operation);
        if let Some((entered, gate, cancellable)) = gate {
            let _ = entered.send(());
            let deadline = Instant::now() + Duration::from_secs(2);
            while (!cancellable || alive.load(Ordering::Acquire)) && Instant::now() < deadline {
                match gate.recv_timeout(Duration::from_millis(5)) {
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    _ => break,
                }
            }
        }
    }
}
fn actor_barrier(backend: &Backend) {
    let (tx, rx) = mpsc::sync_channel(1);
    backend.requests.send(Request::ActorBarrier(tx)).unwrap();
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
}
#[test]
fn cancelled_pending_training_settles_with_a_retained_helper() {
    let Some(root) = isolated("cancelled_pending_training_settles_with_a_retained_helper") else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(419), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let log = root.join("helper.log");
    let child = fixture_connection_mode(&backend, Some(&log), "retained-training");
    let (installed, ready) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(child, installed))
        .unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();

    // Queue both UI requests behind a fence, so the actor sees the revoked
    // intent before it can admit the phrase to the helper.
    let (fence, release) = mpsc::sync_channel(0);
    backend.requests.send(Request::ActorBarrier(fence)).unwrap();
    let phrase = crate::training_audio::Phrase {
        generation: 2,
        instrument: crate::training_audio::Instrument::Piano,
        gain: 0.,
        timing: None,
        cues: vec![crate::training_audio::Cue {
            purpose: crate::training_audio::Purpose::Question,
            together: false,
            notes: vec![60],
            duration: None,
        }],
    };
    backend.training_phrase(1, &phrase).unwrap();
    backend.cancel_training(1, 2).unwrap();
    release.recv_timeout(Duration::from_secs(5)).unwrap();
    actor_barrier(&backend);

    let receipt = backend
        .drain()
        .into_iter()
        .find_map(|event| match event {
            Event::Training(1, 2, result) => Some(result),
            _ => None,
        })
        .expect("missing stop receipt for the cancelled generation");
    assert!(
        matches!(receipt, Ok(None)),
        "expected a stop receipt without a cue status, got {receipt:?}"
    );
    let commands = fs::read_to_string(log).unwrap();
    let non_status_commands: Vec<_> = commands.lines().filter(|line| *line != "status").collect();
    assert_eq!(non_status_commands, ["cue-cancel 2"]);
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 1);
}
#[test]
fn idle_transport_has_zero_timer_wakeups_without_a_helper() {
    let Some(_root) = isolated("idle_transport_has_zero_timer_wakeups_without_a_helper") else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(419), None);
    let backend = Backend::new(cx.text_system().clone());
    actor_barrier(&backend);
    let before = backend.requests.jobs.hooks.wakes.load(Ordering::Relaxed);
    thread::sleep(Duration::from_secs(1));
    let wakes = backend.requests.jobs.hooks.wakes.load(Ordering::Relaxed) - before;
    assert_eq!(wakes, 0, "idle transport woke {wakes} times in one second");
}
#[test]
fn quit_skips_a_queued_slow_probe_but_retains_preferences() {
    let Some(root) = isolated("quit_skips_a_queued_slow_probe_but_retains_preferences") else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(420), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    // An adopted helper has always answered. Without this, a slow interpreter
    // start spends the helper's whole quit bound inside the budget below.
    let mut helper = fixture_connection(&backend, None);
    helper
        .raw_command_for("status", Duration::from_secs(10))
        .unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(helper, tx))
        .unwrap();
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let retired = backend.provider_retired.clone();
    let (ready, release) = backend.requests.jobs.hooks.hold("preparation", false);
    backend
        .read_publication(
            1,
            1,
            Publication {
                path: root.join("missing-publication"),
                metadata_hash: String::new(),
            },
        )
        .unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let (probe_entered, _probe_release) = backend.requests.jobs.hooks.hold("output-probe", false);
    backend
        .requests
        .jobs
        .send(jobs::Job::OutputProbe(String::new()))
        .unwrap();
    backend.karaoke_pref(7, true).unwrap();
    let (finished, done) = mpsc::channel();
    let alive = backend.alive.clone();
    let started = Instant::now();
    let deadline = started + Duration::from_millis(750);
    let quitting = thread::spawn(move || {
        drop(backend);
        let _ = finished.send(());
    });
    // Keep the probe queued until shutdown actually starts, even if the quit
    // thread is delayed by the scheduler. Include that delay in the budget.
    while alive.load(Ordering::Acquire) && Instant::now() < deadline {
        thread::yield_now();
    }
    let _ = release.send(());
    let result = done.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    quitting.join().unwrap();
    assert!(
        result.is_ok(),
        "queued slow probe delayed quit beyond 750 ms: {:?}",
        started.elapsed()
    );
    assert_eq!(
        retired.load(Ordering::Acquire),
        0,
        "quit retained the helper"
    );
    assert!(
        probe_entered.try_recv().is_err(),
        "quit executed an unstarted probe"
    );
    assert_eq!(
        crate::audio_devices::karaoke(
            &serde_json::from_slice(&fs::read(root.join("audio.json")).unwrap()).unwrap()
        ),
        true
    );
}

#[cfg(feature = "ui-tests")]
fn native_backend() -> (gpui_kit::TestAppContext, Backend, Project) {
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(421), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    // This test mode uses the actual muted native helper, as the latency run does.
    assert!(
        std::env::var_os("SINGZ_C17_NATIVE_LATENCY").is_some(),
        "run native actor cases with SINGZ_C17_NATIVE_LATENCY=1"
    );
    // The native helper plays a long tone; never run it unmuted, even when a
    // case is invoked directly rather than through `isolated()`.
    assert_eq!(
        std::env::var("SINGZ_MUTE").as_deref(),
        Ok("1"),
        "native actor cases require SINGZ_MUTE=1"
    );
    let child = fixture_connection(&backend, None);
    let project = read_project(&crate::audio_devices::directory().join("native-latency")).unwrap();
    let (tx, rx) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(child, tx))
        .unwrap();
    rx.recv_timeout(Duration::from_secs(5)).unwrap();
    (cx, backend, project)
}
#[cfg(feature = "ui-tests")]
fn wait_open(backend: &Backend, epoch: u64) -> Project {
    let deadline = Instant::now() + Duration::from_millis(560);
    loop {
        for event in backend.drain() {
            match event {
                Event::Opened(e, project, _, _) if e == epoch => return project,
                Event::Error(e, message, _) | Event::TransportFailed(e, message) if e == epoch => {
                    panic!("Open failed: {message}")
                }
                _ => {}
            }
        }
        assert!(
            Instant::now() < deadline,
            "Open waited behind unrelated I/O or join for more than N13's 560 ms"
        );
        thread::sleep(Duration::from_millis(2));
    }
}
#[cfg(feature = "ui-tests")]
fn open_while_held(name: &str, operation: &'static str) {
    let Some(_root) = isolated(name) else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold(operation, true);
    match operation {
        "catalog" => backend.catalog(),
        "inventory" => backend.inventory(),
        "inspect" => backend
            .inspect_delete(project.dir.clone(), project.dir.clone(), 1)
            .unwrap(),
        "lanes" => backend.replace_lanes(1, 1, project.clone()).unwrap(),
        _ => unreachable!(),
    }
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let epoch = backend.open(project.dir.clone()).unwrap();
    assert_eq!(wait_open(&backend, epoch).dir, project.dir);
    assert!(
        release.send(()).is_ok(),
        "the held operation expired before Open"
    );
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn catalog_scan_does_not_delay_open() {
    open_while_held("catalog_scan_does_not_delay_open", "catalog");
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn inventory_probe_does_not_delay_open() {
    open_while_held("inventory_probe_does_not_delay_open", "inventory");
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn delete_inspection_does_not_delay_open() {
    open_while_held("delete_inspection_does_not_delay_open", "inspect");
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn lane_join_does_not_delay_open() {
    open_while_held("lane_join_does_not_delay_open", "lanes");
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn commands_before_open_adoption_replay_without_transport_failure() {
    let Some(_root) = isolated("commands_before_open_adoption_replay_without_transport_failure")
    else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("open-adopt", true);
    let epoch = backend.open(project.dir.clone()).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.playback(epoch, 1, "play".into()).unwrap();
    backend.control(epoch, "seek 8".into()).unwrap();
    backend.rate(epoch, 2, 1.1, 0).unwrap();
    backend
        .metronome(epoch, 3, crate::beat::Metronome::default(), None)
        .unwrap();
    actor_barrier(&backend);
    assert!(
        !backend
            .drain()
            .iter()
            .any(|e| matches!(e, Event::TransportFailed(..))),
        "pending adoption was treated as a dead transport"
    );
    release.send(()).unwrap();
    wait_open(&backend, epoch);
    actor_barrier(&backend);
    let probe = backend
        .probe_owned_audio(epoch)
        .unwrap()
        .recv_timeout(Duration::from_secs(2))
        .unwrap()
        .unwrap();
    assert!(probe.status.seek_count >= 1);
    assert!((probe.status.rate - 1.1).abs() < 0.0001);
}

fn recovery_request(project: Project) -> AudioRecovery {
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
        looping: project.looping,
        selection: project.selection,
        view: project.view.unwrap_or((0., 1.)),
    };
    AudioRecovery {
        replace: true,
        restore_saved_output: false,
        project,
        mix,
        position: 0.,
    }
}

#[test]
fn short_take_stops_before_first_poll() {
    short_take_case("short_take_stops_before_first_poll", "stop", &["place"]);
}

#[test]
fn short_take_places_before_song_change() {
    short_take_case("short_take_places_before_song_change", "change", &["place", "missing-status"]);
}

#[test]
fn short_take_places_before_quit() {
    short_take_case("short_take_places_before_quit", "quit", &["place"]);
}

#[test]
fn short_take_kept_without_trustworthy_final_sample() {
    short_take_case("short_take_kept_without_trustworthy_final_sample", "stop", &[
        "cancelled", "newer-epoch", "other-song", "stale-load", "stale-generation", "stale-telemetry",
        "timeout", "exit", "seek", "loop", "paused", "discontinuity", "late-edge",
    ]);
}

#[test]
fn short_take_quit_keeps_wav_when_final_status_times_out() {
    short_take_case("short_take_quit_keeps_wav_when_final_status_times_out", "quit", &["timeout"]);
}

#[test]
fn short_take_song_change_drains_delayed_final_reply() {
    short_take_case("short_take_song_change_drains_delayed_final_reply", "change", &["delayed"]);
}

#[test]
fn short_take_unload_drains_delayed_final_reply() {
    short_take_case("short_take_unload_drains_delayed_final_reply", "unload", &["delayed"]);
}

#[test]
fn short_take_stop_drains_delayed_final_reply() {
    short_take_case("short_take_stop_drains_delayed_final_reply", "stop", &["delayed"]);
}

#[test]
fn short_take_stop_keeps_take_when_helper_exits_during_late_reply_wait() {
    short_take_case("short_take_stop_keeps_take_when_helper_exits_during_late_reply_wait", "stop", &["delayed-exit"]);
}

#[test]
fn short_take_stop_preserves_history_boundary_note() {
    short_take_case("short_take_stop_preserves_history_boundary_note", "stop", &["history-pause", "history-seek"]);
}

fn short_take_case(name: &str, action: &str, cases: &[&str]) {
    use crate::voice::{self, Notice, Request, Response, Start, placement::StopNote};

    let Some(root) = isolated(name) else { return; };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(495), None);
    let next = root.join("next-song");
    fs::create_dir(&next).unwrap();
    fs::write(next.join("project.json"),
        br#"{"version":2,"name":"Next song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let mut project = read_project(&next).unwrap();
    project.voice_song_id = Some("next-song".into());

    for case in cases {
        let backend = Backend::new(cx.text_system().clone());
        backend.epoch.store(1, Ordering::Release);
        let log = root.join(format!("{case}.commands"));
        let mut child = fixture_connection_mode(&backend, Some(&log), &format!("voice-short-{case}"));
        child.voice_capable = true;
        child.voice_song_id = Some("original-song".into());
        let (events, received) = mpsc::channel();
        let mut session = voice_runtime::Session::default();
        assert!(matches!(session.request(&mut child, &events,
            Request::Arm { uid: String::new(), channel: 0 }).unwrap(), Response::Armed(_)));
        assert!(matches!(session.request(&mut child, &events, Request::Start(Start {
            song_title: "Short fixture".into(), song_artist: String::new(),
            device_name: "Fake input".into(), channel: 0,
        })).unwrap(), Response::Done));
        let (song, take) = child.voice_service.as_ref().unwrap().interrupted_take().unwrap();
        let store = voice::store::Store::new(&root).unwrap();
        let dir = store.song_dir(&song, false).unwrap();
        let initial = voice::sidecar::Sidecar::parse(&fs::read(dir.join(format!("{take}.json"))).unwrap()).unwrap();
        assert!(initial.anchors().unwrap().is_none());

        if *case == "other-song" {
            child.voice_song_id = Some("next-song".into());
        }
        let revoker = matches!(*case, "cancelled" | "newer-epoch").then(|| {
            let waiting = log.with_extension("waiting");
            let release = log.with_extension("release");
            let alive = backend.alive.clone();
            let epoch = backend.epoch.clone();
            let cancel = *case == "cancelled";
            thread::spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(2);
                while !waiting.exists() {
                    assert!(Instant::now() < deadline, "Missing final status request");
                    thread::sleep(Duration::from_millis(1));
                }
                if cancel { alive.store(false, Ordering::Release); }
                else { epoch.store(2, Ordering::Release); }
                fs::write(release, b"").unwrap();
            })
        });
        let mut connection = Some(child);
        let started = Instant::now();
        match action {
            "stop" => {
                let result = session.request(connection.as_mut().unwrap(), &events, Request::Stop).unwrap();
                let Response::Finished(result) = result else { panic!("{case}: missing take result"); };
                match *case {
                    "history-pause" => assert_eq!(result.note, Some(StopNote::Pause)),
                    "history-seek" => assert_eq!(result.note, Some(StopNote::Seek)),
                    "delayed" => {
                        let child = connection.as_mut().unwrap();
                        let status = child.command("next-status").unwrap();
                        assert_eq!(status.position, 42.);
                    }
                    "delayed-exit" => {
                        let child = connection.as_mut().unwrap();
                        assert!(child.pipe_closed.load(Ordering::Acquire), "Stop returned before helper EOF");
                        assert!(child.command("next-status").unwrap_err().is::<HelperEof>());
                    }
                    _ => {}
                }
            }
            "change" => {
                backend.epoch.store(2, Ordering::Release);
                connection.as_mut().unwrap().load_project(&project, 2, None).unwrap();
                assert_eq!(connection.as_ref().unwrap().voice_song_id, project.voice_song_id);
                assert!(matches!(received.try_recv(), Ok(Event::Voice(Notice::Finished(_)))));
            }
            "unload" => {
                backend.epoch.store(2, Ordering::Release);
                let child = connection.as_mut().unwrap();
                child.unload_project(2).unwrap();
                assert!(child.voice_song_id.is_none());
                assert!(matches!(received.try_recv(), Ok(Event::Voice(Notice::Finished(_)))));
            }
            "quit" => {
                backend.alive.store(false, Ordering::Release);
                retire_connection(&mut connection);
                assert!(connection.is_none());
                assert!(started.elapsed() < helper::QUIT_BOUND, "Final sample delayed quit");
                assert!(matches!(received.try_recv(), Ok(Event::Voice(Notice::Finished(_)))));
            }
            _ => unreachable!(),
        }
        if let Some(revoker) = revoker { revoker.join().unwrap(); }
        if case.starts_with("delayed") {
            assert!(log.with_extension("published").is_file(), "{case}: publication waited on the late reply");
            assert!(started.elapsed() < Duration::from_secs(2), "{case}: did not return promptly after the helper answered");
        }
        let commands = fs::read_to_string(&log).unwrap();
        assert_eq!(commands.lines().filter(|line| line.starts_with("take-finish ")).count(), 1);
        let sidecar = store.read(&song, &take).unwrap();
        let wav = voice::store::wav_info(&dir.join(format!("{take}.wav"))).unwrap();
        assert_eq!(wav.frames, 375, "{case}");
        assert!(wav.header_complete, "{case}");
        assert!(sidecar.value()["durationSec"].as_f64().unwrap() < 0.033, "{case}");
        if *case == "place" {
            assert_eq!(sidecar.value()["status"], "complete", "{action}");
            assert_eq!(sidecar.value()["startPositionSec"], 2.0, "{action}");
            let anchors = sidecar.anchors().unwrap().unwrap();
            assert_eq!(anchors.len(), 2);
            assert_eq!((anchors[0].take_frame, anchors[0].project_frame), (0, 96_000));
            assert_eq!((anchors[1].take_frame, anchors[1].project_frame), (375, 96_375));
            assert_eq!(commands.lines().filter(|line| *line == "capture-stats").count(), 4);
            let final_commands = commands.lines().skip_while(|line| !line.starts_with("take-finish ")).collect::<Vec<_>>();
            assert_eq!(final_commands[1], "status");
        } else {
            assert_eq!(sidecar.value()["status"], "partial-error", "{case}");
            assert!(sidecar.anchors().unwrap().is_none(), "{case}");
        }
        retire_connection(&mut connection);
    }
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires SINGZ_WP3_NATIVE_AUDIO pointing to the built fake-host-capable helper"]
fn replacement_helper_restores_missing_saved_output() {
    let Some(root) = isolated("replacement_helper_restores_missing_saved_output") else { return; };
    assert!(voice_runtime::real_test_helper().unwrap().is_file());
    let dir = root.canonicalize().unwrap().join("song");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("project.json"), br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let project = read_project(&dir).unwrap();
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(495), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let saved = "singz:fake-new-default";
    let recover = |serial, request| {
        backend.recover_output(1, serial, request, saved.into()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            for event in backend.drain() {
                if let Event::OutputRecovered(1, received, uid, result) = event {
                    assert_eq!(received, serial);
                    return (uid, result);
                }
            }
            assert!(Instant::now() < deadline, "Missing output recovery event");
            thread::sleep(Duration::from_millis(5));
        }
    };

    let (_, strict) = recover(1, recovery_request(project.clone()));
    assert!(strict.err().unwrap().contains("Selected native output device is unavailable"));

    // The failed helper has been retired. Restore from the retained document
    // and publish the replacement's effective endpoint under the saved UID.
    let mut automatic = recovery_request(project.clone());
    automatic.restore_saved_output = true;
    let (uid, restored) = recover(2, automatic);
    let restored = restored.expect("Missing saved output should restore on the system default");
    assert_eq!(uid, saved);
    assert_eq!(restored.status.output_uid, "singz:fake-duplex");
    assert!(restored.status.empty_project && restored.status.physical_output_released);
    assert!(restored.media.is_some());

    let mut direct = recovery_request(project);
    direct.replace = false;
    let (_, strict) = recover(3, direct);
    assert!(strict.err().unwrap().contains("Selected native output device is unavailable"));
}
#[cfg(feature = "ui-tests")]
fn wait_recovery(backend: &Backend, serial: u64) {
    let deadline = Instant::now() + Duration::from_millis(560);
    loop {
        for event in backend.drain() {
            if let Event::OutputRecovered(_, s, _, result) = event {
                if s == serial {
                    assert!(result.is_ok(), "recovery failed: {:?}", result.err());
                    return;
                }
            }
        }
        assert!(
            Instant::now() < deadline,
            "recovery queued behind unrelated work for more than 560 ms"
        );
        thread::sleep(Duration::from_millis(2));
    }
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn inventory_probe_does_not_delay_output_recovery() {
    let Some(_root) = isolated("inventory_probe_does_not_delay_output_recovery") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("inventory", true);
    backend.inventory();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend
        .recover_output(1, 9, recovery_request(project), String::new())
        .unwrap();
    wait_recovery(&backend, 9);
    assert!(
        release.send(()).is_ok(),
        "inventory gate expired before recovery"
    );
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn recovery_helper_stays_unpublished_until_media_verification() {
    let Some(_root) = isolated("recovery_helper_stays_unpublished_until_media_verification") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("verify", true);
    backend
        .recover_output(1, 10, recovery_request(project), String::new())
        .unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let probe = backend
        .probe_owned_audio(1)
        .unwrap()
        .recv_timeout(Duration::from_secs(1))
        .unwrap();
    assert!(
        probe.is_err(),
        "unverified helper became publicly commandable"
    );
    release.send(()).unwrap();
    wait_recovery(&backend, 10);
    assert!(
        backend
            .probe_owned_audio(1)
            .unwrap()
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .is_ok()
    );
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn metronome_preference_precedes_open_and_coalesces_disk_writes() {
    let Some(_root) = isolated("metronome_preference_precedes_open_and_coalesces_disk_writes")
    else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("met-write", true);
    let mut met = crate::beat::Metronome::default();
    met.count_in_bars = 1;
    backend.metronome(1, 1, met.clone(), None).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    for serial in 2..=6 {
        met.volume = serial as f64 / 10.;
        backend.metronome(1, serial, met.clone(), None).unwrap();
        actor_barrier(&backend);
    }
    let epoch = backend.open(project.dir.clone()).unwrap();
    let adopted = wait_open(&backend, epoch);
    assert_eq!(
        adopted.metronome, met,
        "Open inherited an older accepted metronome preference"
    );
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        if crate::metronome_store::load(&crate::audio_devices::directory())
            .is_ok_and(|saved| saved == met)
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "latest metronome preference was not retained"
        );
        thread::sleep(Duration::from_millis(5));
    }
    assert!(
        backend
            .requests
            .jobs
            .hooks
            .met_writes
            .load(Ordering::Relaxed)
            <= 2,
        "each intermediate metronome preference was fsynced"
    );
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn command_for_a_new_lane_waits_for_lane_adoption() {
    let Some(_root) = isolated("command_for_a_new_lane_waits_for_lane_adoption") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    fs::copy(
        project.dir.join("stems/vocals.wav"),
        project.dir.join("stems/bass.wav"),
    )
    .unwrap();
    let candidate = read_project(&project.dir).unwrap();
    assert_eq!(candidate.lanes.len(), 2);
    let (entered, release) = backend.requests.jobs.hooks.hold("lanes", true);
    backend.replace_lanes(1, 1, candidate).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.control(1, "lane 1 0.42 1 0".into()).unwrap();
    actor_barrier(&backend);
    assert!(
        !backend
            .drain()
            .iter()
            .any(|e| matches!(e, Event::TransportFailed(..))),
        "new-lane control was sent to the old graph"
    );
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut replaced = false;
    while !replaced {
        for event in backend.drain() {
            match event {
                Event::LanesReplaced(_, 1, result) => {
                    assert!(
                        result.is_ok(),
                        "lane replacement failed: {:?}",
                        result.err()
                    );
                    replaced = true;
                }
                Event::TransportFailed(_, m) => panic!("queued lane command failed: {m}"),
                _ => {}
            }
        }
        assert!(Instant::now() < deadline, "lane adoption did not finish");
        thread::sleep(Duration::from_millis(2));
    }
    actor_barrier(&backend);
    let probe = backend
        .probe_owned_audio(1)
        .unwrap()
        .recv_timeout(Duration::from_secs(1))
        .unwrap()
        .unwrap();
    let lane = &probe.status.observed_lanes[1];
    assert_eq!(
        lane["muted"], true,
        "queued mute was not applied to the adopted graph"
    );
    assert!(
        (lane["gain"].as_f64().unwrap() - 0.42).abs() < 0.0001,
        "queued gain was not applied to the adopted graph: {lane}"
    );
}

#[test]
fn uncounted_job_continuations_cannot_underflow_admission_slots() {
    let (sender, _mailboxes) =
        jobs::mailboxes(Arc::new(AtomicU64::new(0)), mpsc::sync_channel(1).0);
    // Internal continuations do not consume a facade admission. Releasing one
    // at the empty boundary must not turn zero into u64::MAX.
    jobs::release_slot(&sender.slots);
    assert_eq!(sender.slots.load(Ordering::Acquire), 0);
}

#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn live_transport_does_not_wait_for_a_pending_lane_join() {
    let Some(_root) = isolated("live_transport_does_not_wait_for_a_pending_lane_join") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    for serial in 1..=10 {
        backend
            .playback(
                1,
                serial,
                if serial % 2 == 1 { "play" } else { "pause" }.into(),
            )
            .unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        backend
            .requests
            .send(Request::ReceiptFence(1, serial, tx))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(3)).unwrap();
        backend.drain();
    }
    fs::copy(
        project.dir.join("stems/vocals.wav"),
        project.dir.join("stems/bass.wav"),
    )
    .unwrap();
    let candidate = read_project(&project.dir).unwrap();
    let (entered, release) = backend.requests.jobs.hooks.hold("lanes", true);
    backend.replace_lanes(1, 1, candidate).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let mut samples: [Vec<f64>; 3] = Default::default();
    for cycle in 0..30 {
        for (index, command) in ["play", "pause", "seek 8"].into_iter().enumerate() {
            let serial = cycle * 3 + index as u64 + 11;
            let started = Instant::now();
            if index < 2 {
                backend.playback(1, serial, command.into()).unwrap();
            } else {
                backend.control(1, command.into()).unwrap();
            }
            let (tx, rx) = mpsc::sync_channel(1);
            backend
                .requests
                .send(Request::ReceiptFence(1, serial, tx))
                .unwrap();
            let (_, _, mut status) = rx
                .recv_timeout(Duration::from_millis(100))
                .expect("live transport waited behind lane joins");
            if index < 2 {
                assert_eq!(status.playing, index == 0);
            } else {
                // The helper acknowledges enqueue before the render callback
                // applies Seek. Observe its actual seekCount receipt within
                // the same 100 ms bound, without accepting a stale fence.
                while status.seek_count < cycle + 1 {
                    let remaining = Duration::from_millis(100)
                        .checked_sub(started.elapsed())
                        .expect("seek did not reach the adopted graph within 100 ms");
                    status = backend
                        .probe_owned_audio(1)
                        .unwrap()
                        .recv_timeout(remaining)
                        .expect("seek did not reach the adopted graph within 100 ms")
                        .unwrap()
                        .status;
                    thread::sleep(Duration::from_millis(1));
                }
                assert!(
                    status.seek_count >= cycle + 1,
                    "seek did not reach the adopted graph"
                );
            }
            samples[index].push(started.elapsed().as_secs_f64() * 1000.);
        }
    }
    for (command, mut values) in ["play", "pause", "seek"].into_iter().zip(samples) {
        values.sort_by(f64::total_cmp);
        println!(
            "C17 load=lane-join held=true command={command} n=30 p50_ms={:.3} p99_ms={:.3} max_ms={:.3}",
            values[14], values[29], values[29]
        );
        assert!(
            values[29] <= 30.,
            "live lane-join p99 {} > 30ms",
            values[29]
        );
        assert!(values[29] <= 100.);
    }
    backend.rate(1, 4, 1.1, 0).unwrap();
    let met = crate::beat::Metronome {
        volume: 0.37,
        ..Default::default()
    };
    backend.metronome(1, 5, met.clone(), None).unwrap();
    actor_barrier(&backend);
    let events = backend.drain();
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Rate(1, 4, Ok(_)))),
        "Rate waited behind lane joins"
    );
    assert!(
        events
            .iter()
            .any(|event| matches!(event, Event::Metronome(1, 5, _, _, Ok(_)))),
        "Metronome waited behind lane joins"
    );
    assert!(release.send(()).is_ok());
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let mut adopted = false;
        for event in backend.drain() {
            if let Event::LanesReplaced(1, 1, result) = event {
                let (candidate, status, _) = result.unwrap();
                assert!((status.rate - 1.1).abs() < 0.0001);
                assert!((candidate.tempo - 1.1).abs() < 0.0001);
                assert_eq!(
                    candidate.metronome, met,
                    "lane adoption lost live metronome intent"
                );
                adopted = true;
            }
        }
        if adopted {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "live lane transaction never adopted"
        );
        thread::sleep(Duration::from_millis(2));
    }
}

#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn failed_lane_preparation_rejects_every_buffered_edit() {
    let Some(_root) = isolated("failed_lane_preparation_rejects_every_buffered_edit") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let bass = project.dir.join("stems/bass.wav");
    fs::copy(project.dir.join("stems/vocals.wav"), &bass).unwrap();
    let candidate = read_project(&project.dir).unwrap();
    let (entered, release) = backend.requests.jobs.hooks.hold("lanes", true);
    backend.replace_lanes(1, 1, candidate).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.control(1, "lane 1 0.42 1 0".into()).unwrap();
    backend.control(1, "lane 1 0.52 0 1".into()).unwrap();
    actor_barrier(&backend);
    fs::remove_file(bass).unwrap();
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut failures = 0;
    while failures == 0 {
        for event in backend.drain() {
            match event {
                Event::LanesReplaced(1, 1, Err(_)) => failures += 1,
                Event::TransportFailed(..) => panic!("not-ready edits killed the transport"),
                _ => {}
            }
        }
        assert!(
            Instant::now() < deadline,
            "buffered edits were silently dropped: only {failures} failure receipts"
        );
        thread::sleep(Duration::from_millis(2));
    }
    actor_barrier(&backend);
    failures += backend
        .drain()
        .iter()
        .filter(|event| matches!(event, Event::LanesReplaced(1, 1, Err(_))))
        .count();
    assert_eq!(
        failures, 1,
        "one failed lane transaction produced duplicate notices"
    );
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 1);
}

#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn superseded_open_rejects_each_queued_operation() {
    let Some(_root) = isolated("superseded_open_rejects_each_queued_operation") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("open-adopt", true);
    let epoch = backend.open(project.dir.clone()).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.playback(epoch, 1, "play".into()).unwrap();
    backend.control(epoch, "seek 8".into()).unwrap();
    backend.rate(epoch, 2, 1.1, 0).unwrap();
    backend
        .metronome(epoch, 3, crate::beat::Metronome::default(), None)
        .unwrap();
    actor_barrier(&backend);
    backend.open(project.dir).unwrap();
    actor_barrier(&backend);
    let events = backend.drain();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Rate(e,2,Err(_)) if *e==epoch)),
        "superseded Rate was silently dropped"
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, Event::Metronome(e,3,_,_,Err(_)) if *e==epoch)),
        "superseded Metronome was silently dropped"
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, Event::Error(e,_,_) if *e==epoch))
            .count(),
        1,
        "one superseded Open produced duplicate playback/seek notices"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, Event::TransportFailed(..)))
    );
    let _ = release.send(());
}

#[test]
fn pending_metronome_writes_keep_only_latest_value_and_all_receipts() {
    let Some(root) = isolated("pending_metronome_writes_keep_only_latest_value_and_all_receipts")
    else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(422), None);
    let backend = Backend::new(cx.text_system().clone());
    let (entered, release) = backend.requests.jobs.hooks.hold("met-write", true);
    let mut met = crate::beat::Metronome {
        volume: 0.1,
        ..Default::default()
    };
    backend.adopt_metronome_preferences(7, met.clone()).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    for step in 2..=6 {
        met.volume = step as f64 / 10.;
        backend.adopt_metronome_preferences(7, met.clone()).unwrap();
    }
    actor_barrier(&backend);
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut receipts = 0;
    while receipts < 6 {
        for event in backend.drain() {
            if let Event::MetronomePrefsSaved(7, 0, error) = event {
                assert!(
                    error.is_none(),
                    "accepted preference was not retained: {error:?}"
                );
                receipts += 1;
            }
        }
        assert!(
            Instant::now() < deadline,
            "coalescing lost a preference receipt: {receipts}/6"
        );
        thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(receipts, 6);
    assert_eq!(crate::metronome_store::load(&root).unwrap(), met);
    assert_eq!(
        backend
            .requests
            .jobs
            .hooks
            .met_writes
            .load(Ordering::Relaxed),
        1,
        "intermediate metronome preferences were written to disk"
    );
}

#[test]
fn idle_provider_snapshot_refreshes_after_renderer_lease_changes() {
    let Some(_root) = isolated("idle_provider_snapshot_refreshes_after_renderer_lease_changes")
    else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(423), None);
    let backend = Backend::new(cx.text_system().clone());
    actor_barrier(&backend);
    backend.drain();
    let ready = Instant::now() + Duration::from_secs(1);
    while !backend
        .requests
        .jobs
        .hooks
        .idle_recv
        .load(Ordering::Acquire)
    {
        assert!(Instant::now() < ready, "transport did not enter idle recv");
        thread::sleep(Duration::from_millis(1));
    }
    // No request follows this out-of-band lease update. It must wake the
    // sleeping actor itself; periodic status polling is deliberately absent.
    let revision = backend.provider_renderer_busy(false);
    let deadline = Instant::now() + Duration::from_millis(100);
    loop {
        if backend.drain().iter().any(|event| matches!(event, Event::Provider(snapshot) if snapshot.renderer_revision == revision)) { break; }
        assert!(
            Instant::now() < deadline,
            "idle renderer lease change did not publish its provider revision"
        );
        thread::sleep(Duration::from_millis(1));
    }
    let ready = Instant::now() + Duration::from_secs(1);
    while !backend
        .requests
        .jobs
        .hooks
        .idle_recv
        .load(Ordering::Acquire)
    {
        assert!(
            Instant::now() < ready,
            "transport did not return to idle recv"
        );
        thread::sleep(Duration::from_millis(1));
    }
    let wakes = backend.requests.jobs.hooks.wakes.load(Ordering::Acquire);
    backend.provider_pending.fetch_add(1, Ordering::AcqRel);
    let work = provider_control::PendingWork(
        backend.provider_pending.clone(),
        backend.requests.transport.clone(),
    );
    thread::spawn(move || drop(work)).join().unwrap();
    assert_eq!(backend.provider_pending.load(Ordering::Acquire), 0);
    let deadline = Instant::now() + Duration::from_millis(100);
    while backend.requests.jobs.hooks.wakes.load(Ordering::Acquire) == wakes {
        assert!(
            Instant::now() < deadline,
            "completed provider work did not wake the idle actor"
        );
        thread::sleep(Duration::from_millis(1));
    }
}

#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn failed_lane_transaction_cannot_restore_an_old_metronome() {
    let Some(_root) = isolated("failed_lane_transaction_cannot_restore_an_old_metronome") else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let bass = project.dir.join("stems/bass.wav");
    fs::copy(project.dir.join("stems/vocals.wav"), &bass).unwrap();
    let candidate = read_project(&project.dir).unwrap();
    let (entered, release) = backend.requests.jobs.hooks.hold("lanes", true);
    backend.replace_lanes(1, 1, candidate.clone()).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let mut met = crate::beat::Metronome {
        volume: 0.25,
        ..Default::default()
    };
    backend.metronome(1, 2, met.clone(), None).unwrap();
    actor_barrier(&backend);
    fs::remove_file(&bass).unwrap();
    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if backend
            .drain()
            .iter()
            .any(|e| matches!(e, Event::LanesReplaced(1, 1, Err(_))))
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "first lane preparation did not fail"
        );
        thread::sleep(Duration::from_millis(2));
    }
    met.volume = 0.75;
    backend.metronome(1, 3, met.clone(), None).unwrap();
    actor_barrier(&backend);
    fs::copy(project.dir.join("stems/vocals.wav"), &bass).unwrap();
    let mut candidate = read_project(&project.dir).unwrap();
    candidate.metronome = met.clone();
    backend.replace_lanes(1, 3, candidate).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        for event in backend.drain() {
            match event {
                Event::LanesReplaced(1, 3, Ok((candidate, _, _))) => {
                    assert_eq!(
                        candidate.metronome, met,
                        "failed lane transaction restored its stale metronome"
                    );
                    return;
                }
                Event::LanesReplaced(1, 3, Err(error)) | Event::TransportFailed(_, error) => {
                    panic!("{error}")
                }
                _ => {}
            }
        }
        assert!(
            Instant::now() < deadline,
            "successor lane adoption did not finish"
        );
        thread::sleep(Duration::from_millis(2));
    }
}

#[cfg(feature = "ui-tests")]
fn failed_open_notice(name: &str) {
    let Some(_root) = isolated(name) else {
        return;
    };
    let (_cx, backend, project) = native_backend();
    let (entered, release) = backend.requests.jobs.hooks.hold("open-adopt", true);
    let epoch = backend.open(project.dir).unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.playback(epoch, 1, "play".into()).unwrap();
    backend.control(epoch, "seek 8".into()).unwrap();
    backend.rate(epoch, 2, 1.1, 0).unwrap();
    actor_barrier(&backend);
    let error = "fixture Open preparation failure";
    backend
        .requests
        .send(Request::OpenPreparationFailed(epoch, error.into()))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut messages = Vec::new();
    let mut rate_errors = Vec::new();
    loop {
        for event in backend.drain() {
            match event {
                Event::Error(e, message, _) if e == epoch => messages.push(message),
                Event::Rate(e, 2, Err(message)) if e == epoch => rate_errors.push(message),
                Event::TransportFailed(_, error) => {
                    panic!("readiness failure killed transport: {error}")
                }
                _ => {}
            }
        }
        if !messages.is_empty() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "Open failure notice never arrived"
        );
        thread::sleep(Duration::from_millis(2));
    }
    actor_barrier(&backend);
    for event in backend.drain() {
        match event {
            Event::Error(e, message, _) if e == epoch => messages.push(message),
            Event::Rate(e, 2, Err(message)) if e == epoch => rate_errors.push(message),
            _ => {}
        }
    }
    assert_eq!(
        rate_errors,
        vec![error.to_owned()],
        "deferred Rate must preserve the real Open failure"
    );
    assert_eq!(
        messages,
        vec![error.to_owned()],
        "failed Open must report its actual error once"
    );
    let _ = release.send(());
}
#[cfg(feature = "ui-tests")]
#[test]
#[ignore = "requires real muted native helpers; run explicitly with SINGZ_C17_NATIVE_LATENCY=1"]
fn failed_open_reports_one_notice_for_all_deferred_commands() {
    failed_open_notice("failed_open_reports_one_notice_for_all_deferred_commands");
}


fn c18_refusal_row(name: &str, row: &str) {
    let Some(_root) = isolated(name) else {
        return;
    };
    {
        let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(440), None);
        let backend = Backend::new(cx.text_system().clone());
        backend.epoch.store(1, Ordering::Release);
        let child = fixture_connection_mode(&backend, None, if row == "metronome" {"met-first"} else {"refusal"});
        let pid = child.helper.id().unwrap();
        let (tx, rx) = mpsc::sync_channel(1);
        backend
            .requests
            .send(Request::InstallTestConnection(child, tx))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        backend.control(1, "status".into()).unwrap();
        actor_barrier(&backend);
        backend.drain();
        match row {
            "seek" => backend.control(1, "seek 999999".into()).unwrap(),
            "play" => backend.playback(1, 1, "play".into()).unwrap(),
            "metronome" => backend
                .metronome(1, 1, crate::beat::Metronome::default(), None)
                .unwrap(),
            "cue" => {
                backend.training_intent.store(1, Ordering::Release);
                backend
                    .requests
                    .send(Request::Training(
                        1,
                        crate::training_audio::Phrase {
                            generation: 1,
                            instrument: crate::training_audio::Instrument::Piano,
                            gain: 0.,
                            timing: Some(crate::training_audio::Timing {
                                note_duration: 10.,
                                ..Default::default()
                            }),
                            cues: vec![
                                crate::training_audio::Cue {
                                    purpose: crate::training_audio::Purpose::Question,
                                    together: false,
                                    notes: vec![60; 32],
                                    duration: None,
                                };
                                8
                            ],
                        },
                    ))
                    .unwrap();
            }
            _ => unreachable!(),
        }
        actor_barrier(&backend);
        let events = backend.drain();
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, Event::TransportFailed(..))),
            "{row}: refusal killed helper"
        );
        assert!(
            events.iter().any(|e| matches!(
                e,
                Event::Error(..)
                    | Event::Metronome(_, _, _, _, Err(_))
                    | Event::Training(_, _, Err(_))
            )),
            "{row}: refusal was not reported"
        );
        assert_eq!(
            backend.provider_retired.load(Ordering::Acquire),
            1,
            "{row}: helper retired"
        );
        #[cfg(unix)]
        assert_eq!(
            unsafe { libc::kill(pid as libc::pid_t, 0) },
            0,
            "{row}: original PID changed"
        );
        #[cfg(not(unix))]
        let _ = pid;
        if row == "play" {
            assert!(
                events.iter().any(|e| matches!(e, Event::Playback(1, 1, _))),
                "refused Play did not settle its intent"
            );
        }
        backend.control(1, "status".into()).unwrap();
        actor_barrier(&backend);
        let telemetry = backend.telemetry.lock().unwrap();
        let status = &telemetry.as_ref().expect("next status failed").1;
        assert_eq!(
            (status.lane_revision, status.carry_revision),
            (1, 1),
            "{row}: revisions changed"
        );
    }
}

#[test]
fn c18_refused_seek_survives() {
    c18_refusal_row("c18_refused_seek_survives", "seek");
}
#[test]
fn c18_refused_metronome_survives() {
    c18_refusal_row("c18_refused_metronome_survives", "metronome");
}
#[test]
fn c18_refused_cue_survives() {
    c18_refusal_row("c18_refused_cue_survives", "cue");
}
#[test]
fn c18_refused_play_survives() {
    c18_refusal_row("c18_refused_play_survives", "play");
}

#[test]
fn c18_fault_table_retires_and_publishes() {
    let Some(_root) = isolated("c18_fault_table_retires_and_publishes") else {
        return;
    };
    for mode in ["malformed", "6", "7", "ownership"] {
        let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(441), None);
        let backend = Backend::new(cx.text_system().clone());
        backend.epoch.store(1, Ordering::Release);
        let child = fixture_connection_mode(&backend, None, mode);
        let (tx, rx) = mpsc::sync_channel(1);
        backend
            .requests
            .send(Request::InstallTestConnection(child, tx))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(2)).unwrap();
        backend.control(1, "status".into()).unwrap();
        actor_barrier(&backend);
        backend.drain();
        backend.control(1, "seek 999999".into()).unwrap();
        actor_barrier(&backend);
        assert!(
            backend
                .drain()
                .iter()
                .any(|e| matches!(e, Event::TransportFailed(1, _))),
            "{mode}: fault not published"
        );
        assert_eq!(
            backend.provider_retired.load(Ordering::Acquire),
            0,
            "{mode}: helper not reaped"
        );
    }
}

#[cfg(all(unix, feature = "ui-tests"))]
fn c18_retirement_case(name: &str, mode: &str, expected: helper::Retirement) {
    let Some(root) = isolated(name) else {
        return;
    };
    use std::os::unix::fs::PermissionsExt;
    let script = root.join("fake-helper");
    let receipt = root.join("quit.receipt");
    let python = Command::new("which").arg("python3").output().unwrap();
    let python = String::from_utf8(python.stdout).unwrap();
    fs::write(&script,format!(r#"#!{}
import sys,json,time
v={{"protocol":1,"provider":"coreaudio","fixture":True,"backendProvider":"fake","ok":True,"state":0,"duration":0,"position":0,"playing":False,"trainingOnly":True,"cueGeneration":0,"cueStartHostNs":"0","cueEndHostNs":"0","cueNowHostNs":"0","cueActive":False,"cueOutputLatencyMs":0,"cueNotes":[]}}
print(json.dumps(v),flush=True)
for line in sys.stdin:
 if line.strip()=='quit':
  open({:?},'w').write('quit')
  if {:?}=='ignore':
   while True:time.sleep(60)
  sys.exit(1 if {:?}=='unclean' else 0)
"#,python.trim(),receipt.to_str().unwrap(),mode,mode)).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    unsafe {
        std::env::set_var("SINGZ_GPUI_AUDIO_HELPER", &script);
    }
    let retired = Arc::new(AtomicU64::new(0));
    let (mut child, _) = Connection::open(
        None,
        StartupEpoch::Project(1),
        Arc::new(AtomicU64::new(1)),
        Arc::new(AtomicBool::new(true)),
        Arc::new(AtomicU64::new(0)),
        "",
        crate::audio_devices::Provider::platform_default(),
        retired.clone(),
        None,
    )
    .unwrap();
    assert_eq!(retired.load(Ordering::Acquire), 1);
    let started = Instant::now();
    assert_eq!(child.helper.retire().unwrap(), expected);
    let elapsed = started.elapsed();
    if expected == helper::Retirement::Killed {
        assert!(elapsed >= helper::QUIT_BOUND);
        assert!(
            elapsed <= helper::QUIT_BOUND + Duration::from_millis(100),
            "kill fallback took {elapsed:?}"
        );
    } else {
        assert!(elapsed < helper::QUIT_BOUND);
    }
    assert!(receipt.exists(), "quit was not written");
    assert_eq!(
        retired.load(Ordering::Acquire),
        0,
        "provider released before reaping"
    );
    drop(child);
    assert_eq!(
        retired.load(Ordering::Acquire),
        0,
        "Drop decremented retirement twice"
    );
}
#[cfg(all(unix, feature = "ui-tests"))]
#[test]
fn c18_clean_retirement() {
    c18_retirement_case("c18_clean_retirement", "clean", helper::Retirement::Clean);
}
#[cfg(all(unix, feature = "ui-tests"))]
#[test]
fn c18_unclean_retirement() {
    c18_retirement_case(
        "c18_unclean_retirement",
        "unclean",
        helper::Retirement::Unclean,
    );
}
#[cfg(all(unix, feature = "ui-tests"))]
#[test]
fn c18_killed_retirement() {
    c18_retirement_case(
        "c18_killed_retirement",
        "ignore",
        helper::Retirement::Killed,
    );
}

#[test]
fn c18_quit_during_status_read_is_graceful() {
    let name = "c18_quit_during_status_read_is_graceful";
    let Some(root) = isolated(name) else {
        return;
    };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(442), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let log = root.join("commands.log");
    let child = fixture_connection_mode(&backend, Some(&log), "stall-status");
    let retired = backend.provider_retired.clone();
    let (tx, rx) = mpsc::sync_channel(1);
    backend
        .requests
        .send(Request::InstallTestConnection(child, tx))
        .unwrap();
    rx.recv_timeout(Duration::from_secs(2)).unwrap();
    backend.control(1, "status".into()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while !fs::read_to_string(&log)
        .unwrap_or_default()
        .contains("status")
    {
        assert!(Instant::now() < deadline, "helper never received status");
        thread::sleep(Duration::from_millis(1));
    }
    let started = Instant::now();
    drop(backend);
    assert!(started.elapsed() < helper::QUIT_BOUND);
    assert_eq!(retired.load(Ordering::Acquire), 0);
    assert!(
        fs::read_to_string(log)
            .unwrap()
            .lines()
            .any(|line| line == "quit"),
        "quit during read force-killed helper"
    );
}


fn c18_v01_backend(mode: &str, log: Option<&Path>) -> (gpui_kit::TestAppContext, Backend) {
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(445), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let child = fixture_connection_mode(&backend, log, mode);
    let (tx, rx) = mpsc::sync_channel(1);
    backend.requests.send(Request::InstallTestConnection(child, tx)).unwrap();
    rx.recv_timeout(Duration::from_secs(2)).unwrap();
    backend.control(1, "status".into()).unwrap();
    actor_barrier(&backend);
    backend.drain();
    (cx, backend)
}

#[test]
fn c18_v01_control_refusal_identifies_seek_target() {
    let Some(_root) = isolated("c18_v01_control_refusal_identifies_seek_target") else { return; };
    let (_cx, backend) = c18_v01_backend("refusal", None);
    backend.control(1, "seek 999999.125".into()).unwrap();
    actor_barrier(&backend);
    let events = backend.drain();
    assert!(events.iter().any(|event| matches!(event,
        Event::Error(1, _, Severity::Refused(RefusedCommand::Seek { target })) if *target == 999999.125)),
        "seek refusal did not identify the requested target");
    backend.control(1, "play".into()).unwrap();
    actor_barrier(&backend);
    assert!(backend.drain().iter().any(|event| matches!(event,
        Event::Error(1, _, Severity::Refused(RefusedCommand::Other)))),
        "non-seek Control refusal was mislabeled");
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 1);
}

#[test]
fn c18_v01_second_metronome_refusal_is_fatal() {
    let Some(root) = isolated("c18_v01_second_metronome_refusal_is_fatal") else { return; };
    let log = root.join("metronome.log");
    let (_cx, backend) = c18_v01_backend("met-second", Some(&log));
    backend.metronome(1, 1, crate::beat::Metronome::default(), None).unwrap();
    actor_barrier(&backend);
    let commands = fs::read_to_string(log).unwrap();
    let commands: Vec<_> = commands.lines().filter(|line| line.starts_with("met-")).collect();
    assert_eq!(commands.len(), 2);
    assert!(commands[0].starts_with("met-begin "));
    assert_eq!(commands[1], "met-apply");
    assert!(backend.drain().iter().any(|event| matches!(event, Event::TransportFailed(1, _))),
        "mid-transaction metronome refusal retained the helper");
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 0);
}

fn c18_v01_ownership_fault(name: &str, mode: &str) {
    let Some(_root) = isolated(name) else { return; };
    let (_cx, backend) = c18_v01_backend(mode, None);
    backend.control(1, "seek 999999".into()).unwrap();
    actor_barrier(&backend);
    assert!(backend.drain().iter().any(|event| matches!(event, Event::TransportFailed(1, _))),
        "{mode}: changed loop or region survived a refusal");
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 0);
}
#[test]
fn c18_v01_loop_ownership_refusal_fault() {
    c18_v01_ownership_fault("c18_v01_loop_ownership_refusal_fault", "loop-drift");
}
#[test]
fn c18_v01_region_ownership_refusal_fault() {
    c18_v01_ownership_fault("c18_v01_region_ownership_refusal_fault", "region-drift");
}

#[test]
fn c18_v01_command_after_read_cancel_returns_error() {
    let Some(_root) = isolated("c18_v01_command_after_read_cancel_returns_error") else { return; };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(446), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let mut child = fixture_connection(&backend, None);
    let pid=child.helper.id().unwrap();
    backend.epoch.store(2, Ordering::Release);
    assert!(child.command("status").unwrap_err().is::<ReadCancelled>());
    // Superseding an open revokes this reader's authority while the process
    // remains owned for the next project transaction.
    assert_eq!(backend.provider_retired.load(Ordering::Acquire), 1);
    assert_eq!(child.helper.id().unwrap(),pid);
    let followup = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| child.command("lanes-cancel")));
    assert!(followup.is_ok(), "post-cancel command panicked");
    let error = followup.unwrap().unwrap_err();
    assert!(error.is::<ReadCancelled>());
    assert_eq!(child.helper.id().unwrap(),pid);
    child.retire_now();
    assert_eq!(backend.provider_retired.load(Ordering::Acquire),0);
    assert_eq!(child.helper.id().unwrap_err().kind(), std::io::ErrorKind::BrokenPipe);
    assert_eq!(child.helper.kill().unwrap_err().kind(), std::io::ErrorKind::BrokenPipe);
}

#[test]
fn project_superseded_after_prepare_preserves_the_owned_pid() {
    let Some(_root)=isolated("project_superseded_after_prepare_preserves_the_owned_pid") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(447),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut connection=Some(fixture_connection(&backend,None));
    let pid=connection.as_ref().unwrap().helper.id().unwrap();
    backend.epoch.store(2,Ordering::Release);
    let error=ensure_project_load_current(1,&backend.epoch).unwrap_err();
    assert!(error.is::<ReadCancelled>());
    retire_failed_connection(&mut connection,&error);
    assert_eq!(connection.as_ref().expect("superseded load retired its process").helper.id().unwrap(),pid);
    assert_eq!(backend.provider_retired.load(Ordering::Acquire),1);
}

#[test]
fn superseded_open_during_carry_restore_preserves_the_owned_pid() {
    let Some(_root) = isolated("superseded_open_during_carry_restore_preserves_the_owned_pid") else { return; };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let mut child = fixture_connection(&backend, None);
    child.command("status").unwrap();
    let pid = child.helper.id().unwrap();
    let plan = crate::carry_line::Plan::capture(Default::default(), &[], None, 600., true).unwrap();

    // The following read sees the successor Open's epoch while restoring Carry.
    backend.epoch.store(2, Ordering::Release);
    let carry: Result<Status> = child.carry_with_arming(&plan, false).map_err(Into::into);
    let Err(error) = carry else { panic!("superseded Carry restore succeeded"); };
    let mut connection = Some(child);
    retire_failed_connection(&mut connection, &error);
    assert_eq!(connection.as_ref().and_then(|child| child.helper.id().ok()), Some(pid));
    assert!(error.is::<ReadCancelled>());
}

fn actor_socket_gate(root: &Path) -> Receiver<std::net::TcpStream> {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
    fs::write(root.join("actor-port"), listener.local_addr().unwrap().port().to_string()).unwrap();
    let (entered, waiting) = mpsc::sync_channel(1);
    thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            let _ = entered.send(stream);
        }
    });
    waiting
}

fn actor_event<T>(backend: &Backend, mut select: impl FnMut(Event) -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let event = backend.events.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap();
        if let Some(result) = select(event) { return result; }
    }
}

fn actor_owner_pid(backend: &Backend) -> Option<u32> {
    let (reply, received) = mpsc::sync_channel(1);
    backend.requests.send(Request::ProbeVoiceLeases(reply)).unwrap();
    received.recv_timeout(Duration::from_secs(5)).unwrap().map(|(pid, ..)| pid)
}

#[test]
fn superseded_carry_apply_receipt_preserves_actor_owner() {
    superseded_carry_receipt("superseded_carry_apply_receipt_preserves_actor_owner", "carry-apply");
}

#[test]
fn superseded_carry_cancel_receipt_preserves_actor_owner() {
    superseded_carry_receipt("superseded_carry_cancel_receipt_preserves_actor_owner", "carry-cancel");
}

fn superseded_carry_receipt(name: &str, command: &str) {
    let Some(root) = isolated(name) else { return; };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let log = root.join("commands");
    let waiting = actor_socket_gate(&root);
    let mut child = fixture_connection_mode(&backend, Some(&log), &format!("held-{command}"));
    child.command("status").unwrap();
    let pid = child.helper.id().unwrap();
    let (ack, installed) = mpsc::sync_channel(1);
    backend.requests.send(Request::InstallTestConnection(child, ack)).unwrap();
    installed.recv_timeout(Duration::from_secs(5)).unwrap();
    let plan = crate::carry_line::Plan::capture(Default::default(), &[], None, 600., true).unwrap();
    backend.carry(1, 1, plan).unwrap();

    // The fixture received the exact command and is withholding its reply.
    let gate = waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(fs::read_to_string(&log).unwrap().lines().any(|line| line == command));
    backend.epoch.store(2, Ordering::Release);
    let error = actor_event(&backend, |event| match event {
        Event::Carry(1, 1, Err(message)) => Some(message),
        Event::CarryTransportFailed(1, 1, message) | Event::CarryCommittedFailed(1, 1, _, message) => {
            panic!("Cancelled {command} became a transport fault: {message}")
        }
        _ => None,
    });
    assert_eq!(error, ReadCancelled.to_string());
    assert_eq!(actor_owner_pid(&backend), Some(pid), "the actor retired the healthy Carry helper");
    drop(gate);
}

#[test]
fn periodic_poll_omission_recovers_without_retiring_playback() {
    let Some(root) = isolated("periodic_poll_omission_recovers_without_retiring_playback") else { return; };
    for mode in ["poll-omission", "poll-backwards"] {
        let log = root.join(mode);
        let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(449), None);
        let backend = Backend::new(cx.text_system().clone());
        backend.epoch.store(1, Ordering::Release);
        let mut child = fixture_connection_mode(&backend, Some(&log), mode);
        child.project_dir = Some(root.clone());
        let initial = child.poll_status().unwrap();
        assert!(initial.playing);
        assert_eq!(initial.waveform_peaks, vec![vec![0.25]]);
        let pid = child.helper.id().unwrap();
        let (ack, installed) = mpsc::sync_channel(1);
        backend.requests.send(Request::InstallTestConnection(child, ack)).unwrap();
        installed.recv_timeout(Duration::from_secs(5)).unwrap();

        if mode == "poll-backwards" {
            let error = actor_event(&backend, |event| match event {
                Event::TransportFailed(1, message) => Some(message),
                _ => None,
            });
            assert_eq!(error, "Stale native lane-set status");
            assert_eq!(actor_owner_pid(&backend), None);
            assert!(!fs::read_to_string(&log).unwrap().lines().any(|line| line == "status"));
            continue;
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        let recovered = loop {
            let mut reported = None;
            for event in backend.drain() {
                match event {
                    Event::TransportFailed(1, message) => {
                        assert_eq!(actor_owner_pid(&backend), None);
                        panic!("Compact visualization omission retired playback: {message}");
                    }
                    Event::Status(1, status) if status.graph_generation == 2 => reported = Some(status),
                    _ => {}
                }
            }
            if let Some(status) = reported { break status; }
            assert!(Instant::now() < deadline, "Missing recovered periodic status");
            thread::sleep(Duration::from_millis(2));
        };
        assert!(recovered.playing);
        assert_eq!(recovered.position, 42.);
        assert_eq!(recovered.graph_snapshot.unwrap().generation, 2);
        assert_eq!(recovered.waveform_peaks, vec![vec![0.75]]);
        assert_eq!(actor_owner_pid(&backend), Some(pid));
        assert_eq!(fs::read_to_string(&log).unwrap().lines().take(3).collect::<Vec<_>>(),
            ["status-poll 0 0 0", "status-poll 19 1 1", "status"]);
    }
}

#[test]
fn unload_waits_for_its_own_answer() {
    let Some(_root)=isolated("unload_waits_for_its_own_answer") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(449),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"unload-stale");
    for asked in 1..=2 {
        child.unload_project(1).unwrap();
        assert_eq!(child.ownership["unloadAnswer"],asked,"an older reply was taken as the unload receipt");
        assert!(matches!(child.replies.try_recv(),Err(mpsc::TryRecvError::Empty)),"the unload left a reply for the next command");
    }
}

#[test]
fn rename_a_playing_song_adopts_idle_revisions() {
    let Some(root) = isolated("rename_a_playing_song_adopts_idle_revisions") else { return; };
    let root = root.canonicalize().unwrap();
    let dir = root.join("Song");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("project.json"), br#"{"version":2,"name":"Song","settings":{}}"#).unwrap();
    let (_, hash) = crate::project_store::read(&dir, "project.json").unwrap();
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(449), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let mut child = fixture_connection_mode(&backend, None, "unload-revisions");
    child.project_dir = Some(dir.clone());
    let playing = child.command("status").unwrap();
    assert!(playing.playing);
    assert_eq!((playing.graph_generation, child.lane_revision, child.carry_revision), (4, 2, 2));
    let pid = child.helper.id().unwrap();
    let (ack, installed) = mpsc::sync_channel(1);
    backend.requests.send(Request::InstallTestConnection(child, ack)).unwrap();
    installed.recv_timeout(Duration::from_secs(5)).unwrap();

    let epoch = backend.rename(dir, hash, "Renamed".into(), None).unwrap();
    actor_event(&backend, |event| match event {
        Event::Renamed(e, dir, warning, _) if e == epoch => {
            assert!(warning.is_none(), "rename failed: {warning:?}");
            assert_eq!(dir, root.join("Renamed").canonicalize().unwrap());
            Some(())
        }
        Event::TransportFailed(e, message) if e == epoch => panic!("{message}"),
        _ => None,
    });
    backend.control(epoch, "status".into()).unwrap();
    actor_barrier(&backend);
    let (reported_epoch, idle) = backend.drain().into_iter().find_map(|event| match event {
        Event::TransportFailed(e, message) if e == epoch => panic!("{message}"),
        Event::Status(e, status) => Some((e, status)),
        _ => None,
    }).expect("missing idle status");
    assert_eq!(reported_epoch, epoch);
    assert!(idle.training_only && idle.lane_ids.is_empty());
    assert_eq!((idle.graph_generation, idle.lane_revision, idle.carry_revision), (0, 1, 1));
    assert_eq!(actor_owner_pid(&backend), Some(pid));

    backend.control(epoch, "status-stale".into()).unwrap();
    let error = actor_event(&backend, |event| match event {
        Event::TransportFailed(e, message) if e == epoch => Some(message),
        _ => None,
    });
    assert_eq!(error, "Stale native lane-set status");
    assert_eq!(actor_owner_pid(&backend), None);
}

#[test]
fn loaded_delete_continues_after_unload_disconnect_and_reaps_connection() {
    loaded_delete_case("loaded_delete_continues_after_unload_disconnect_and_reaps_connection","unload-disconnect");
}
#[test]
fn loaded_delete_does_not_take_an_older_reply_as_the_unload_receipt() {
    loaded_delete_case("loaded_delete_does_not_take_an_older_reply_as_the_unload_receipt","unload-stale-disconnect");
}
fn loaded_delete_case(name:&str,mode:&str) {
    let Some(root)=isolated(name) else{return;};
    let library=root.join("library");let dir=library.join("Delete me");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("project.json"),br#"{"version":2,"name":"Delete me","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let spare=library.join("Keep me");fs::create_dir_all(&spare).unwrap();
    fs::write(spare.join("project.json"),br#"{"version":2,"name":"Keep me","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let target=crate::project_delete::inspect(&library,&dir).unwrap();
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(448),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let child=fixture_connection_mode(&backend,None,mode);
    let (ack,ready)=mpsc::sync_channel(1);
    backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();
    ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let (epoch,_)=backend.delete(target,91,true).unwrap();
    let deadline=Instant::now()+Duration::from_secs(5);
    loop {
        if let Some(result)=backend.drain().into_iter().find_map(|event|match event {
            Event::Deleted(91,e,true,result) if e==epoch=>Some(result),_=>None
        }) {result.unwrap();break;}
        assert!(Instant::now()<deadline,"Delete did not continue after unload failed");
        thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(backend.provider_retired.load(Ordering::Acquire),0);
    assert!(!dir.exists());
}

#[cfg(unix)]
#[test]
fn voice_startup_survives_open() {
    use std::os::unix::fs::PermissionsExt;
    use crate::voice::{Request as VoiceRequest, protocol::Command as VoiceCommand};

    let Some(root) = isolated("voice_startup_survives_open") else { return; };
    let helper = root.join("audio-helper");
    let provider = crate::audio_devices::Provider::platform_default().as_str();
    let script = r#"#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
(root / 'pid').write_text(str(os.getpid()))
print(json.dumps(dict(protocol=1, ok=True, loadId=0, graphGeneration=0,
    provider='PLATFORM_PROVIDER', backendProvider='fake', fixture=True, voice=1,
    captureArmed=False, monitorActive=False, takeActive=False,
    captureGeneration=0, monitorGeneration=0,
    trainingOnly=True, playing=False, laneIds=[], cueGeneration=0,
    cueStartHostNs='0', cueEndHostNs='0', cueNowHostNs='0', cueActive=False,
    cueOutputLatencyMs=0, cueNotes=[])), flush=True)
for line in sys.stdin:
    if line.strip() == 'quit':
        break
    (root / 'unexpected-command').write_text(line)
"#;
    fs::write(&helper, script.replace("PLATFORM_PROVIDER", provider)).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    let song = root.join("song");
    fs::create_dir(&song).unwrap();
    fs::write(song.join("project.json"), br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();

    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    let (starting, release_start) = backend.requests.jobs.hooks.hold("voice-start", false);
    let (_adopting, _release_adopt) = backend.requests.jobs.hooks.hold("open-adopt", true);
    let stale = backend.voice(VoiceRequest::Native(VoiceCommand::Inputs)).unwrap();
    starting.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(backend.open(song).unwrap(), 1);
    release_start.send(()).unwrap();
    let message = stale.recv_timeout(Duration::from_secs(5)).unwrap().err().expect("superseded voice request succeeded");
    assert_eq!(message, ReadCancelled.to_string());

    let (reply, received) = mpsc::sync_channel(1);
    backend.requests.send(Request::ProbeVoiceLeases(reply)).unwrap();
    let owner = received.recv_timeout(Duration::from_secs(5)).unwrap().expect("Open lost the helper started for voice");
    let pid: u32 = fs::read_to_string(root.join("pid")).unwrap().parse().unwrap();
    assert_eq!(owner, (pid, 0, 0, false));
    assert!(!root.join("unexpected-command").exists(), "a superseded voice command reached the helper");
    drop(backend);
}

#[cfg(unix)]
fn install_startup_fixture(root: &Path) -> Receiver<std::net::TcpStream> {
    use std::os::unix::fs::PermissionsExt;

    let waiting = actor_socket_gate(root);
    let script = r#"#!/usr/bin/env python3
import json, os, socket, sys
from pathlib import Path
root = Path(__file__).parent
launches = root / 'launches'
first = not launches.exists()
with launches.open('a') as log:
    print(os.getpid(), file=log)
if first:
    with socket.create_connection(('127.0.0.1', int((root / 'actor-port').read_text())), timeout=5) as gate:
        gate.recv(1)
status = dict(protocol=1, ok=True, loadId=0, graphGeneration=0, state=0,
    provider='PLATFORM_PROVIDER', backendProvider='fake', fixture=True, voice=1,
    captureArmed=False, monitorActive=False, takeActive=False, captureGeneration=0, monitorGeneration=0,
    trainingOnly=True, playing=False, laneIds=[], cueGeneration=0, cueStartHostNs='0',
    cueEndHostNs='0', cueNowHostNs='0', cueActive=False, cueOutputLatencyMs=0, cueNotes=[])
print(json.dumps(status), flush=True)
for line in sys.stdin:
    command = line.strip()
    with (root / 'commands').open('a') as log:
        print(command, file=log)
    if command == 'quit':
        break
    if command.startswith('project-begin '):
        status.update(loadId=int(command.split()[1]))
    if command == 'project-apply':
        status.update(trainingOnly=False, emptyProject=True, laneSetRevision=1,
            lanes=[], laneDurations=[], peaks=[], physicalOutputReleased=True,
            cleanupProof=dict(neverClaimed=True, generation=0, physicalOwnershipRetained=False,
                retainedBytes=0, parkedLaneBytes=0, quarantineBytes=0, quarantinePoisoned=False))
    reply = dict(status, voiceCommand='inputs', devices=[]) if command == 'inputs' else status
    if command.startswith('buffers-'):
        reply = dict(status, voiceCommand=command.split()[0])
    if command == 'buffers-apply':
        # The device takes its buffer size from the first process and refuses it afterwards.
        reply.update(dict(preferences={'mic': 128}) if first else dict(ok=False, reason='buffer-refused'))
    print(json.dumps(reply), flush=True)
"#;
    let helper = root.join("audio-helper");
    let provider = crate::audio_devices::Provider::platform_default().as_str();
    fs::write(&helper, script.replace("PLATFORM_PROVIDER", provider)).unwrap();
    fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
    waiting
}

#[cfg(unix)]
#[test]
fn cold_open_reuses_starting_helper() {
    let Some(root) = isolated("cold_open_reuses_starting_helper") else { return; };
    let waiting = install_startup_fixture(&root);
    let first = root.join("first");
    let second = root.join("second");
    for (dir, name) in [(&first, "First"), (&second, "Second")] {
        fs::create_dir(dir).unwrap();
        fs::write(dir.join("project.json"), serde_json::json!({
            "version": 2, "name": name, "settings": {"nativeEmptyTracks": true, "custom": []}
        }).to_string()).unwrap();
    }
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    assert_eq!(backend.open(first).unwrap(), 1);
    let gate = waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    let pid: u32 = fs::read_to_string(root.join("launches")).unwrap().trim().parse().unwrap();

    assert_eq!(backend.open(second).unwrap(), 2);
    drop(gate);
    let loaded = actor_event(&backend, |event| match event {
        Event::Opened(2, project, _, _) => Some(project),
        Event::Opened(1, ..) => panic!("the first song was loaded after the second Open"),
        Event::Error(2, message, _) => panic!("the second Open failed: {message}"),
        _ => None,
    });
    assert_eq!(loaded.name, "Second");
    assert_eq!(actor_owner_pid(&backend), Some(pid), "the second song replaced the starting PID");
    assert_eq!(fs::read_to_string(root.join("launches")).unwrap().lines().count(), 1);
    let commands = fs::read_to_string(root.join("commands")).unwrap();
    assert!(!commands.lines().any(|line| line.starts_with("project-begin 1 ")));
    assert!(commands.lines().any(|line| line.starts_with("project-begin 2 ")));
}

#[cfg(unix)]
#[test]
fn refused_buffer_size_does_not_keep_a_song_from_opening() {
    use crate::voice::{Notice, Request as VoiceRequest, protocol::Command as VoiceCommand};

    let Some(root) = isolated("refused_buffer_size_does_not_keep_a_song_from_opening") else { return; };
    let waiting = install_startup_fixture(&root);
    let song = root.join("song");
    fs::create_dir(&song).unwrap();
    fs::write(song.join("project.json"), br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    let send = |command| backend.voice(VoiceRequest::Native(command)).unwrap();
    let begin = send(VoiceCommand::BuffersBegin(1));
    drop(waiting.recv_timeout(Duration::from_secs(5)).unwrap());
    begin.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    for command in [VoiceCommand::BuffersAdd { uid: "mic".into(), frames: 128 }, VoiceCommand::BuffersApply] {
        send(command).recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    }
    let first = actor_owner_pid(&backend).unwrap();
    assert!(Command::new("kill").arg(first.to_string()).status().unwrap().success());
    let deadline = Instant::now() + Duration::from_secs(5);
    while actor_owner_pid(&backend) == Some(first) {
        assert!(Instant::now() < deadline, "the ended helper kept its place");
        thread::sleep(Duration::from_millis(5));
    }

    let epoch = backend.open(song).unwrap();
    let mut refusals = 0;
    actor_event(&backend, |event| match event {
        Event::Voice(Notice::Failed(_)) => { refusals += 1; None }
        Event::Opened(opened, ..) if opened == epoch => Some(()),
        Event::Error(_, message, _) => panic!("the song did not open: {message}"),
        _ => None,
    });
    let second = actor_owner_pid(&backend).expect("no helper after opening");
    assert_ne!(second, first);
    refusals += backend.drain().into_iter().filter(|event| matches!(event, Event::Voice(Notice::Failed(_)))).count();
    assert_eq!(refusals, 1, "the refusal is told once per helper");
    let commands = fs::read_to_string(root.join("commands")).unwrap();
    assert_eq!(commands.lines().filter(|line| *line == "buffers-apply").count(), 2);
}

#[cfg(unix)]
#[test]
fn failed_open_reanchors_idle_voice_helper() {
    use crate::voice::{Request as VoiceRequest, Response as VoiceResponse, protocol::Command as VoiceCommand};

    let Some(root) = isolated("failed_open_reanchors_idle_voice_helper") else { return; };
    let waiting = install_startup_fixture(&root);
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(467), None);
    let backend = Backend::new(cx.text_system().clone());
    let stale = backend.voice(VoiceRequest::Native(VoiceCommand::Inputs)).unwrap();
    let gate = waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    let pid: u32 = fs::read_to_string(root.join("launches")).unwrap().trim().parse().unwrap();
    assert_eq!(backend.open(root.join("missing")).unwrap(), 1);
    drop(gate);
    assert!(matches!(stale.recv_timeout(Duration::from_secs(5)).unwrap(),
        Err(message) if message == ReadCancelled.to_string()));
    actor_event(&backend, |event| match event {
        Event::Error(1, _, Severity::Fatal) => Some(()),
        Event::Opened(1, ..) => panic!("the missing song opened"),
        _ => None,
    });

    let next = backend.voice(VoiceRequest::Native(VoiceCommand::Inputs)).unwrap();
    let response = next.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();
    assert!(matches!(response, VoiceResponse::Native(packet) if packet["voiceCommand"] == "inputs" && packet["loadId"] == 0));
    assert_eq!(actor_owner_pid(&backend), Some(pid));
    assert_eq!(fs::read_to_string(root.join("launches")).unwrap().lines().count(), 1);
    assert_eq!(fs::read_to_string(root.join("commands")).unwrap().lines().filter(|line| *line == "inputs").count(), 1);
}

#[test]
fn voice_project_cleanup_failure_retains_pid_and_both_generations() {
    let Some(root)=isolated("voice_project_cleanup_failure_retains_pid_and_both_generations") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(461),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"voice");child.command("status").unwrap();
    let pid=child.helper.id().unwrap();
    let dir=root.join("song");fs::create_dir(&dir).unwrap();
    fs::write(dir.join("project.json"),br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let project=read_project(&dir).unwrap();
    backend.epoch.store(2,Ordering::Release);
    let error=child.load_project(&project,2,None).unwrap_err();assert!(error.is::<ProjectLoadRefused>());
    let mut connection=Some(child);retire_failed_connection(&mut connection,&error);
    let error=connection.as_mut().expect("project failure retired voice").unload_project(2).unwrap_err();retire_failed_connection(&mut connection,&error);
    let child=connection.as_mut().expect("project failure retired voice");
    assert_eq!(child.helper.id().unwrap(),pid);assert_eq!(child.voice.capture_generation,17);assert_eq!(child.voice.monitor_generation,29);
    assert!(matches!(transport_failure_event(2,&error,None),Event::TransportFailed(2,_)));
    child.command("status").unwrap();retire_connection(&mut connection);
}
#[test]
fn voice_failed_output_route_keeps_actor_helper_and_lease_generations() {
    let Some(_root)=isolated("voice_failed_output_route_keeps_actor_helper_and_lease_generations") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(462),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"voice-route");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    // Windows output IDs carry their provider; without it the request is refused before it reaches the helper.
    backend.output(if cfg!(windows) {"wasapi:missing-output"} else {"missing-output"}.into()).unwrap();
    let deadline=Instant::now()+Duration::from_secs(5);let mut failed=false;
    while !failed {failed=backend.drain().into_iter().any(|e|matches!(e,Event::TransportFailed(..)));assert!(Instant::now()<deadline);thread::sleep(Duration::from_millis(2));}
    let (reply,received)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(reply)).unwrap();
    let probe=received.recv_timeout(Duration::from_secs(5)).unwrap().unwrap();assert_eq!(probe,(pid,17,29,false));
    // The real reader validates each fresh voice status. Their generations are
    // additionally checked directly in the shared policy test below.
    assert_eq!(backend.provider_retired.load(Ordering::Acquire),1);
}
#[test]
fn voice_recovery_transfer_and_provider_change_refuse_until_all_leases_stop() {
    let Some(_root)=isolated("voice_recovery_transfer_and_provider_change_refuse_until_all_leases_stop") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(463),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"voice-take");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let mut connection=Some(child);
    for reason in [ConnectionEnd::CommandFailure,ConnectionEnd::RecoveryTransfer,ConnectionEnd::ProviderChange] {
        assert!(take_connection(&mut connection,reason).err().unwrap().is::<provider_control::VoiceActive>());
        let retained=connection.as_ref().unwrap();assert_eq!(retained.helper.id().unwrap(),pid);
        assert_eq!(retained.voice.capture_generation,17);assert_eq!(retained.voice.monitor_generation,29);assert_eq!(retained.voice.take_generation,Some(17));
    }
    let error=provider_control::require_voice_idle(true).unwrap_err();assert!(error.is::<provider_control::VoiceActive>());
    provider_control::require_voice_idle(false).unwrap();
    // App quit/forced replacement boundary finishes under the old song before
    // the helper is released. Latest/UI cancellation cannot skip this receipt.
    backend.epoch.store(2,Ordering::Release);
    let child=take_connection(&mut connection,ConnectionEnd::Quit).unwrap().unwrap();
    assert!(child.voice.take_generation.is_none());assert_eq!(child.voice.finished_take.as_ref().unwrap()["lastTake"]["path"],"/old-song/old-song.wav");
    child.retire();assert_eq!(backend.provider_retired.load(Ordering::Acquire),0);
}

#[test]
fn voice_actor_recovery_take_preserves_live_helper_and_both_generations() {
    let Some(root)=isolated("voice_actor_recovery_take_preserves_live_helper_and_both_generations") else{return;};
    let dir=root.join("song");fs::create_dir(&dir).unwrap();
    fs::write(dir.join("project.json"),br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let mut request=recovery_request(read_project(&dir).unwrap());request.replace=true;
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(464),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"voice-take");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.requests.send(Request::AdoptRecovery(1,15,request,String::new(),None,true,None)).unwrap();
    let deadline=Instant::now()+Duration::from_secs(5);
    loop {
        if let Some(error)=backend.drain().into_iter().find_map(|e|match e {Event::OutputRecovered(1,15,_,Err(e))=>Some(e),_=>None}) {assert_eq!(error,provider_control::VoiceActive.to_string());assert!(!error.contains("voice-active"));break;}
        assert!(Instant::now()<deadline);thread::sleep(Duration::from_millis(2));
    }
    let (reply,received)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(reply)).unwrap();
    assert_eq!(received.recv_timeout(Duration::from_secs(5)).unwrap(),Some((pid,17,29,true)));
    backend.requests.send(Request::Provider(18,0,1,0,crate::audio_devices::Provider::platform_default())).unwrap();
    let deadline=Instant::now()+Duration::from_secs(5);
    loop {
        if let Some(snapshot)=backend.drain().into_iter().find_map(|e|match e {Event::Provider(s) if s.request==18=>Some(s),_=>None}) {
            assert_eq!(snapshot.error.as_deref(),Some(provider_control::VoiceActive.to_string().as_str()));
            assert!(!snapshot.error.unwrap().contains("voice-active"));assert!(!snapshot.can_change);break;
        }
        assert!(Instant::now()<deadline);thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn voice_actor_failed_begin_and_cleanup_publish_route_failure() {
    let Some(root)=isolated("voice_actor_failed_begin_and_cleanup_publish_route_failure") else{return;};
    let dir=root.join("song");fs::create_dir(&dir).unwrap();
    fs::write(dir.join("project.json"),br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let project=read_project(&dir).unwrap();
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(465),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let mut child=fixture_connection_mode(&backend,None,"voice");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.epoch.store(2,Ordering::Release);
    backend.requests.transport.send(Request::AdoptOpen(jobs::Open{admission:None,epoch:2,path:project.dir.clone(),confirmed:None,project,met_commands:vec![],manifest:None,pending:None})).unwrap();
    let deadline=Instant::now()+Duration::from_secs(5);
    loop {
        if backend.drain().into_iter().any(|e|matches!(e,Event::TransportFailed(2,_))) {break;}
        assert!(Instant::now()<deadline);thread::sleep(Duration::from_millis(2));
    }
    let (reply,received)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(reply)).unwrap();
    assert_eq!(received.recv_timeout(Duration::from_secs(5)).unwrap(),Some((pid,17,29,false)));
}


// Run the actual actor sites whose operation-specific errors erase anyhow's
// EOF/BrokenPipe type. Stale voice flags must not retain an exited endpoint.
#[test]
fn voice_actor_dead_helper_is_reaped_after_each_project_command() {
    let Some(root)=isolated("voice_actor_dead_helper_is_reaped_after_each_project_command") else{return;};
    let dir=root.join("song");fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("project.json"),br#"{"version":2,"name":"Song","settings":{"nativeEmptyTracks":true,"custom":[]}}"#).unwrap();
    let project=read_project(&dir).unwrap();
    for (index,operation) in ["rate","region","lanes","output","restore","recovery","broken-pipe"].into_iter().enumerate() {
        let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(470+index as u64),None);
        let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
        let mode=if operation=="broken-pipe" {"voice-broken-pipe".to_owned()}else{format!("voice-eof-{operation}")};
        let log=root.join(format!("{operation}.log"));
        let mut child=fixture_connection_mode(&backend,Some(&log),&mode);
        child.command("status").unwrap();child.project_dir=Some(project.dir.clone());
        if operation=="broken-pipe" {child.command("test-close-input").unwrap();}
        let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
        let request=match operation {
            "rate"|"broken-pipe"=>Request::Rate(1,1,1.1,0),
            "region"=>Request::Region(1,1,crate::region_gesture::Target {selection:Some((1.,4.)),looping:false},600.),
            "lanes"=>Request::AdoptLanes(jobs::Lanes {epoch:1,serial:1,candidate:project.clone(),additions:vec![],intent:Arc::new(AtomicU64::new(1)),previous:vec![],stamps:vec![],refused:None}),
            "output"=>Request::Output(String::new()),
            "restore"=>Request::RestoreSeek(1,7.),
            "recovery"=>{let mut request=recovery_request(project.clone());request.replace=false;Request::AdoptRecovery(1,1,request,String::new(),None,true,None)},
            _=>unreachable!(),
        };
        backend.requests.send(request).unwrap();actor_barrier(&backend);
        let (tx,rx)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(tx)).unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(),None,"{operation} retained stale voice leases");
        assert_eq!(backend.provider_retired.load(Ordering::Acquire),0,"{operation} retained the dead process");
        println!("WP2 dead-helper {operation}: reaped, leases cleared");
    }
}

#[test]
fn voice_actor_timeout_quarantines_then_discards_the_late_reply() {
    let Some(root)=isolated("voice_actor_timeout_quarantines_then_discards_the_late_reply") else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(478),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let log=root.join("timeout.log");
    let mut child=fixture_connection_mode(&backend,Some(&log),"voice-timeout");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.requests.send(Request::Region(1,1,crate::region_gesture::Target {selection:Some((1.,4.)),looping:false},600.)).unwrap();
    let deadline=Instant::now()+Duration::from_secs(12);
    loop {
        if backend.drain().into_iter().any(|e|matches!(e,Event::TransportFailed(1,_))) {break;}
        assert!(Instant::now()<deadline,"production 10-second timeout did not fire");thread::sleep(Duration::from_millis(2));
    }
    let (tx,rx)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(tx)).unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(),Some((pid,17,29,false)));
    let commands=fs::read_to_string(&log).unwrap();
    assert_eq!(commands.lines().last(),Some("region 1 4 0"),"a new command was sent into the timed-out stream");
    thread::sleep(Duration::from_millis(200));
    assert!(!backend.drain().into_iter().any(|e|matches!(e,Event::TransportFailed(1,_))),"quarantine repeated TransportFailed");
    fs::write(root.join("timeout.log.release"),b"release").unwrap();
    let deadline=Instant::now()+Duration::from_secs(2);
    loop {
        if let Some((_,status))=backend.telemetry.lock().unwrap().as_ref() {
            assert_ne!(status.position,99.,"late region reply became fresh status");
            if status.position==2. {break;}
        }
        assert!(Instant::now()<deadline,"late reply was not drained before a fresh status");thread::sleep(Duration::from_millis(2));
    }
    assert!(!backend.drain().into_iter().any(|e|matches!(e,Event::HelperExited(..))));
    let (tx,rx)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(tx)).unwrap();
    assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(),Some((pid,17,29,false)));
    println!("WP2 timeout: retained pid {pid}, generations 17/29, late position 99 discarded, fresh position 2");
}


#[test]
fn voice_completed_take_keeps_its_lease_until_finished() {
    let mut leases=VoiceLeases::default();
    let mut receipt=serde_json::json!({"voice":1,"captureArmed":false,"monitorActive":false,"takeActive":false,"takeCompleted":true,"captureGeneration":17,"monitorGeneration":0});
    leases.update(&receipt).unwrap();assert!(leases.active());assert_eq!(leases.take_generation,Some(17));
    receipt["takeCompleted"]=false.into();leases.update(&receipt).unwrap();assert!(!leases.active());
}

#[test]
fn voice_expired_quarantine_drains_an_already_queued_completion() {
    let Some(_root) = isolated("voice_expired_quarantine_drains_an_already_queued_completion") else { return; };
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(482), None);
    let backend = Backend::new(cx.text_system().clone());
    backend.epoch.store(1, Ordering::Release);
    let mut child = fixture_connection_mode(&backend, None, "voice-idle");
    child.write_unfenced("status").unwrap();
    let reply = child.replies.recv_timeout(Duration::from_secs(2)).unwrap();
    let (queued, read) = mpsc::sync_channel(1);
    queued.send(reply).unwrap();
    let pipe = std::mem::replace(&mut child.replies, read);
    let mut quarantine = LateReply::new(1, None);
    quarantine.started -= VOICE_QUARANTINE_LIMIT;
    child.awaiting_late_reply = Some(quarantine);
    let pid = child.helper.id().unwrap();
    let (events, published) = mpsc::channel();
    let mut connection = Some(child);
    assert!(!expire_voice_quarantine(&mut connection, &events, &backend.epoch));
    let mut child = connection.unwrap();
    assert!(child.awaiting_late_reply.is_none());
    assert_eq!(child.helper.id().unwrap(), pid);
    assert!(published.try_recv().is_err());
    child.replies = pipe;
    child.command("status").unwrap();
    child.retire();
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires SINGZ_WP3_NATIVE_AUDIO pointing to the built fake-host-capable helper"]
fn voice_actor_real_helper_runtime() {
    use crate::voice::{
        self, Notice, Request as VoiceRequest, Response, Start,
        placement::{StopNote, Transport},
        protocol::Command as VoiceCommand,
    };

    fn event<T>(backend: &Backend, mut read: impl FnMut(Event) -> Option<T>) -> T {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            for value in backend.drain() {
                if let Event::Voice(Notice::Failed(ref error)) = value { panic!("{error}"); }
                if let Some(result) = read(value) { return result; }
            }
            assert!(Instant::now() < deadline, "Missing real voice actor event");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn voice(backend: &Backend, request: VoiceRequest) -> Response {
        backend.voice(request).unwrap().recv_timeout(Duration::from_secs(6)).unwrap().unwrap()
    }

    fn native(backend: &Backend, command: VoiceCommand) -> Value {
        let Response::Native(value) = voice(backend, VoiceRequest::Native(command)) else { panic!("Missing raw voice reply"); };
        assert_eq!(value["backendProvider"], "fake");
        value
    }

    fn leases(backend: &Backend) -> (u32, u64, u64, bool) {
        let (send, receive) = mpsc::sync_channel(1);
        backend.requests.send(Request::ProbeVoiceLeases(send)).unwrap();
        receive.recv_timeout(Duration::from_secs(2)).unwrap().unwrap()
    }

    fn song(root: &Path, name: &str) -> PathBuf {
        let path = root.join(name);
        fs::create_dir_all(path.join("stems")).unwrap();
        fs::write(path.join("project.json"), br#"{"version":2,"name":"Voice fixture","settings":{}}"#).unwrap();
        // Long enough that a slow machine reaches each seek and pause in time.
        let frames = 48000 * 30u32;
        let mut wav = b"RIFF".to_vec();
        wav.extend_from_slice(&(frames * 2 + 36).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt \x10\0\0\0\x01\0\x01\0");
        wav.extend_from_slice(&48000u32.to_le_bytes());
        wav.extend_from_slice(&96000u32.to_le_bytes());
        wav.extend_from_slice(b"\x02\0\x10\0data");
        wav.extend_from_slice(&(frames * 2).to_le_bytes());
        wav.resize(44 + frames as usize * 2, 0);
        fs::write(path.join("stems/vocals.wav"), wav).unwrap();
        path
    }

    fn sidecars(dir: &Path) -> std::collections::BTreeSet<PathBuf> {
        fs::read_dir(dir).into_iter().flatten().map(|entry| entry.unwrap().path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "json")).collect()
    }

    // Wait for the regular sampler to place the take before testing transport
    // boundaries. Short takes with a missing first point have their own tests.
    fn start(backend: &Backend, takes: &Path) {
        let before = sidecars(takes);
        assert!(matches!(voice(backend, VoiceRequest::Start(Start {
            song_title: "Voice fixture".into(), song_artist: String::new(),
            device_name: "Fake input".into(), channel: 0,
        })), Response::Done));
        thread::sleep(Duration::from_millis(75));
        let deadline = Instant::now() + Duration::from_secs(5);
        while !sidecars(takes).difference(&before).any(|path| fs::read(path).ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .is_some_and(|take| take["anchors"].as_array().is_some_and(|anchors| !anchors.is_empty())))
        {
            assert!(Instant::now() < deadline, "The take was never placed on the song's timeline");
            thread::sleep(Duration::from_millis(5));
        }
    }

    fn play(backend: &Backend, epoch: u64) {
        backend.control(epoch, "play-flat".into()).unwrap();
        event(backend, |event| match event {
            Event::Status(e, status) if e == epoch && status.transport_state == 2 => Some(()),
            _ => None,
        });
    }

    fn finished(backend: &Backend, note: StopNote) {
        let take = event(backend, |event| match event {
            Event::Voice(Notice::Finished(result)) => Some(result),
            _ => None,
        });
        assert_eq!(take.note, Some(note));
        assert_eq!(take.take.value()["status"], "complete", "{}", take.take.value());
        println!("real helper closed take on {}", note.as_str());
    }

    let Some(root) = isolated("voice_actor_real_helper_runtime") else { return; };
    assert!(voice_runtime::real_test_helper().unwrap().is_file());
    let root = root.canonicalize().unwrap();
    let a = song(&root, "song-a");
    let b = song(&root, "song-b");
    let id = |path: &Path| voice::song_id::stable_song_id(path.to_str().unwrap(), path.to_str());
    let store = voice::store::Store::new(&root).unwrap();
    let takes_a = store.root().join(id(&a));
    let takes_b = store.root().join(id(&b));
    let cx = gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(491), None);
    let backend = Backend::new(cx.text_system().clone());

    // Real prepared graph, real capture, and deliberately no playing timeline.
    // The writer is capable of opening here, so no WAV is a readiness result.
    let local_epoch = Arc::new(AtomicU64::new(1));
    let project = read_project(&a).unwrap();
    let (mut child, prepared) = Connection::open(
        Some(&project), StartupEpoch::Project(1), local_epoch, backend.alive.clone(), backend.copy_handoff.clone(), "",
        crate::audio_devices::Provider::platform_default(), backend.provider_retired.clone(), None,
    ).unwrap();
    let (send, _notice) = mpsc::channel();
    let mut local_voice = voice_runtime::Session::default();
    let Response::Armed(generation) = local_voice.request(&mut child, &send, VoiceRequest::Arm {
        uid: String::new(), channel: 0,
    }).unwrap() else { panic!("No capture"); };
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let capture = child.raw_command_for("capture-stats", Duration::from_secs(2)).unwrap();
        if crate::voice::protocol::counter(&capture, "lastSampleHostNs").unwrap() > 0 { break; }
        assert!(Instant::now() < deadline, "Fake input did not publish capture samples");
        thread::sleep(Duration::from_millis(5));
    }
    let take_request = voice::StartRequest {
        song_id: id(&a), song_title: "Voice fixture".into(), song_artist: String::new(),
        device_name: "Fake input".into(), channel: 0, tempo: 1., transpose_semitones: 0.,
        playback_generation: prepared["graphGeneration"].as_u64().unwrap(),
        transport: Transport { state: "playing".into(), seek_count: 0, loop_count: 0 },
        monitoring: false,
    };
    let mut probes = 0;
    let error = child.with_voice(|service| service.start(take_request, "uncovered", &mut |_| {
        probes += 1;
        assert!(!store.root().join(id(&a)).join("uncovered.wav").exists());
    })).unwrap_err();
    assert_eq!(probes, 80);
    assert_eq!(error.to_string(), "Song timeline is not ready to record");
    assert!(child.voice.take_generation.is_none());
    let dir = store.song_dir(&id(&a), true).unwrap();
    let bypass = VoiceCommand::TakeStart { generation, take_id: "control".into(), dir };
    assert_eq!(child.raw_command_for(&bypass.line().unwrap(), Duration::from_secs(2)).unwrap()["ok"], true);
    assert!(store.root().join(id(&a)).join("control.wav").exists(), "readiness negative control did not open the writer");
    assert_eq!(child.raw_command_for(&format!("take-cancel {generation}"), Duration::from_secs(2)).unwrap()["ok"], true);
    child.retire();
    println!("real timeline misses exhausted all 80 probes without a writer; direct native start opened it");

    let uid = "singz:fake-duplex";
    assert_eq!(native(&backend, VoiceCommand::BuffersBegin(1))["ok"], true);
    assert_eq!(native(&backend, VoiceCommand::BuffersAdd { uid: uid.into(), frames: 128 })["ok"], true);
    assert_eq!(native(&backend, VoiceCommand::BuffersApply)["preferences"][uid], 128);
    let Response::Armed(held) = voice(&backend, VoiceRequest::Arm { uid: String::new(), channel: 0 })
        else { panic!("No capture"); };
    let pid = leases(&backend).0;
    assert_eq!(leases(&backend).1, held);
    let closed = |backend: &Backend, what: &str| {
        let deadline = Instant::now() + Duration::from_secs(5);
        while leases(backend).1 != 0 {
            assert!(Instant::now() < deadline, "{what} left the microphone open");
            thread::sleep(Duration::from_millis(5));
        }
    };
    // Refused before the service sees it: the strip shows off, so the held input must close.
    let stale = backend.voice_in_epoch(backend.current_epoch() + 1, VoiceRequest::Arm { uid: String::new(), channel: 0 });
    assert!(stale.unwrap().recv_timeout(Duration::from_secs(6)).unwrap().is_err());
    closed(&backend, "A refused arm");
    // Held while a song opens, then dropped because another song replaces it.
    assert!(matches!(voice(&backend, VoiceRequest::Arm { uid: String::new(), channel: 0 }), Response::Armed(_)));
    backend.open(a.clone()).unwrap();
    let held = backend.voice(VoiceRequest::Arm { uid: String::new(), channel: 0 }).unwrap();
    // Requests are answered in order, so after this probe the arm is waiting for that song.
    leases(&backend);
    assert!(held.try_recv().is_err(), "The arm was not held");
    let replaced = backend.open(b.clone()).unwrap();
    assert!(held.recv_timeout(Duration::from_secs(6)).unwrap().is_err());
    event(&backend, |value| matches!(value, Event::Opened(e, ..) if e == replaced).then_some(()));
    closed(&backend, "A superseded arm");
    let Response::Armed(arm) = voice(&backend, VoiceRequest::Arm { uid: String::new(), channel: 0 })
        else { panic!("No capture"); };
    let monitor = voice::next_generation().unwrap();
    assert_eq!(native(&backend, VoiceCommand::MonitorBegin {
        generation: monitor, uid: String::new(), channel: 0, gain_db: -12.,
    })["ok"], true);
    let ea = backend.open(a.clone()).unwrap();
    event(&backend, |value| matches!(value, Event::Opened(e, ..) if e == ea).then_some(()));
    assert_eq!(leases(&backend), (pid, arm, monitor, false));
    play(&backend, ea);
    start(&backend, &takes_a);
    backend.control(ea, "seek 0.6".into()).unwrap();
    finished(&backend, StopNote::Seek);
    start(&backend, &takes_a);
    backend.control(ea, "pause".into()).unwrap();
    finished(&backend, StopNote::Pause);
    backend.control(ea, "seek 27.5".into()).unwrap();
    play(&backend, ea);
    start(&backend, &takes_a);
    finished(&backend, StopNote::SongEnd);

    play(&backend, ea);
    start(&backend, &takes_a);
    let eb = backend.open(b.clone()).unwrap();
    let mut switched_take = false;
    event(&backend, |value| match value {
        Event::Voice(Notice::Finished(result)) => {
            assert_eq!(result.take.song_id(), id(&a));
            assert_eq!(result.take.value()["status"], "complete");
            switched_take = true;
            None
        }
        Event::Opened(e, ..) if e == eb => Some(()),
        _ => None,
    });
    assert!(switched_take, "new song adopted before publishing old song's take");
    assert_eq!(leases(&backend), (pid, arm, monitor, false));

    play(&backend, eb);
    start(&backend, &takes_b);
    let song_b = id(&b);
    let take_dir = store.song_dir(&song_b, false).unwrap();
    let sidecar = fs::read_dir(&take_dir).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|extension| extension == "json")).unwrap();
    let take_id = sidecar.file_stem().unwrap().to_str().unwrap();
    let provisional = fs::read(&sidecar).unwrap();
    let saved_sidecar = sidecar.with_extension("saved");
    fs::rename(&sidecar, &saved_sidecar).unwrap();
    fs::create_dir(&sidecar).unwrap();
    let switched = backend.open(a.clone()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    let (mut failed, mut released) = (false, false);
    'switch: loop {
        for value in backend.drain() {
            match value {
                Event::Voice(Notice::Failed(error)) => {
                    assert_eq!(error, "Could not publish take");
                    failed = true;
                }
                Event::Voice(Notice::Interrupted { song, take }) => {
                    assert_eq!((song.as_str(), take.as_str()), (song_b.as_str(), take_id));
                    released = true;
                }
                Event::Opened(epoch, ..) if epoch == switched => break 'switch,
                Event::TransportFailed(epoch, error) | Event::Error(epoch, error, _) if epoch == switched => {
                    let wav = voice::store::wav_info(&sidecar.with_extension("wav")).unwrap();
                    assert!(wav.header_complete && wav.frames > 0);
                    panic!("Song switch aborted after taking the finish receipt: {error}");
                }
                _ => {}
            }
        }
        assert!(Instant::now() < deadline, "Publication failure blocked the song switch");
        thread::sleep(Duration::from_millis(5));
    }
    assert!(failed && released, "Song switch concealed the failed take publication");
    assert_eq!(leases(&backend), (pid, arm, monitor, false));
    assert_eq!(fs::read(&saved_sidecar).unwrap(), provisional);
    fs::remove_dir(&sidecar).unwrap();
    fs::rename(saved_sidecar, &sidecar).unwrap();
    let wav = voice::store::wav_info(&sidecar.with_extension("wav")).unwrap();
    assert!(wav.header_complete && wav.frames > 0);
    let recovered = store.list(&song_b).unwrap();
    assert_eq!(recovered.len(), 1);
    assert_eq!(recovered[0].status, "recovered");

    let eb = backend.open(b.clone()).unwrap();
    event(&backend, |value| matches!(value, Event::Opened(e, ..) if e == eb).then_some(()));
    play(&backend, eb);
    start(&backend, &takes_b);
    assert!(leases(&backend).3);
    assert_eq!(unsafe { libc::kill(pid as i32, libc::SIGKILL) }, 0);
    let mut lost = false;
    let mut interrupted = None;
    event(&backend, |value| match value {
        Event::Voice(Notice::Interrupted { song, take }) => {
            assert_eq!(song, id(&b));
            interrupted = Some(take);
            None
        }
        Event::Voice(Notice::MonitorLost) => { lost = true; None }
        Event::HelperExited(e, ..) if e == eb => Some(()),
        _ => None,
    });
    assert!(lost, "helper EOF did not turn monitoring off with an error");
    let take = interrupted.expect("EOF did not release its recording");
    let take_path = store.song_dir(&id(&b), false).unwrap().join(format!("{take}.wav"));
    let before = voice::store::wav_info(&take_path).unwrap();
    assert!(before.frames > 0 && !before.header_complete);
    let Response::Recovered(after) = backend.recover_voice_take(id(&b), take).unwrap()
        .recv_timeout(Duration::from_secs(5)).unwrap().unwrap()
        else { panic!("Missing header recovery reply"); };
    assert!(after.header_complete && after.frames == before.frames);
    assert_eq!(store.list(&id(&b)).unwrap()[0].status, "recovered");

    use voice::conform::{Cancellation, ConformAnchor, OneShot, Request as ConformRequest, Runner, Setting};
    let conform_dir = root.join("conform-contract");
    fs::create_dir(&conform_dir).unwrap();
    let conformed = conform_dir.join("conformed.wav");
    let request = ConformRequest {
        anchors: vec![
            ConformAnchor { take_frame: 0, project_frame: 0. },
            ConformAnchor { take_frame: after.frames, project_frame: after.frames as f64 },
        ],
        settings: vec![Setting { take_frame: 0, transpose_semitones: 0. }],
        effects: voice::sidecar::default_effects(),
        output_rate: after.rate,
        song_duration_project_frames: after.frames,
        start_position_sec: 0.,
        user_offset_sec: 0.,
    };
    OneShot { executable: voice_runtime::real_test_helper().unwrap() }
        .run(&take_path, &conformed, &request, &Cancellation::default())
        .expect("Real --conform rejected the Rust-serialized request");
    let rendered = voice::store::wav_info(&conformed).unwrap();
    assert!(rendered.header_complete);
    assert_eq!((rendered.frames, rendered.rate), (after.frames, after.rate));

    // The app recovers the song it has open, which knows whose takes these are.
    let mut open = read_project(&b).unwrap();
    open.voice_song_id = Some(id(&b));
    backend.recover_output(eb, 1, recovery_request(open), String::new()).unwrap();
    let next = event(&backend, |value| match value {
        Event::Voice(Notice::Rearmed(result)) => Some(result.unwrap()),
        Event::OutputRecovered(_, _, _, Err(error)) => panic!("{error}"),
        _ => None,
    });
    let (new_pid, capture, monitor, recording) = leases(&backend);
    assert_ne!(new_pid, pid);
    assert!(next > arm && capture == next && monitor == 0 && !recording);
    assert_eq!(native(&backend, VoiceCommand::MonitorStatus)["running"], false);
    assert_eq!(native(&backend, VoiceCommand::Buffers)["preferences"][uid], 128);
    play(&backend, eb);
    start(&backend, &takes_b);
    drop(backend);
    assert!(store.list(&id(&b)).unwrap().iter().any(|take| take.status == "complete"));
    println!("real helper recovered {} frames after EOF; successor re-armed, monitoring off; quit published the next take", after.frames);
}

#[test]
fn voice_actor_quarantine_expires_and_preserves_a_recoverable_take() {
    quarantine_expiry_case("voice_actor_quarantine_expires_and_preserves_a_recoverable_take",false);
}
#[test]
fn voice_actor_quarantine_finishes_a_take_if_the_helper_answers() {
    quarantine_expiry_case("voice_actor_quarantine_finishes_a_take_if_the_helper_answers",true);
}
fn quarantine_expiry_case(name:&str,answers:bool) {
    let Some(root)=isolated(name) else{return;};
    let cx=gpui_kit::TestAppContext::build(gpui_kit::TestDispatcher::new(480),None);
    let backend=Backend::new(cx.text_system().clone());backend.epoch.store(1,Ordering::Release);
    let log=root.join("wedged.log");
    let mut child=fixture_connection_mode(&backend,Some(&log),"voice-timeout-take");child.command("status").unwrap();let pid=child.helper.id().unwrap();
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(child,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    backend.requests.send(Request::Region(1,1,crate::region_gesture::Target {selection:Some((1.,4.)),looping:false},600.)).unwrap();
    let started=Instant::now();let deadline=started+Duration::from_secs(15);let mut failures=0;let mut replacement=false;let mut release=None;
    let mut timed_out=None;
    while !replacement {
        for event in backend.drain() {match event {
            Event::TransportFailed(1,_)=>{
                failures+=1;timed_out.get_or_insert_with(||started.elapsed());
                if answers&&release.is_none() {
                    let path=root.join("wedged.log.release");release=Some(thread::spawn(move||{thread::sleep(Duration::from_millis(2200));fs::write(path,b"release").unwrap();}));
                }
            },Event::HelperExited(1,..)=>replacement=true,_=>{}
        }}
        assert!(Instant::now()<deadline,"quarantined take owner was never retired; the region command timed out after {timed_out:?}");thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(failures,1,"quarantine must notify only once");assert_eq!(backend.provider_retired.load(Ordering::Acquire),0);
    if let Some(release)=release {release.join().unwrap();}
    let wav=fs::read(root.join("wedged.log.wav")).unwrap();assert_eq!(wav.len(),44+2048);
    assert_eq!(u32::from_le_bytes(wav[40..44].try_into().unwrap()),if answers{2048}else{0});
    if answers {assert!(fs::read_to_string(log).unwrap().lines().any(|c|c=="take-finish 17"));}
    let (tx,rx)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(tx)).unwrap();assert!(rx.recv_timeout(Duration::from_secs(1)).unwrap().is_none());
    // HelperExited requests the existing retained-project recovery path. The
    // actor must admit its successor without one stale-lease failure first.
    let successor=fixture_connection(&backend,None);let next=successor.helper.id().unwrap();assert_ne!(next,pid);
    let (ack,ready)=mpsc::sync_channel(1);backend.requests.send(Request::InstallTestConnection(successor,ack)).unwrap();ready.recv_timeout(Duration::from_secs(5)).unwrap();
    let (tx,rx)=mpsc::sync_channel(1);backend.requests.send(Request::ProbeVoiceLeases(tx)).unwrap();assert_eq!(rx.recv_timeout(Duration::from_secs(1)).unwrap(),Some((next,0,0,false)));
}

#[test]
fn voice_park_refusal_maps_to_a_typed_friendly_error() {
    let value=serde_json::json!({"protocol":1,"ok":false,"errorCode":"voice-active","error":"voice-active"});
    for result in [Status::parse(&value),Status::parse_prepare(&value)] {
        let error=result.unwrap_err();
        assert!(error.is::<voice_runtime::ParkVoiceActive>());
        assert_eq!(error.to_string(), "Release microphone monitoring or recording before parking playback output");
    }
}
