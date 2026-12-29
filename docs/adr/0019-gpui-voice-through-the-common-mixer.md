# ADR 0019: GPUI voice through the common mixer

Status: accepted<br>
Date: 2026-12-15, revised 2026-12-17<br>
Applies to: the native GPUI desktop app (`experiments/gpui-player`) and its helpers.<br>
Builds on: ADR 0009 (capture analysis ownership), 0016 (take as a playback lane),
0017 (monitoring through the common mixer).<br>
Supersedes for GPUI: the duplex monitor kept from ADR 0010 in
`tools/native/gpui-monitor` and the playback park/restore handoff.

Code read at `origin/main` b54f8546 and GPUI 5c310215 (before WP1, which landed as 95a2d3ab).
`main:` cites the former and `gpui:` the latter. `HEAD:` cites 95a2d3ab, the GPUI checkout
after WP1, for behaviour that WP1 landed. The design was not built when it was written; WP1's
figures come from its drivers.

## Owner decisions (2026-12-06, input)

1. Monitoring goes through main's shared mixer and master stage (PR #167, ADR 0017). GPUI's
   private duplex monitor and its park/restore handoff retire.
2. Takes are main's take lanes (PRs #163, #167), including the Windows take-save hardening
   (#176) and the onboarding Record step (#174).
3. macOS first. Other platforms return typed "unsupported" reasons for monitoring and buffer
   size. GPUI's Linux and Windows monitoring is already disabled in its UI
   (`gpui:experiments/gpui-player/src/settings.rs:301-309`), so nothing working is removed.
4. Song downloads are out of scope.

Answers of 2026-12-15 to this record's first draft:

5. One audible take at a time, as main does (decision 6).
6. Electron's takes are copied once by GPUI's existing first-launch Electron import (commit
   `a094db0c`).
7. No gap on project open: the audio helper outlives project opens, so capture and monitoring
   survive opening another song, as in Electron (ADR 0017 decision 9). This is done before
   release, ahead of the voice work.

Answer of 2026-12-17, after WP1's measurements:

8. Helper memory across project switches is judged by live heap, not by exact RSS. Live heap
   bytes and blocks stay exactly constant from switch 3 (after both alternating projects have
   loaded), while RSS rises by a few MiB of allocator-retained pages and then stays flat. The
   NFR row below states the accepted checks.

## Question

Main runs output and capture in one native process and shares monitor audio through an
in-process zCore `AudioHistory`. GPUI splits playback and input into two helper processes. Which
process owns capture, the monitor source, the take writer, pitch analysis and training
recording, and what protocol, storage, budgets and work packages follow?

## Facts read

Main:

- One audio process owns everything. `CaptureOwner` holds the capture input, the
  `PitchAnalysisModule`, the training `CaptureRecording` and the `TakeWriter` together
  (`main:native/electron/capture_addon.cpp:150-169`); all three are fed from the one capture
  delivery sink.
- The monitor is `CommonVoiceMonitor(SharedAudioService&, VoiceMonitorCapture&)` with injected
  owners (`main:native/playback/voice_monitor_client.h`, class `CommonVoiceMonitor`).
  `VoiceMonitorCapture` counts `Arm`, `Take` and `Monitor` users on one backend
  (`main:native/playback/voice_monitor_source.h`, `VoiceCaptureUser`). The capture callback
  publishes to the history and pushes the delivery ring in one call
  (`main:native/playback/voice_monitor_source.cpp:184-195`).
- None of `take_writer.cpp`, `take_conform.{h,cpp}`, `voice_monitor_source.cpp`,
  `voice_monitor_client.cpp` or `record_placement.h` includes N-API (grep: zero matches). The
  N-API-bound parts are `capture_addon.cpp` (285 N-API lines of 1602),
  `voice_monitor_bridge.cpp` and `playback_addon_bridge.cpp`.
- The buffer-size change is an in-process transaction: the service calls `pauseInput` and
  `resumeInput` hooks on the capture owner around the reopen, and an active take defers it
  (`main:native/electron/capture_addon.cpp:599-663`).
- Real-time policy is enforced per callback leaf by the `singz_check_service_master_realtime`,
  `singz_check_voice_monitor_source_realtime` and `singz_check_voice_monitor_client_realtime`
  targets (`main:CMakeLists.txt:307-373`) and their ctest twins, each with a negative control
  (`main:CMakeLists.txt:530-565, 901-1108, 1229-1236`).
- The take store, readiness loop, placement and sidecar are TypeScript in the Electron main
  process (`main:src/main/voice-takes.ts`, `main:src/main/voice-takes-ipc.ts:91-145`). Capture
  generations are seeded from wall-clock time and only increase
  (`main:src/main/voice-takes-ipc.ts:13`).
- Takes are `<userData>/voice-takes/<songId>/<takeId>.wav` plus a v1 JSON sidecar
  (`main:src/main/voice-takes.ts:237, 304-311`; `main:src/shared/voice-take.ts:70-107`).
  `songId` is an FNV-1a hash of the normalized project directory path
  (`main:src/renderer/src/audio/voice-song-id.ts:8-27`). The conform cache is
  `<songId>/.conform/` (`main:src/main/voice-take-conform.ts:153`).
- Every take is kept, but **one take is audible at a time**: it is conformed and streamed as the
  single transient lane `voice:take`; selecting another take swaps it in
  (`main:src/shared/voice-take.ts:342`; `main:src/renderer/src/audio/voice-take.ts:202-205,
  1263-1280`).
- Monitoring is macOS-only by a compile-time gate that returns reason `platform`
  (`main:native/electron/voice_monitor_bridge.cpp:23-49`). Buffer size returns
  `unsupported-platform` unless the provider is `coreaudio`
  (`main:native/electron/capture_addon.cpp:603, 661`). Take capture has no platform gate.

GPUI:

- `singz-gpui-audio` links `SingZ::native_playback_session` and owns its own
  `SharedAudioService` instance, not the process singleton (`gpui:CMakeLists.txt:618-625`;
  `gpui:tools/native/singz-gpui-audio.cpp:696`, `:748` at `HEAD:`). It does not link the monitor
  source or client. Its `master` command and `SINGZ_MUTE` set the in-graph song and reference
  gain (same file, `:624, 1346, 1571`); the helper never calls the service's `setMasterGain`.
- The session writes master to a service only when `serviceOwnsMasterGain` is set
  (`main:native/playback/native_playback_session.cpp:7379-7380, 8407-8408`), and it then
  addresses the service through `sharedAudioService()`, the process singleton built by the
  default constructor (`main:native/playback/shared_audio_service.cpp:1015-1020`). That singleton
  is a different object from the instance the helper builds from its provider. Only
  `main:native/electron/playback_addon_bridge.cpp:1321` sets the flag, and GPUI never does, so
  GPUI's master stays the in-graph gain. A monitor added to the helper's service today would
  bypass GPUI's master volume and test mute.
- `singz-gpui-input` has two exclusive modes: `AudioInput` with CREPE analysis and training
  recording, or the duplex `AudioMonitorSession`
  (`gpui:tools/native/singz-gpui-input.cpp:89-107`; `gpui:CMakeLists.txt:629-678`). Only this
  helper carries the microphone permission code and usage string (`gpui:CMakeLists.txt:671-677`;
  `gpui:tools/native/gpui-input-info.plist`).
- Both helpers speak a synchronous line protocol, one command and one JSON reply: the playback
  helper's command loop is `HEAD:tools/native/singz-gpui-audio.cpp:1057-1073` and the input
  helper's is `gpui:tools/native/singz-gpui-input.cpp:111`. The playback helper fences with
  `generation` and `cueGeneration`, and its `lanes-begin/add/apply` transaction replaces the
  lane set in process (`gpui:tools/native/singz-gpui-audio.cpp:1169-1186`; `:1283, 1300` at
  `HEAD:`).
- At 5c310215 a playback helper was spawned per project open with its lanes in `argv`, or with
  `--training-only` when no project was open
  (`gpui:experiments/gpui-player/src/integration.rs:1878-1900`), and the training-only helper was
  retired when its cue ended (`gpui:experiments/gpui-player/src/integration_transport.rs:135-139,
  346-383`). With no project and no cue there was no playback helper. WP1 replaced this with one
  helper per process; see "Helper lifecycle". A helper is killed 750 ms after `quit` if it has
  not exited (`gpui:experiments/gpui-player/src/integration_helper.rs:14, 92-126`).
- Per process: the service instance, provider and output choice, and the cue mixer. At 5c310215
  three argv-fixed roles (`trainingOnly`, `emptyProject`, lanes;
  `gpui:tools/native/singz-gpui-audio.cpp:626, 645-646, 683`) were also per process; WP1
  removed them. Per project: the session generation, graph, lanes and pinned sources, tempo and
  transpose, loop, region, count-in, metronome and carry. The helper leaves a project in
  process: `project-unload` (and `project-begin`) unloads it with `Release`, waits for the
  cleanup receipt, parks the output unless a cue holds it, and returns to the no-project state
  (`HEAD:tools/native/singz-gpui-audio.cpp:1032-1056`). A lane or rate change prepares a
  candidate generation and swaps (`gpui:tools/native/singz-gpui-audio.cpp:1058-1064`).
- At 5c310215 Rust built one `Connection` per open and checked the helper's role against the
  request (`gpui:experiments/gpui-player/src/integration.rs:1943-1955`). WP1 made it per
  process, with the load as a `project-*` transaction
  (`HEAD:experiments/gpui-player/src/integration.rs:1992-2023`). Audio recovery re-prepares from
  an owned document snapshot on a new helper
  (`gpui:experiments/gpui-player/src/integration_recovery.rs:1-9`).
- The first-launch Electron import is item-based: each item gets a recorded outcome (`import`,
  `kept-native`, `skip-invalid`, `retry-later`), the record is published by temp file, fsync and
  replace, the source is never written, and slow audio work runs on a thread after the first
  frame (`gpui:experiments/gpui-player/src/migrate.rs:25-37, 68-93, 790-806`;
  `migrate_plan.rs:3-45`). It adopts Electron's library root in place and caps its retries at 20
  launches (`import_library`, `gpui:experiments/gpui-player/src/migrate.rs:716-787`), so project
  paths, and therefore `songId`s, match. Take ids are random UUIDs
  (`main:src/main/voice-takes.ts:321`).
- The lane transaction is built from the `Project` and the status lane ids are checked against
  it (`gpui:experiments/gpui-player/src/integration.rs:1691-1696`).
- GPUI keeps user data in its own directory, `SingZ-GPUI` (`singz-gpui` on Linux), separate from
  Electron's `SingZ` profile (`gpui:experiments/gpui-player/src/audio_devices.rs:331-351`;
  `main:src/shared/product-identity.ts:15`). Training recordings are in its
  `training-recordings` folder (`gpui:experiments/gpui-player/src/main.rs:1363`).
- `build_i18n.rs` loads the namespaces spread into `base` in `index.ts`, then `native.ts`, and
  fails when a `native.ts` key also exists in a shared namespace
  (`gpui:experiments/gpui-player/build_i18n.rs:278-300`). `voice` is a type-only import outside
  `base` (`main:src/shared/i18n/en/index.ts:9, 13`), so **no `player.voice.*` key reaches GPUI
  today**.

## Options

| | (A) Co-locate, glue forked into the helper | (B) Two helpers and a shared-memory ring | (C) Co-locate, one audio helper, staged (chosen) |
|---|---|---|---|
| Shape | `singz-gpui-audio` owns capture, monitor and takes. Input helper keeps CREPE and training. | Input helper keeps the device and publishes PCM and timestamps to the playback helper. | `singz-gpui-audio` owns output, capture, monitor, take writer, pitch analysis and training recording. `singz-gpui-input` is deleted. Conform runs as a one-shot process. |
| Real-time safety | Main's audited leaves, unchanged. | A new cross-process lock-free ring in both callbacks, with its own policy target and negative controls. | Main's audited leaves, unchanged. The helper adds control code only. |
| Monitor latency | Same as Electron. | Same queue floor at best, plus a second scheduler domain. Capture age across processes is unmeasured anywhere. | Same as Electron: same code, same process topology. |
| Device ownership | Two opens of one device whenever live pitch runs during a take or monitor: two buffer policies, no shared timestamps, and refused by exclusive devices. | One open, in the input helper. | One open: `VoiceMonitorCapture` with `Arm`, `Take` and `Monitor` users, analysis and recording on its delivery sink, as main does. |
| Buffer size | In-process hooks work. | The pause/resume hooks must become a two-process transaction with its own failure states. | In-process hooks work. |
| Crash isolation | A capture or analysis crash stops the song. | A capture crash leaves the song playing. | As (A), which is main's accepted trade. Conform, the heaviest offline work, is isolated in its own process. |
| Reuse of main | Leaves reused. Addon glue re-written. | `AudioHistory` cannot be shared, so the transport is new, and zCore is pinned by SingZ, LoopZ and Box (ADR 0017 risk 3). Main's monitor tests stop describing GPUI. | Reused unchanged: service, monitor source and client, take writer, conform, placement, presentation history, pitch module. Re-written: the addon and bridge glue (C++), the take store and controllers (Rust). |
| Effort | Medium, but leaves two capture paths. | Largest, and all of it is new real-time code. | Medium. One capture path at the end. |
| Windows and Linux later | Two capture paths to qualify per platform. | A second shared-memory implementation per platform. | Follows main: when main lifts its gate, GPUI lifts the same gate. |
| Training and CREPE | Unchanged, at the cost of the double open. | Unchanged. | They move to the audio helper on every platform; behaviour is kept and re-verified. |

(B) is rejected: it adds the only new real-time code in the port, forks main's monitor from its
tests and distributes the buffer transaction, for crash isolation that main does not have
either. (A) is rejected because the player's live pitch and a take or monitor would open the
same input from two processes. (C) is (A) with the input helper retired and conform moved out of
the audio process.

## Decision

1. **One audio helper.** `singz-gpui-audio` owns the output service, one `VoiceMonitorCapture`,
   one `CommonVoiceMonitor` on the helper's own service instance, the `TakeWriter`, the
   `PitchAnalysisModule` and the training `CaptureRecording`. The delivery sink feeds the
   analyzer, the training recording and the take writer, exactly as `CaptureOwner` does in main.
   `singz-gpui-input` is deleted after its paths have moved and been verified.
2. **Reuse, do not fork, the real-time code.** The helper links `singz_voice_monitor_source`,
   `singz_voice_monitor_client`, `SingZ::zdsp_analysis` and compiles
   `native/electron/take_writer.cpp`. Their realtime-check targets become build dependencies of
   the helper. No file under `native/playback` or `native/electron` is edited by this port. If a
   seam is missing, the change is made on main first and merged in.
3. **Re-write only the glue.** A new N-API-free `tools/native/gpui_voice.{h,cpp}` holds what
   `capture_addon.cpp` and `voice_monitor_bridge.cpp` do around those classes: user leases,
   generation checks, the platform and permission gates, the buffer transaction and status
   serialization. It never runs in a callback. It constructs voice state lazily: main's
   `CaptureOwner` holds the `TakeWriter` by value in a process-lifetime static
   (`main:native/electron/capture_addon.cpp:156, 169`), and the `TakeWriter` constructor
   allocates its whole ring, 128 x 32768 floats or 16 MiB by default
   (`main:native/electron/take_writer.cpp:90-96`; `take_writer.h:60`). `gpui_voice` therefore
   constructs the `TakeWriter` and the other voice rings (the capture's history and delivery
   ring) on first arm, behind a pointer, never by value at start-up, so a helper that never arms
   voice pays for none of them. `VoiceMonitorCapture` already creates its delivery ring when
   capture is first acquired (`main:native/playback/voice_monitor_source.cpp:342`).
4. **The take store is Rust.** A new `voice` module ports `voice-takes.ts`,
   `voice-takes-ipc.ts`, `voice-monitor.ts` and `audio-buffer-settings.ts`: readiness,
   placement, anchors, sidecar, list, recovery, move, delete. All helper IPC and file work stays
   off the UI thread (`gpui:experiments/gpui-player/src/integration.rs:1`).
5. **Conform is a one-shot process.** `singz-gpui-audio --conform <raw> <temp> <request.json>`
   calls `conformTakeFile` and exits. The request JSON mirrors `TakeConformRequest`
   (`main:native/playback/take_conform.h:37-45`): anchors, settings, the ordered effects (the
   `pitch-follow` slot of decision 6), song duration in project frames, start position, user
   offset and output rate. Rust cancels by killing the process and removing the temporary file.
   Main's 8-minute budget (`main:src/shared/voice-take.ts:11`) therefore never blocks the
   synchronous command loop and never shares the audio process's memory.
6. **One audible take lane, as main.** GPUI keeps every take and plays one as `voice:take`. The
   lane is a transient member of the runtime lane set: it is sent with the existing `lanes-*`
   transaction and controlled with `lane`, and it never enters `project.json` or Drive. The
   status lane-id check accepts it. With an explicit graph, or at the 16-lane or 128-node bound
   (ADR 0016), it is omitted with main's typed reasons. It is muted while a take records (main's
   `suppressed`). Solo, Mute and the six-hue color follow main.

   **The voice follows the song key, visibly.** ADR 0016's user decision carries over: the take
   lane is shifted offline by the song key minus the recorded key plus a manual offset, and the
   shift is shown, not hidden. The lane header reads "Pitch follow +3 st", a bypass switch turns
   the shift off, and the clip tag reads "voice shifted" beyond 3 semitones
   (`main:src/renderer/src/components/voice-format.ts:67-75`;
   `main:src/renderer/src/components/VoiceStrip.tsx:255-258, 526`). The shift is the per-take
   `pitch-follow` effect slot (`main:src/shared/voice-take.ts:24-35`), an ordered, validated
   array stored in the sidecar's `effects` field (`:98-99`), passed to conform as
   `TakeConformEffect` (`main:native/playback/take_conform.h:31-36, 41`) and part of the conform
   cache key (`main:src/main/voice-take-conform.ts:152, 352-354`). GPUI keeps the slot in the
   Rust store and the sidecar, sends it in every conform request, and re-conforms when the
   switch changes. Main's own note states the rule: the bypass disables the offline shift only,
   and the song key shift still applies to every lane (`player.voice.pitchFollowBypassNote`,
   `main:src/shared/i18n/en/voice.ts:112`).
7. **Permission.** The usage string, AVFoundation link and permission code move to the audio
   helper. The helper never opens an input or prompts at start; only arm, record and Speaker-on
   do (ADR 0017 decision 11).
8. **Platforms.** Monitoring returns `platform` and buffer size returns `unsupported-platform`
   off macOS, from the same gates as main. Take capture, pitch analysis and training recording
   stay available on all three desktop platforms through the same `VoiceMonitorCapture`.
9. **One long-lived helper.** The helper is started on first need (project open, training cue or
   microphone consumer) and lives until the app quits, apart from the retirements listed under
   "Helper lifecycle". A project is loaded and unloaded by command; capture, monitor and the
   output they hold survive a project switch.
10. **Master and mute.** GPUI's master volume and `SINGZ_MUTE` move to the helper's service
    master stage, so they scale song, cues and voice (ADR 0017 decision 7). The in-graph gain
    keeps only the song-to-reference balance. Two things are missing today, and both are part of
    this decision:
    - The helper's prepare config must set `serviceOwnsMasterGain`. With it set, the in-graph
      master is bypassed (`main:native/playback/native_playback_session.cpp:2835-2837,
      4334-4335`) and the service applies master. Only Electron's playback addon sets it
      (`main:native/electron/playback_addon_bridge.cpp:1321`).
    - The session must address the helper's own `SharedAudioService`, the instance that
      `CommonVoiceMonitor` joins, and not the process singleton that `sharedAudioService()`
      returns. With the flag set, the session calls the singleton for master, master meter and
      output meter (`native_playback_session.cpp:6778-6779, 7379-7380, 8407-8408, 8787-8788`),
      and with or without it for the retained playback capacity (`:6263`), while the helper
      builds its own instance (`gpui:tools/native/singz-gpui-audio.cpp:696`). Setting the flag
      alone would write master to an instance the helper never renders. WP0 maps every
      `sharedAudioService()` call in the session and picks the seam: the helper adopts the
      singleton as its service, or main gains a way to hand the session a service instance. If
      it is the second, the change is made on main first (decision 2).

The helper now passes its real provider id to `SharedAudioService`, which activates CoreAudio buffer holds and song-output tracking for every helper project on macOS and requires qualification in the real-hardware run.

### Helper lifecycle

- **Start** (landed in WP1). `singz-gpui-audio [--provider <id>] --output <uid>` starts with no
  project: session generation 0, output parked, no input open. Rust sends `--provider` on
  Windows only, before `--output` (`HEAD:experiments/gpui-player/src/integration.rs:1916-1917`),
  and the helper parses it in its option loop and `--output` after the loop
  (`HEAD:tools/native/singz-gpui-audio.cpp:703-715, 730`). Rust checks that the start-up status
  has no project (`HEAD:experiments/gpui-player/src/integration.rs:1965-1968`). The
  `--training-only` and `--empty-project` argv roles and the lane argv are gone; the no-project
  state serves training cues and, from WP2, capture.
- **Load** (landed in WP1, `HEAD:tools/native/singz-gpui-audio.cpp:1074-1121`).
  `project-begin <loadId> <tempo> <transpose> <laneCount>`, `project-lane <id> <path>` per
  lane, optional `project-graph <path>`, then `project-apply`.
  - `project-begin` requires a `loadId` strictly greater than the current one, unloads the old
    project with `Release` and waits for its cleanup receipt. Its receipt carries the new
    `loadId`, `graphGeneration` 0 and empty `laneIds`.
  - `project-apply` prepares the new generation and returns the prepare status.
  - `project-cancel <loadId>` and `project-unload <loadId>` share one handler. Both are refused
    unless the id equals the current `loadId`; otherwise they unload the project and, when that
    succeeds, discard the draft.
  - `project-begin`, `project-cancel` and `project-unload` are refused while a take owns
    the writer. The actor reads and publishes the finish receipt before sending them.
- **Resets on a switch:** graph, lanes and pinned sources, transport, tempo and transpose, loop,
  region, count-in, metronome, carry, the `voice:take` lane and the presentation mapping (new
  generation).
- **Survives a switch:** the process, the service and its master gain and mute, provider and
  output choice, buffer preferences, capture leases (`Arm`, `Monitor`), the monitor and its
  generation, pitch analysis, a training cue or recording. The output stream stays open across
  the switch only while a monitor or cue holds it; otherwise it is parked, as today. This is
  proven for the training cue now: while a cue spans a switch,
  `experiments/gpui-player/tests/audio/test_native_project_lifecycle.py` asserts zero output reopens
  and no silent block. The helper has no capture lease, monitor or pitch analysis until WP2, so
  it is proven for capture in WP2.
- **A take never spans two songs.** Opening another song first stops the take exactly as Stop
  does (finished WAV and sidecar under the old `songId`), then loads. The arm lease and the
  monitor continue.
- **Fencing** (landed in WP1). `loadId` is positive and strictly increasing (Rust's existing
  open epoch). Every status carries `loadId` and the session generation; Rust drops telemetry
  and replies for another `loadId`. The old generation is unloaded before the candidate is
  prepared, and the session rejects stale generations, so no lane of a previous project can
  render.
- **Crash.** On helper EOF, Rust starts one new helper and replays, in order: output and
  buffers, master, the project at its last position, paused (the existing recovery snapshot),
  then capture with a new generation. WP1 landed the project part: one replacement, and
  automatic recovery capped at three in a row per open song
  (`HEAD:experiments/gpui-player/src/integration_recovery.rs:402-423`). A take in flight is
  listed as `recovered`. The monitor comes back **off** with reason `error`, as Electron does on
  an audio-process failure (`main:src/main/voice-monitor.ts:83`); the singer turns it on again.
- **Quit.** A take is finished and its receipt read before `quit`; `quit` and stdin EOF finish
  an active take first. If the helper is killed anyway, `TakeWriter::recover` repairs the raw
  WAV.
- **Retirement before quit.** The helper does not only end at quit. At 95a2d3ab Rust retires
  it in three more cases:
  - **An admitted provider change.** Provider factories are process-fixed, so Rust reaps the
    helper with a bounded `quit`. Rust admits a change on Windows only, and only while the
    helper is idle: no project, no cue and no monitor lease
    (`HEAD:experiments/gpui-player/src/integration_transport.rs:111-113, 1245-1249`;
    `integration_provider.rs:15-17`).
  - **A failed command.** `retire_failed_connection` drops the connection after any failed
    command other than a cancelled read, which sends `project-cancel` instead. Dropping kills
    the helper without a `quit`
    (`HEAD:experiments/gpui-player/src/integration.rs:1863-1867`;
    `integration_helper.rs:128-131`). Call sites include `cue-cancel`
    (`integration_transport.rs:123`) and `unload_project` (`:1155, 1177, 1202`).
  - **An uncertain cleanup.** `unloadProject` replies "Project cleanup is uncertain" when the
    cleanup receipt is not complete (`HEAD:tools/native/singz-gpui-audio.cpp:1038-1039`). A
    refused load makes Rust ask for one more unload and drop the helper if that also fails
    (`integration_transport.rs:936-940`).
- **WP2 rule: voice outlives a failed project command** (coordinator decision).
  - While a capture lease, the monitor or a take is active, a failed project command does not
    retire the helper. The project enters the existing route-failure state, which
    `Event::TransportFailed` already reaches through `transport_failed` and
    `Settings::route_failed` (`HEAD:experiments/gpui-player/src/audio_recovery_host.rs:20-96`;
    `settings.rs:426-431`), and the voice keeps running.
  - If the helper must be replaced anyway, Rust first stops the take in flight and finalizes
    it under its song, then retires the helper. The monitor reports `error` and the singer
    re-arms it, as in Crash.
  - A provider change while voice is active is refused with a typed reason until voice stops:
    an active capture lease, monitor or take counts as busy in the same admission check as a
    project, a cue and the monitor lease.

### Helper protocol (additive; `status` gains `"voice":1`)

Every device token is the hex UID form the helper already uses for `output`. The protocol stays
strictly request and reply; nothing is pushed.

The file-only `--recover-take <wav>` invocation returns a bounded JSON receipt
with `ok`, `frames` and `sampleRate`. It calls the shared `TakeWriter::recover`
without opening audio or entering the live command loop. Rust supplies only an
owned take whose writer has exited and holds the song's store lock during repair.

| Command | Reply carries | Mirrors main |
|---|---|---|
| `project-begin`, `project-lane`, `project-graph`, `project-apply`, `project-cancel`, `project-unload` | prepare status, `loadId`, session generation | prepare, unload |
| `mic-permission [request]` | `permission` | `mic-access.ts` |
| `inputs` | device list | `inputDevices` |
| `capture-begin <gen> <uid> <channel>` / `capture-end <gen>` | `generation`, rate, period | `beginCapture`, `cancelCapture` |
| `capture-stats` | state, `ownershipGeneration`, level, `lastSampleHostNs`, input latency and its source and stability, user counts, overruns, latest pitch frame | `captureState`, `captureStats` |
| `take-start <gen> <takeId> "<dir>"` / `take-finish <gen>` / `take-cancel <gen>` | `TakeWriteResult` fields | `recordTake`, `finishTake`, `cancelTake` |
| `presentation <hostNs>` | found, project frame, song seconds, sample rate, playback rate, key, latencies, discontinuity and fault serials, mapping start, paused and non-affine flags, playback `generation` and `latestGeneration` on misses | `presentationQuery` |
| `status` | `loadId`, graph and current transport generations, transport telemetry quality, state, seek and loop counts | `playbackStatus`, `transportSnapshot` |
| `monitor-availability <uid> <channel>` | `available` or `reason`, `detail`, buffer range | `voiceMonitorAvailability` |
| `monitor-begin <gen> <uid> <channel> <gainDb>` / `monitor-gain <gainDb>` / `monitor-end <gen>` | `ok`, `reason`, latency, warnings, applied gain | `beginVoiceMonitor`, `setVoiceMonitorGain`, `endVoiceMonitor` |
| `monitor-status` | running, lost, reason, latency, peak, rms, history counters, output route generation | `voiceMonitorStatus` |
| `buffers-begin <n>` / `buffers-add <uid> <frames>` / `buffers-apply`, `buffers` | `ok`, `pending`, `reason`, requested and obtained frames for output and input | `audioBufferSettings` |
| `record <gen> <id> "<path>"` / `finish <gen> <id>` | training receipt, unchanged | input helper today |

Fencing:

- **Helper epoch.** Rust already tags each helper process with an epoch and each command with a
  serial. A reply from a retired helper is dropped.
- **Capture generation.** Positive, strictly increasing, allocated by Rust and seeded from
  wall-clock time so it stays unique across helper restarts. The helper refuses a
  `capture-begin` with a generation at or below the last one, and refuses `capture-end`,
  `take-*`, `record` and `finish` whose generation is not the current owner. A lost reply is
  resolved by `capture-end <gen>`.
- **Monitor generation.** Separate counter, same rules. `monitor-end` with a stale generation is
  a no-op that reports `ok:false`.
- **Take id and conform job.** `take-start` is exclusive-create; a second start under the same
  generation is `busy`. A conform result is accepted only if its request id is still the latest
  for that song.
- **Playback generation.** `presentation` echoes the playback generation, so placement never
  mixes two graphs.

### Take storage

- Root: `<GPUI data directory>/voice-takes/`, beside `training-recordings`.
- Format: **identical to Electron**. `<songId>/<takeId>.wav` (mono PCM16) and `<takeId>.json`
  (sidecar v1, same fields and validators), cache in `<songId>/.conform/`. `songId` uses the
  same algorithm, hashed over UTF-16 code units as the TypeScript does, proven by shared test
  vectors.
- Not shared in place: neither app has a cross-process fence on a take directory.
- Takes never enter the project folder, project persistence or Drive sync.

### One-time import of Electron's takes

A new import item, `voice-takes`, in `migrate.rs`, run on the after-first-frame thread. Source:
`<Electron profile>/voice-takes/<songId>/`, read-only. Destination: GPUI's
`voice-takes/<songId>/`, same names, because the library root is adopted in place and `songId`
hashes the project path.

- **What is copied.** A `<takeId>.wav` with a valid v1 sidecar: both files, sidecar verbatim,
  whatever its `status`. A WAV with no sidecar: the WAV alone; GPUI's store then lists it as
  `recovered` and repairs the copy, never the source. A sidecar that is invalid, of another
  version or without its WAV: skipped and counted. `.conform/` and temporary files are never
  copied.
- **No partial take.** A song is staged in `voice-takes/.import/<songId>/` (never listed), every
  file fsynced, then published: one directory rename when the destination song does not exist;
  otherwise, under the store's per-song lock, WAV then sidecar per take, each journaled in the
  import record. At startup the importer removes `.import/` and completes or removes journaled
  takes before the store may list that song.
- **Collisions.** Never overwrite. A destination take with the same UUID is left as it is and
  counted as `kept-native`; that also makes a re-run a no-op.
- **Bounds.** At most 4096 songs and 1024 takes per song; a WAV over 4 GiB is skipped. Before
  staging, free space on the destination volume must exceed the bytes to copy plus 1 GiB;
  otherwise nothing is copied and the item is `retry-later`. A source file that changes size
  during the copy (Electron running) makes its song `retry-later`. Retries are capped like the
  library item's; the item then ends `skip-invalid` with a reason.
- **Record.** Counts only (songs, takes, skipped); no path or title is stored.

### Buffer size (macOS)

A per-device map `bufferFrames: { <uid>: <frames> }`, a new key in GPUI's `audio.json`. The
file is read by `load_at`, which bounds it to 64 KiB, and written by `patch_at`, which locks it,
keeps unknown keys and replaces it atomically
(`gpui:experiments/gpui-player/src/audio_devices.rs:355-370, 408-450`). The choices are main's
(powers of two, 16 to 4096, default 128; `main:src/shared/audio-buffer.ts:3-25`). Rust sends
the whole map after every helper start (launch or crash restart) and on every change.
`take-recording` shows as "applies after the take"; off macOS the control is disabled with the
`unsupported-platform` text.

### i18n

- `build_i18n.rs` gains one explicit list of lazy namespaces, `["voice"]`, parsed after the
  `base` parts and before `native.ts`, so the existing duplicate-key guard still applies. GPUI
  then uses main's `player.voice.*` keys (122 in `en`) unchanged in all 15 locales.
- A string that only GPUI needs goes into `native.ts` in all 15 locales.
- A build-time check fails on a `player.voice.*` key that GPUI references and the dictionary
  lacks.

## Consequences

Retired:

- `tools/native/gpui-monitor/` and the targets `singz_gpui_monitor_callback`,
  `singz_gpui_monitor`, `singz_check_gpui_monitor_realtime`, and the tests
  `audio_monitor_session_tests` and `monitor_realtime_source_policy`
  (`gpui:CMakeLists.txt:629-668`), with their CI and sanitizer entries.
- The per-open helper spawn, the lane argv and the `--training-only` and `--empty-project`
  roles; Rust's `Connection` becomes per process (landed in WP1).
- `tools/native/singz-gpui-input.cpp`, its target, its `--monitor` mode and its entry in
  `scripts/build-gpui-native.py`.
- `monitor_host.rs` and the park/restore flow, `ui_monitor.rs`, `ui_monitor_publication.rs`, the
  monitor section of `settings.rs`, `Prefs.monitor_output` and the headphone confirmation, and
  the UI tests `test_native_monitor.py`, `test_native_monitor_ui.py`,
  `test_native_monitor_publication.py`. The helper's `park` and `unpark` commands go only if WP0
  finds no other caller.
- i18n in all 15 `native.ts`: the 12 `settings.monitor.*` keys and
  `settings.monitorCoordinator.idle` restored by merge `bec580f5`, plus
  `settings.monitor.startPausesPlayback`, `a11y.monitor.stop` and
  `player.pitch.micMonitoringOwns`.

Kept:

- The playback DSP graph in Settings (`ui_playback_graph.rs`,
  `tools/native/gpui_playback_graph.h`) and its 12 `player.dspGraph.*` keys, the 2
  `settings.playback.*` keys, and `settings.subject.trainingAudio` unless WP7 finds it only
  feeds the retired `audioSafetyBlocked` text.
- CREPE pitch analysis, training recording and its recovery, on all platforms, now served by the
  audio helper.

Costs:

- A capture, analysis or take-writer crash now stops playback, as in Electron.
- The Rust take store and the C++ glue are second implementations of main's TypeScript store and
  addon glue. Shared fixtures keep the stores honest; a change to the sidecar or the buffer
  transaction on main must update both.
- Pitch telemetry now shares the helper's command loop with blocking commands (rate rebuild,
  lane replace); WP4 bounds the resulting pitch-frame age.
- Monitoring no longer pauses the song; that behaviour and its tests are deleted.

## NFR budgets

Proposed; WP0 records the baseline and WP11 the result, on the Q-02 baseline Mac at 48 kHz and a
128-frame buffer.

| Budget | Number | Measured with |
|---|---|---|
| Helper RSS, voice never used | +0 MiB against today: voice state, including the 16 MiB `TakeWriter` ring, is constructed on first arm, not at start-up (decision 3) | `tests/perf/perf_harness.py`, which samples the app's whole process tree, after the first project open and within the no-project row's +2 MiB tolerance |
| Helper RSS, armed + monitoring + recording | at most +24 MiB steady. From code constants: take ring 128 x 32768 floats = 16 MiB, delivery ring 32 x 16384 floats = 2 MiB, history 32768 frames = 0.13 MiB, the rest margin. The CREPE model is not in this row: it moves from the input helper | same, 10-minute take, RSS flat within 2 MiB after the first minute |
| All processes, pitch-only | no higher than today's two helpers together | same |
| GPUI process RSS with 50 takes on one song | at most +16 MiB (peaks capped at 20000 per take, loaded for visible clips) | `experiments/gpui-player/tests/support/interface-perf.py` footprint column |
| Helper, no project, no cue, no input | CPU under 0.1% of one core (no output stream, no input, blocked on stdin); RSS no higher than the pre-WP1 `--empty-project` helper + 2 MiB | `experiments/gpui-player/tests/audio/test_native_project_lifecycle.py` asserts it today: 10 s idle, CPU under 0.1%, RSS at most its `--baseline` sample + 2048 KiB. `perf_harness.py` gains a new idle phase before the first open |
| Helper memory over project switches | 20 switches (same two projects alternating): RSS after switch 20 within 8 MiB of after switch 2, and live heap bytes and blocks exactly constant over the last 10. 200 switches: RSS exactly flat over the last 50, live heap constant from switch 3, RSS growth from switch 2 to 200 within 8 MiB (decision 8) | `experiments/gpui-player/tests/audio/test_native_project_lifecycle.py` and `test_native_project_soak.py` (macOS fake host) |
| Project switch with monitor on | zero missing history frames and zero output reopens; monitor generation unchanged | `monitor-status` counters |
| CPU, paused, input idle | under 1% of one core, helper and GPUI each (unchanged budget) | `perf_harness.py` pause phase (`test_native_idle_redraw.py` guards demanded frames only) |
| CPU, paused, input armed or monitor on | helper at most 3%, GPUI at most 2% (30 Hz meter only). The under-1% budget does not apply here: both callbacks must run | `perf_harness.py` with a new `--voice` phase |
| CPU, playing + monitoring + recording | helper at most +3% and GPUI at most +2% of one core over playing alone | same |
| UI cadence | 120 FPS on a 120 Hz display while recording and monitoring: mean at least 118, frame interval p95 at most 10 ms | `tests/perf/frames_visible.py`, visible run |
| UI thread | zero paint allocations, zero main-thread waveform rasterizations and zero waveform cache misses in 2 s of recording (the existing `steadyPlayback*` gates in `tests/perf/smoke_thresholds.json`, run in a recording scenario); no helper or file call on the UI thread | `tests/perf/smoke_gate.py` |
| Monitor latency, macOS | the estimated round trip equals Electron's on the same route and buffer within one output period; main's 10 ms same-device line decides the "delayed" badge (`main:src/shared/voice-take.ts`, `VoiceMonitorLatency.delayed`) | `monitor-status` latency against Electron's `voiceMonitorStatus` on the same Mac |
| Continuity | zero missing history frames, timestamp errors and xruns in 10 minutes with the song playing (ADR 0017 gate G1) | `monitor-status` counters |
| Placement | a recorded click lands within 1 ms of the song click after conform, fake clocks | native and cargo tests in WP6 |

`interface-perf.py` samples only the GPUI process and a hidden window presents no frames
(`tests/perf/README.md`), so helper figures come from `perf_harness.py` and presented frames
from a visible `frames_visible.py` run. Per-process rows and the `--voice` phase are WP11
tooling. Measured loopback latency on hardware stays ADR 0017's WP8; this ADR promises parity
with Electron, not a new number.

## Work packages

Coordinator: Claude `opus` (specs, review, commit gate, `code-reviewer` on each staged diff).
Codex code is reviewed by Claude `sonnet`; Opus reads the WP2 and WP3 diffs. Workers share the
tree with disjoint files and run no Git mutation.

**WP0. Inventory and baseline.** Research / Codex `gpt-6-luna` / medium; table spot-checked by
Claude `haiku`. Read-only. With file:line: every spawn site and caller of the input helper; every
caller of `park`/`unpark` and `monitor_host`; every `sharedAudioService()` call in
`native_playback_session.cpp` and which seam of decision 10 is cheaper (the helper adopts the
singleton, or main hands the session a service instance); every call site of
`retire_failed_connection` and `retire_connection`, for the WP2 rule; whether the Rust reader
tolerates extra reply fields; every monitor i18n key use. Baseline of every NFR row at `HEAD`,
three runs. Evidence: the table and baseline JSON. Depends: none.

**WP1. Long-lived audio helper.** Risky (real-time audio, session lifecycle) / Codex `gpt-6.1-sol`
/ high; Sonnet review; Opus reads the final diff. Files: `tools/native/singz-gpui-audio.cpp`
(start-up, `project-*`, removal of the argv roles), `integration.rs`, `integration_transport.rs`,
`integration_recovery.rs`, `integration_provider.rs`, `main.rs` and `ui_project_lifecycle.rs` with
their tests, the new drivers `audio/test_native_project_lifecycle.py`, `audio/test_native_project_soak.py`,
`library/test_native_project_crash.py` and `audio/test_native_project_cue_failure.py`, and edits to
`audio/test_native_helper_lifecycle.py` (all under `experiments/gpui-player/tests/`). Scope: "Helper
lifecycle" without the voice parts. The training cue stands in for monitor and take; the
capture-lease stand-in and the evidence that capture leases survive a switch move to WP2.
Evidence: one helper pid across 20 project switches, with the RSS row of the NFR table; after each
switch only the new project's lane ids are reported and a marker tone unique to the old project is
absent from the fake-host output; a superseded load is cancelled and never plays; a cue playing
across a switch has zero output reopens and no gap; `kill -9` of the helper while playing restores
the project paused at its position on one new helper and leaves no orphan process; quit with no
project exits inside the 750 ms bound; the no-project CPU and RSS row;
`native_playback_session_tests`, the cargo integration actor tests and the full GPUI UI suite on
Mac, Linux VM and Windows VM; ASan and TSan. Negative controls: skipping the unload before prepare
fails the marker-tone test; accepting a status with a stale `loadId` fails the fence test.
Depends: WP0. Implemented in `95a2d3ab`; it also caps automatic crash recovery at three in a row
per open song.

**WP2. Native voice owner and helper commands.** Risky (real-time, shared capture, data loss) /
Codex `gpt-6.1-sol` / high; Sonnet review. Files: `tools/native/gpui_voice.{h,cpp}` (new),
`tools/native/gpui_voice_tests.cpp` (new), `tools/native/singz-gpui-audio.cpp` (dispatch only),
the GPUI block of `CMakeLists.txt`, `scripts/build-gpui-native.py`, permission source and plist
for the audio helper, `experiments/gpui-player/tests/recording/test_native_voice_helper.py` (new), and the
retirement policy of the WP2 rule in `integration.rs` (`retire_failed_connection`),
`integration_transport.rs` and `integration_provider.rs`; WP3's `integration.rs` pass-through
comes after it. Failed output swaps restore the physical route and logical selection; a song
unloaded part-way remains in route failure until reopened, as before WP2. A timed-out voice
owner gets two seconds of quarantine after its command deadline, with one failure notice;
expiry attempts a fenced take finish for up to 750 ms, otherwise kills the owner preserving
the recoverable WAV, and requests the existing helper-exit recovery path.
Evidence, on fake backends: exactly one capture open while monitor, take and
analysis are all active; a take recorded with the monitor on is sample-identical to one with it
off; `quit` during a take yields a finished WAV; a kill during a take yields a WAV that
`TakeWriter::recover` repairs; arm alone opens no output stream; song-only output is equal within
1e-6 at master 0.25, 1 and 2 before and after decision 10, with `serviceOwnsMasterGain` set and
master written to the helper's own service instance; master scales the voice and a `SINGZ_MUTE`
run renders a silent monitor; a project switch while monitoring loses no history frame and keeps
the monitor generation, and a switch while recording ends the take complete under the old song
with the arm lease continuing (WP1's switch driver, re-run with real leases); an injected cleanup
failure in `project-begin` or `project-unload` while a lease, the monitor or a take is active
leaves the helper pid, the capture generation and the monitor generation unchanged and reports the
project's route failure; a provider change while voice is active is refused with its typed reason;
replacing a live helper during a take finishes the take under its song first; all of main's
`voice_monitor_*`, `take_writer_*`, `service_master_*` and `record_placement_tests` pass unchanged
and the three realtime-check targets build with the helper; ASan and TSan. Negative controls: a
build with the generation check removed fails the stale-command tests; a second capture open fails
the open-count test; leaving the session on the process singleton leaves the monitor at unity at
master 0.25; a build that retires the helper on the injected cleanup failure fails the keep-alive
test. Depends: WP1.

**WP3. Rust voice service and take store.** Risky (data loss, sync) / Codex `gpt-6.1-sol` / high;
Sonnet review. Files: `experiments/gpui-player/src/voice/` (new: `protocol`, `store`, `sidecar`,
`song_id`, `placement`, `conform`), fixtures under
`experiments/gpui-player/tests/fixtures/voice-takes/`; a pass-through for the new commands in
`integration.rs`; the `voice` namespace in `build_i18n.rs`; one `voice` attach point in `main.rs`,
so WP5 and WP6 wire only inside their own modules. The conform request contract mirrors
`TakeConformRequest` and carries the take's ordered `effects`, each with `id`, `enabled`,
`manualOffsetSemitones` and `preserveFormants` (decisions 5 and 6); the store reads and writes the
sidecar's `effects`, and an absent field means the default `pitch-follow` slot. Evidence (cargo):
sidecars written by Electron parse and re-serialize without loss, including their `effects`, and
GPUI's sidecars pass the TypeScript validators (one vitest case reading GPUI fixtures); a conform
request with the slot enabled and one with it bypassed differ in their cache key and their output;
an invalid effect list is refused as main refuses it; `songId` vectors equal the TypeScript
output, including non-ASCII, UNC and drive-letter paths; readiness never opens the writer before
timeline coverage; seek, pause and song end close the take with main's notes; a WAV without a
sidecar lists as `recovered`. Negative controls: zeroing the latency trim fails the placement
test; accepting a stale-epoch reply fails the fence test; dropping `effects` from the request
leaves a bypassed take shifted and fails the bypass test. Depends: WP2 (the protocol table above
is the pinned interface, so it can start on a fake helper).

**WP4. Move pitch and training capture to the audio helper.** Risky (capture ownership on three
platforms) / Codex `gpt-6.1-sol` / high; Sonnet review. Files: `microphone.rs`,
`training_capture.rs`, `recording_recovery.rs`, the microphone wiring in `main.rs`, their tests.
Runs in parallel with WP3. Evidence: `test_native_input.py`, `test_native_microphone.py`,
`test_native_recording_publication_recovery.py` and the cargo microphone tests pass with no
`singz-gpui-input` binary present (the negative control: the same run with the old binary removed
fails before this package); Mac, Linux VM and Windows VM runs; on the Windows field laptop, live
pitch and one training recording on real WASAPI. Depends: WP2.

**WP5. Monitoring and buffer-size UI.** Repo-convention coding (i18n, UI rules, test harness) /
Claude `sonnet` / medium. Files: `settings.rs` (audio section), `audio_devices.rs`
(`bufferFrames`), `voice_monitor_ui.rs` (new: Speaker, gain, ms pill, typed reasons),
`ui_voice_monitor.rs` and `tests/recording/test_native_voice_monitor_ui.py` (new). Evidence: turning the
monitor on while a song plays sends no `park`, the playhead keeps advancing and the playback
generation is unchanged (this fails against today's park flow, which is the negative control);
gain changes keep the monitor generation; relaunch restores the per-device size
(`test_native_settings_relaunch_ui.py`); a size change during a take reports `take-recording` and
applies afterwards; Linux VM and Windows VM show the disabled control with the typed text
(`run_linux_ui.py`, `run_windows_ui.ps1`); `test_native_locale_ui.py` fits all 15 locales.
Depends: WP3.

**WP6. Take lanes UI.** Risky (sync: placement and lane swap) / Codex `gpt-6.1-sol` / medium;
Sonnet review. Files: `voice_takes_ui.rs` (new: arm, record, clips, select, move, delete,
Solo/Mute, color, recovery, and the Pitch follow indicator and bypass with a port of
`pitchFollowShift`), `ui_voice_takes.rs` and `tests/recording/test_native_voice_takes_ui.py` (new); the
transient `voice:take` lane in `integration.rs` (decision 6). Runs in parallel with WP5 (disjoint
files). Evidence: a fixture input with a click, recorded over a fixture song with the same click,
lands within 1 ms after conform; selecting another take replaces the lane without a helper
restart; `project.json` and the Drive snapshot never contain the lane; an explicit-graph project
reports `graph-incompatible`; cancelling a conform leaves no temporary file; deleting removes WAV,
sidecar and cache; Pitch follow (decision 6): with the song transposed +3 st from the take's
recorded key the lane header reads "Pitch follow +3 st" and shows no "voice shifted" tag, at +4 st
the tag appears, the bypass switch reads "Pitch follow off", re-conforms the take with the slot
disabled and persists through a restart in the sidecar's `effects`, and the switch is locked while
a take records or finalizes; the strings fit all 15 locales (`test_native_locale_ui.py`); the UI
cadence and UI-thread rows of the NFR table. Negative controls: ignoring the slot when building
the conform request, or showing no indicator on a shifted take, fails the Pitch follow test.
Field: Mac, one real take with the monitor on, heard in time, and one transposed song with Pitch
follow on and bypassed. Depends: WP3.

**WP7. Retire the duplex monitor and the input helper.** Risky (deletes a capture path) / Codex
`gpt-6.1-sol` / medium; Sonnet review. Files: the Retired list. Evidence: grep finds no
`AudioMonitorSession`, `monitor_parked`, `singz_gpui_monitor`, `singz-gpui-input` or
`settings.monitor.`; each deleted test is mapped to its replacement in a table, as ADR 0017 did;
ctest, cargo and the full GPUI UI suite on Mac, Linux VM and Windows VM; the playback DSP graph
tests (`test_native_graph_ui.py`, `test_native_playback_graph.py`) unchanged. Depends: WP4, WP5,
WP6.

**WP8. Take-save hardening (#176).** Risky (data loss), small / Codex `gpt-6.1-sol` / medium;
Sonnet review. Files: `voice/store.rs`, `voice/sidecar.rs`. Port the idea of
`main:src/main/voice-takes.ts:190-210` and `:811-826`: the sidecar publish stays an atomic replace
and retries a sharing violation with a bounded backoff, keeping the previous recovery sidecar;
`list` skips the active take and never rewrites a sidecar that is being finalized or cancelled.
Evidence: cargo tests with an injected rename-failure sequence and with `list` racing `start` and
`cancel`. Negative controls: no retry fails the first; removing the finalizing fence fails the
second. Windows VM: a process holding the sidecar open for 200 ms does not lose the take. Windows
field laptop: 20 takes saved and listed. Depends: WP6.

**WP9. Record step in the tour (#174).** Routine / Codex `gpt-6.1-terra` / low; Sonnet review.
Files: `ui_quick_start.rs`, tour strings. Evidence: `test_native_quick_start.py` reaches and
passes the Record step; the step is skipped with no input device; all 15 locales fit. Depends:
WP6.

**WP10. Import Electron's takes.** Risky (data loss), small / Codex `gpt-6.1-sol` / medium; Sonnet
review. Files: `migrate.rs`, `migrate_plan.rs`, `migrate_tests.rs`, the per-song lock in
`voice/store.rs`. Evidence (cargo, fixture Electron profile with a complete take, a `recovered`
take, a WAV with no sidecar, an invalid sidecar and a colliding UUID): the destination holds
exactly the expected files; a second run changes nothing; with a failure injected after every
filesystem operation in turn, a restart never lists a take without its complete WAV and ends in
the same tree; an injected low-space probe copies nothing and records `retry-later`; a source file
growing during the copy defers its song; the source tree is byte-identical afterwards. Negative
controls: publishing without staging fails the injection test; overwriting on collision fails the
collision test. Field: on the Mac, an Electron profile with real takes imports and each take plays
in time on its song. Depends: WP3, WP8.

**WP11. Verification.** `e2e-verifier` on mac and windows-field together, plus the Linux VM suite.
`tests/perf/perf_harness.py` gains the `--voice` phase and per-process rows (Claude `sonnet` /
medium) and fills the NFR table against the WP0 baseline. Mac: same device, another input device,
idle monitor, song join, route pull, master scaling the voice, buffer change, a 10-minute take, a
project switch while monitoring and while recording, a helper kill. Windows and Linux: typed
reasons, takes, pitch, training. Only sanitized summaries are published. Depends: WP7, WP8, WP9,
WP10.

## Open questions

- **Owner:** the import copies, so imported takes use disk twice until the Electron profile is
  removed. Is that acceptable, or should the import offer to delete Electron's copies after a
  verified copy?
- WP0: does the session's pinned-source and parked-PCM release return memory across repeated
  loads, and which Rust recovery paths assume a fresh process?
- WP0: does the macOS microphone grant follow the app or the helper binary (one more prompt
  after the move), and does anything else use `park`/`unpark`?
- WP0: which seam closes the service-instance gap of decision 10: the helper adopts the process
  singleton as its service, or main gains a way to hand the session a service instance? With
  the flag set the session reports output peak and clips from the service's meter
  (`main:native/playback/native_playback_session.cpp:8787-8788`); does anything in GPUI's UI
  read those fields today?
- Main-side, later: should `capture_addon.cpp` adopt `gpui_voice` as the one glue?
