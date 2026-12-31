# ADR 0020: Voice monitoring on iPhone and Android

Status: proposed<br>
Date: 2026-12-17<br>
Issue: #136 (hear yourself while singing; recording to track progress)<br>
Builds on: [ADR 0017](0017-monitoring-through-the-common-mixer.md) decision 12
("iOS and Android later map onto the same history mechanism").<br>
Number: 0019 is reserved by the unmerged native-only phone playback record
(branch `codex/phone-native-only`). This record does not depend on it; see
"ADR 0019".

Read at `b54f8546`, zCore pin `c8e61ca`. Every code claim carries a path and
line from that checkout. "Unverified" means it needs a device.

## Question

How does a singer hear their own voice in wired headphones while a song plays
on a phone, with no zCore change, no dependency on ADR 0019, an inert off
state, and evidence we can actually collect for a merge?

## Facts read

Shared code:

- The service callback already mixes an additive voice monitor after the song,
  the training client and the microphone client, then runs the master stage
  (`native/playback/shared_audio_service.cpp:394-411`). The master clamps to
  -1 dBFS (`shared_audio_service.h:21`, `:83-85`).
- `CommonVoiceMonitor` is plain C++ over the service and a capture owner
  (`native/playback/voice_monitor_client.h:125-149`). The capture owner takes
  its backend from a factory, default `createPlatformAudioInputBackend`
  (`voice_monitor_source.h:119-122`), which exists for iOS
  (`third_party/zcore/zcore/platform/ios/audio_input_ios.mm:485-487`) and
  Android (`platform/android/audio_input_android.cpp`, LowLatency and
  VoicePerformance at `:182`, `:187`).
- The monitor reads a timestamped history at `outputHostTimeNs - queue`
  (`voice_monitor_source.cpp:137-174`). The queue floor is
  `max(2 x outputPeriod + 256, outputPeriod + lead + max(inputPeriod, captureAge) + 256)`
  source frames (`voice_monitor_source.cpp:30-47`, `:130-136`).
- Its route rule refuses only Bluetooth and wireless
  (`voice_monitor_client.cpp:61-69`, `:262-263`). Built-in speaker and car audio
  pass. Loss detection runs only inside `status()` (`:175-198`), and `status()`
  reopens a stopped output (`:188-189`). On a reopen the service marks the
  monitor's output lost when the old output UID has left the cached inventory
  (`shared_audio_service.cpp:462-465`) and otherwise re-admits the monitor
  through that rule before callbacks resume (`:478`). On iOS the inventory
  lists only the active output (`audio_host_ios.mm:281-314`), so a plain unplug
  is caught by the lost-output guard. The rule does let a built-in output
  through when the old UID is still listed: an Android inventory that lists
  every endpoint (`AudioInputModule.kt:436-461`), or a cache not yet
  refreshed. `availability` and `begin` use the same rule, so a monitor could
  also be started on the speaker.
- Timestamps. iOS: the output block carries the RemoteIO `mHostTime`
  (`platform/ios/audio_host_ios_callback.cpp:161-166`, `:212-214`) and the input
  backend stamps blocks from its own `mHostTime` (`audio_input_ios.mm:387-390`),
  both on the mach clock. Android: the output block carries the stream
  timestamp or the callback entry time and is always marked valid
  (`platform/android/audio_host_android_callback.cpp:469-471`); input blocks are
  projected from `getTimestamp(CLOCK_MONOTONIC)` or fall back to a callback
  estimate (`audio_input_android.cpp:315-322`, `:438`).
- Phone builds compile the service but not the monitor: the iOS manifest lists
  `playback/shared_audio_service.cpp` and no `voice_monitor_*`
  (`mobile/scripts/native-component-sources.js:52-69`). The CMake targets
  `singz_voice_monitor_source` and `singz_voice_monitor_client` are defined for
  every platform (`CMakeLists.txt:342-373`); the Android library does not link
  them (`mobile/android/app/src/main/cpp/CMakeLists.txt:196-206`).
- The take writer is `native/electron/take_writer.{h,cpp}` (not
  `native/playback/`), so it is desktop-addon code today.

Duplex on the song's own host is blocked outside zCore (and on iOS also
inside it, by the duplex format check: see "Gate result"):

- The song open requires `opened.format.inputChannels == 0`
  (`native/playback/native_playback_session.cpp:7346`).
- The service clears any input from its route
  (`shared_audio_service.cpp:494`).
- The monitor leaf reads the history, never `block.input`
  (`voice_monitor_client.h:86-89`).

iOS:

- The song sets Playback / Default / no options at every output configure and
  verifies that triple exactly (`mobile/ios/FolderAccess/NativePlaybackAudioSession.mm:87-90`,
  `NativePlaybackAudioSessionPolicy.mm:124-128`). It also requires the live
  sample rate to equal the prepared one (`:142-145`).
- The mic path sets PlayAndRecord / Measurement with HFP, A2DP, AirPlay and
  `defaultToSpeaker` through RNAudioAPI's AudioManager
  (`mobile/src/ios-audio-input-session.ts:128-137`). One coordinator instance
  serialises it and refuses a second holder (`:243`, `:631`). It asks for
  permission only when the caller passes `requestPermission` (`:251-252`).
- zCore's input backend opens only under a session lease
  (`platform/ios/audio_input_ios.mm:94-97`), and the lease is granted only for
  **exactly** that category, mode and option set
  (`platform/ios/audio_input_ios_session.mm:24-28`, `:155-162`, `:505-506`).
  Any other PlayAndRecord set is refused inside zCore.
- The capture preference step asks for a 5 ms I/O buffer on built-in, wired and
  USB outputs and restores the old value on release
  (`audio_input_ios_session.mm:204`, `:325-329`;
  `audio_input_ios_session.cpp:8-13`; `ios-audio-input-session.ts:139`).
- The output host does not require a particular category; to open it needs
  the active output route, rate and buffer to match
  (`platform/ios/audio_host_ios_helpers.cpp:240-261`). But it snapshots the
  session at open (`audio_host_ios.mm:525`) and refuses to finish opening or
  to start when the current snapshot differs (`:600-602`, `:622-624`,
  `:637-639`, `:816-822`). The comparison covers category, mode, options, the
  input route **and the input lease** (active, token, route generations,
  `audio_host_ios_helpers.cpp:322-347`). So any category change and any lease
  acquire or release after the host opened makes its next start fail, whatever
  the rate or device. A route-change notification is also terminal for a
  running host (`audio_host_ios_helpers.cpp:107-108`; observer at
  `audio_host_ios.mm:831-835`).
- A paused song keeps its host open, and Play prepares again only when the
  output configure refuses **and** the live device differs from the prepared
  one (`mobile/src/playback/native.ts:3961-3990`, `:4111-4117`, `:4144-4160`).
  A session-snapshot mismatch on the same device fails later, at start, and
  nothing retries it.
- The coordinator's acquire is not lease-only. After the lease it calls the
  native `startCapture` (`mobile/src/ios-audio-input-session.ts:394-406`),
  which creates the training `AudioInput` with the pitch analyzer and refuses a
  second capture owner (`AudioInputSessionBridge.mm:553-640`). `acquireLease`
  and `releaseLease` are separate native methods (`:517-549`); zCore grants one
  lease at a time (`platform/ios/audio_input_ios_session.cpp:34-45`).
- Input and output UIDs share one scheme for inputs (`"ios:"`,
  `audio_host_ios.mm:32`, `audio_input_ios.mm:29`), so the host inventory and
  the capture backend name the same input. Wired analogue ports map to
  transport `Unknown`, car audio to `Vehicle`
  (`audio_host_ios_helpers.cpp:149-164`).
- Training cues play through the service with whatever session is current
  (`NativePlaybackBridgeSupport.mm:1251-1260`). Training pauses the song and
  cancels cues before the mic opens (`mobile/src/ui/TrainingScreen.tsx:600-601`),
  so output host plus input unit under the capture session is a new
  combination in shipped code. It was the first gate and passed on a device
  (see "Gate result").
- The coordinator can force the speaker: `selectBuiltInRoute` sets the built-in
  mic and `overrideOutputAudioPort:Speaker`
  (`AudioInputSessionBridge.mm:448-449`), used by `preferBuiltIn` and the
  `fallbackToBuiltIn` retry (`ios-audio-input-session.ts:228-237`, `:288-292`).
  Without those options it keeps the route's current input (`:283-292`).
- The bundled sample decodes bundled assets and plays on the legacy player
  (`mobile/src/ui/CatalogScreen.tsx:936-965`).
- The mic purpose string names pitch only (`mobile/ios/SingZPlayer/Info.plist:67-68`,
  and `*.lproj/InfoPlist.strings` in 15 locales).
- `UIBackgroundModes` has `audio` (`Info.plist:89-92`); songs keep playing in
  the background (`docs/PROJECT-RULES.md:314-317`).

Android:

- The mic is a separate Oboe input stream; the bridge takes no focus and sets
  no communication mode (`AudioInputModule.kt:30-35`). One Kotlin lease guards
  capture (`audio/AudioInputOwnership.kt:13-16`). Permission is checked in
  native code and requested only from TypeScript (`AudioInputModule.kt:34-35`,
  `:178`).
- Wired types 3 and 4 map to host transport `unknown`, built-in to `built-in`
  (`audio/AudioInputPolicy.kt:128-136`).
- zCore's host can also open a matched duplex input
  (`platform/android/audio_host_android.cpp:480-503`), but the song open refuses
  it (above).

Published figures (none is ours; all need a device to confirm):

- EarPods, mic to ear: 16 ms; AirPods using their own mic: 192 ms
  ([Hearing Review, 2017](https://hearingreview.com/2017/09/can-apple-airpods-used-hearing-aids/)).
- Android round-trip latency, 20 most popular phones: 39 ms average
  ([Android Developers Blog, 2021](https://android-developers.googleblog.com/2021/03/an-update-on-androids-audio-latency.html)).
- Bluetooth output alone: 155-220 ms for one pair of AirPods 2 on an iPhone 12
  mini ([Apple forum thread 679274](https://developer.apple.com/forums/thread/679274));
  244-484 ms on four Android phones
  ([SoundGuys, 2021](https://www.soundguys.com/android-bluetooth-latency-22732/)).

## Options

| Option | For | Against |
|---|---|---|
| (A) Duplex on the song host (RemoteIO bus 1, Oboe matched input) | One clock, lowest delay | Edits `native_playback_session.cpp:7346`, the service route and a new leaf: three files this work must not disturb (open PRs #183, #190; desktop semantics). The mic opens with every song. On iOS zCore's duplex format check also refuses the open ("Gate result"). **Rejected for now; kept as gated package 8** |
| (B) Separate input stream into `VoiceMonitorCapture`, mixed by `CommonVoiceMonitor` | The desktop mechanism; no edit to the session, the service or zCore; both phones stamp input and output on one clock (facts above); drift correction is tested on fake clocks | Adds the queue floor: about 16-21 ms at a 256-frame period before converter delay. **Chosen** |
| (C) App-owned RemoteIO input injected through the backend factory | Frees the iOS session options from zCore's lease check | A second real-time capture implementation beside zCore's 490 lines. **Rejected** |
| (S1) iOS session = today's capture set, exactly | The only set zCore's lease accepts; already shipped for training; brings the 5 ms buffer and its restore | Keeps HFP, A2DP, AirPlay and `defaultToSpeaker` enabled while monitoring. **Chosen**, with the route gate below |
| (S2) PlayAndRecord without HFP and `defaultToSpeaker` | The cleanest option set | Needs a zCore edit to `audio_input_ios_session.mm:155-162`. **Last resort, package 9** |

## Decision

1. **Mechanism: option B on both phones.** The phone bridges own one
   `CommonVoiceMonitor` over `sharedAudioService()` and
   `sharedVoiceMonitorCapture()`. The service, the session core and
   `voice_monitor_source.*` are compiled, not edited. `voice_monitor_client.*`
   gets one addition (decision 2). The song host stays output-only.
   Delay and drift work as on desktop: the output callback reads the history
   at its own presentation time minus the queue, at the output rate it
   measures from its timestamps (`voice_monitor_source.cpp:71-105`), so a
   constant offset becomes the queue and a rate difference up to 0.5 % is
   resampled away. On iOS both units run on one hardware clock, so the
   measured ratio should stay 1:1 and the copy path is used. On Android the
   two Oboe streams may sit on different clocks (phone mic with a USB
   headset); the same estimator covers it. When Android input timestamps are
   only callback estimates the delay figure is less exact, not the audio.
2. **Phone route gate, inside admission.** `native/playback/phone_monitor_policy.h`
   (new) is a pure function from platform route facts (output and input port
   kinds) to `allowed` or a typed reason: `route-speaker`, `route-bluetooth`,
   `route-wireless`, `route-car`, `route-unknown`. Allowed outputs: wired
   headphones or headset, line out, USB audio. Checking it only in the bridge
   is not enough (see the re-admission fact), so `CommonVoiceMonitor` gains an
   optional veto: `setRouteVeto(bool (*)(void*) noexcept, void*)`, consulted in
   `availability` and in `admit` before the existing checks. Null by default;
   desktop never sets it, so desktop behaviour is identical and its existing
   suites run unmodified. The phone bridge sets a veto that reads the current
   platform route and applies the policy. The bridge also checks before
   `begin`, calls `routeChanged()` from the platform route observers (the
   shared client only polls), and on refusal calls `end` and reports the
   reason.
3. **Input.** The route's default input: the headset mic when the wired route
   has one, otherwise the built-in mic (both phones). Channel 0, mono, added to
   left and right (`voice_monitor_client.h:109-110`). Android keeps
   VoicePerformance; no fallback preset in this record.
4. **iOS session (S1).** While monitoring is engaged the session is the capture
   set: PlayAndRecord / Measurement / HFP + A2DP + AirPlay + `defaultToSpeaker`,
   with the 5 ms buffer request. It is entered through the existing JS
   coordinator by a new **lease-only** entry: the same session, preference and
   lease steps, but the capture step is supplied by the caller, and the
   monitor supplies `VoiceMonitor.begin` and `end` instead of the native
   `startCapture` and `stopCapture`. The training `AudioInput` and its pitch
   analyzer are never created for monitoring, so the monitor's
   `VoiceMonitorCapture` is the one capture owner on the input (ADR 0017
   decision 4). `AudioInputSessionBridge.mm` is not edited. Training and
   monitoring exclude each other by the coordinator's single state
   (`ios-audio-input-session.ts:243`) and by zCore's single lease. The monitor's entry
   passes no device, `preferBuiltIn`, `preferCarPlay` or `fallbackToBuiltIn`:
   it takes the route's current input and can never reach the speaker
   override. A route that would need the fallback is a refusal. The options allow
   Bluetooth and speaker routes, but the gate (2) ends monitoring and leaves
   this session whenever the route is not wired or USB, so constraint "never on
   speaker or Bluetooth" is held by the gate, not by the option set. No
   voice-processing I/O.
5. **The song host is always closed before the session or lease changes and
   the song is always prepared again after it, on engage and on release.**
   This holds even when rate and device are unchanged, because the host
   refuses to start against a different session snapshot (facts). The step is
   serialized and runs before Play or after a pause the controller itself
   issued. Engage: release the song's native generation and park the shared
   output; the coordinator sets the session and takes the lease; inside the
   coordinator's capture step, after the lease
   (`mobile/src/ios-audio-input-session.ts:386-406`), the service inventory is
   refreshed (iOS lists an input only once one is active,
   `audio_host_ios.mm:314`; precedent `NativePlaybackBridgeSupport.mm:1254-1257`)
   and the monitor begins; the song is prepared again at the same position
   and plays if it was playing. Release mirrors it: release the generation and
   park; end the monitor first; then release the lease
   (`ios-audio-input-session.ts:435-457`) and restore the playback session;
   prepare again. The existing moved-route retry does not cover this
   (facts), so the playback coordinator gains one small explicit entry,
   "reopen around a session change", built from the release and prepare steps
   it already has. It is the only edit to `mobile/src/playback/native.ts` and
   must rebase over PR #190. The song's output configure is
   verify-only for as long as the **monitor lease** is held (from the
   coordinator's acquire to its release, not from `begin` to `end`): it does
   not call `setCategory`, and it verifies the capture triple instead of the
   playback one. A monitor that ended in the background with the lease kept
   therefore cannot let a cue rebuild (`mobile/src/playback/native.ts:3783`)
   write Playback under a running host. With no monitor lease it runs today's
   code and checks unchanged.
6. **Engagement rule.** Monitoring is engaged only when all hold: the toggle is
   on, the song plays on the native engine, the route passes the gate, mic
   permission is granted, the Player screen is in the foreground. Otherwise the
   session is the playback set exactly as today and no input stream exists.
   - Toggle changed while a song plays: step 5 runs; the gap is audible once
     and is as long as a song prepare.
   - Route change mid-song (unplug, Bluetooth connects): the host stops as it
     does today; the monitor ends with a reason and is not re-admitted on the
     new route; before the next Play step 5 releases the lease, returns the
     session to playback and prepares the song again.
     Re-plugging re-engages at the next Play, never mid-render.
   - Background or screen lock: the monitor ramps out and the input stream
     closes; the song keeps playing; the session and the lease are left alone
     until the song stops (rule 5), so the host's snapshot still matches. Foreground re-engages. No microphone runs in the
     background on either phone.
   - Interruption or media-services reset: monitoring ends; nothing resumes by
     itself.
   - Training or Audio Diagnostics wants the mic: monitoring is released first.
7. **Latency and buffer.** No number is promised. The iOS output period under
   monitoring is whatever the 5 ms request yields, read back after activation;
   Android keeps its opened burst. Expected floor at 256 frames and 48 kHz:
   768 to about 1000 frames, 16-21 ms, plus converter delay. Gates, measured on
   the test iPhone with a wired headset and a song playing:
   - M1 continuity: 10 minutes, zero missing history frames and zero dropped
     blocks after warm-up (`VoiceMonitorSourceStats`, `voice_monitor_source.h:62-67`).
   - M2 delay: reported queue at or below 30 ms. Above it, or if singers reject
     it, package 8 (direct path) is opened.
   - M3 song cost: no new xruns at the smaller period with a 16-lane song at
     changed tempo. If it fails, the buffer request is raised to 10 ms and M2 is
     re-read.
8. **Gain.** Phone slider -36 to +24 dB, default 0 dB, clamped by the client's
   -60 to +36 (`voice_monitor_client.h:59-60`). The voice sits under the service
   master and its ceiling. No private limiter.
9. **Pitch meter.** Not in this record. The Player has no pitch meter; the
   capture owner already has a delivery tap for a second consumer
   (`voice_monitor_source.h:105-112`, `:118`) when one is wanted.
10. **UI.** In the Player's "Song output" sheet (`mobile/src/ui/SongOutput.tsx`),
    under the song level: a "Hear my voice" switch, a level slider and a voice
    meter. Preference: its own key `singz.playback.voice-monitor`, format 1,
    `{ enabled, gainDb }`, per device, default off (own key for the reason at
    `mobile/src/playback/preferences.ts:6-12`). States shown under the switch:
    | State | Switch | Line shown |
    |---|---|---|
    | Wired or USB, engaged | on | delay in ms |
    | Speaker, receiver | disabled, keeps its saved value | "Plug in wired headphones to hear yourself" |
    | Bluetooth, AirPlay, car | disabled | "Not available on wireless headphones: the delay is too long" |
    | Song on the legacy player (`engine.kind === 'legacy'`, `playback/backend.ts:168`) | disabled | "Not available for this song" |
    | Permission denied | off | "Microphone access is off" with a Settings link |
    | Lost mid-song | on, not engaged | the route line above |
    The bundled sample plays on the legacy player (facts), so App Review sees the
    "not available for this song" row. Every string is a `phone.player.monitor.*`
    key in all 15 locales. The mic purpose string and the Audio Diagnostics
    sentence "mic audio is never played back" are rewritten in the same PR.
11. **Permission.** Requested only from the switch's own tap, never at app or
    song start. Denied: the switch returns to off, the saved preference stays
    off, the row shows the Settings link; no second prompt. Revoked while on:
    monitoring ends with reason `permission`.
12. **Release flag.** `mobile/src/playback/voice-monitor-availability.ts`
    states per platform whether the switch is shown to users. Both platforms
    start `false`; a platform is turned on only by the device evidence in
    "Merge evidence". The flag is also what keeps the switch and the mic
    prompt off App Review's path: the bundled sample is a legacy song only
    until ADR 0019 makes it native, so the "not available for this song" row
    is not a lasting guard.
13. **Takes are out of scope.** Recording needs the take writer moved out of
    the Electron addon, the conform step, storage, a library UI and sync rules;
    ADR 0016 makes a take a playback lane, which on phones belongs after ADR
    0019. Issue #136 keeps its recording half open under a new record. This
    design keeps the one-capture rule: a take joins the same capture owner
    (`VoiceCaptureUser::Take`, `voice_monitor_source.h:118`).

## Gate result (2026-12-17): two units confirmed on a device

The first gate for the iOS bridge was "output host plus the monitor's own
input unit run together under the capture session". Results, all muted, same
capture session and lease, no training `AudioInput`:

| Run | Where | Result |
|---|---|---|
| Two units, lease first | Simulator | Input unit failed to initialize (-10851). The build host has no audio input device, so the simulator's input hardware format is 0 Hz; the input unit alone fails the same way. The simulator result says nothing about the design |
| Input unit alone | iPhone (iOS 27.2), built-in mic and speaker, 256-frame I/O | Passed: 10 s, every timestamp hardware-valid and monotonic |
| **Two units, lease first** | Same iPhone | **Passed**: output-only song host and `VoiceMonitorCapture`'s input unit under `CommonVoiceMonitor` ran 65 s; hardware-valid monotonic timestamps on both; input period 256; the output generation did not change at `begin` |
| Lease acquired after the host opened | Same iPhone | Start refused ("iOS audio route changed before RemoteIO started"), as decision 5 expects |
| One duplex host | Same iPhone | Open refused by zCore's own format check (`audio_host_ios.mm:420-428`): it read 2 channels at 0 Hz for the input against the 1-channel 48 kHz session |

A partial run on a second iPhone model agreed. Receipts are kept outside the
repository.

**Decision: the iOS mechanism is the two-unit design of decisions 1, 4 and 5.**
The facts line calling that combination unverified is now settled for the
built-in route; the wired route is part of the device check.

**Duplex was considered and is not taken.** While the simulator failure was
unexplained, one RemoteIO for both directions (the song host opened with the
leased input, voice copied from `block.input` in the same callback) was drafted
as the fallback. On the device it does not open: zCore's duplex path rejects
the input format before initializing. That is a zCore check, not a proven
hardware limit, but lifting it is a zCore change (a submodule change, then a
zCore release and a pin bump here), and it would also need edits to the
service and the session core. Duplex stays what option A says: a later, gated
package, now known to need zCore work first.

**The simulator cannot exercise capture on a host without an audio input.**
The automated driver therefore runs on a physical iPhone; the simulator covers
only the UI states and the route refusal (see "Tests" and "Merge evidence").

## Android amendment (2026-12-17): engage after the song starts

Nothing here has run on a device; both release flags stay off.

Facts. The Android monitor needs the song's output host open: no routed
output is reported unless the host is Open or Running
(`mobile/native/bindings/android/voice_monitor_jni.cpp:260-270`), a missing
output reads as `route-unknown`
(`VoiceMonitorModule.kt:231-245`, `audio/VoiceMonitorRoutePolicy.kt:55`) and
`nativeBegin` refuses it (`voice_monitor_jni.cpp:360-362`). Android opens the
host inside Play (`mobile/src/playback/native.ts:4065`, `:4089`), after the
controller's `beforePlay` (`mobile/src/ui/PlayerScreen.tsx:297`, `:303`). A
reopened or parked output gets a new generation
(`native/playback/shared_audio_service.cpp:468`, `:988`), which ends a running
monitor (`voice_monitor_jni.cpp:294-300`, `:388-391`). iOS prepares the host
before Play and is not changed by this amendment.

Decision, Android only (the controller's `changesSession === false`):

1. **Engage on the playing edge.** The controller follows the song backend
   (`backend.subscribe`, `mobile/src/playback/backend.ts:209`) and, each time
   `playing` turns true, runs one queued step: if it believes the monitor is
   engaged it first asks the module (`status`) and drops a monitor the reopen
   ended, without a line; then it evaluates and begins. `beforePlay` returns
   without a module call. `begin` is issued only while the song is playing:
   a tap before Play, or a return from the background to a paused song, saves
   the choice and waits for the edge. A monitor that is running stays through
   a pause, as before.
2. **No re-engage from an end event.** A monitor the module ends while the
   song plays (unplug, a route change) stays ended until the next Play, as in
   decision 6. An end while the song is not playing shows no `device-lost`
   line: the route line says what is true, and the next Play engages again.
   This does not depend on which Plays reopen the host.
3. **Route facts with no output open.** `routeFacts` may then only say what
   cannot work: with no wired or USB sink connected it answers
   `route-bluetooth` (a Bluetooth sink is connected) or `route-speaker`;
   otherwise it answers no refusal (or `no-input`). It never promises a route:
   `begin` and its route check keep reading only the opened host
   (`VoiceMonitorModule.kt:168-169`; `routeFacts` takes the idle path at
   `:142-148`, `audio/VoiceMonitorRoutePolicy.kt:28-37`), so with wired and Bluetooth both
   connected the switch is usable and the refusal appears after Play. Same
   keys and reasons as today; no new string.
4. **Audio.** The voice joins a playing song one bridge round trip and one
   input-stream open after it starts (expected a few hundred ms, unmeasured);
   accepted. `begin` on a running host does not reopen it
   (`native/playback/voice_monitor_client.cpp:110`,
   `shared_audio_service.cpp:444-454`) and the voice ramps from zero over 128
   frames (`voice_monitor_client.h:57`, `:91-103`), so no click is expected.
   Whether opening the input stream disturbs a running output on a given
   phone is for the device run.

Changes: `mobile/src/playback/voice-monitor.ts` (the edge step, the
`beforePlay` return, the playing condition on `begin`, the quiet end);
`VoiceMonitorRoutePolicy.kt` gains a pure `idleRefusal` and
`VoiceMonitorModule.routeFacts` uses it when no output is open. The JNI
changed in two places and not in `begin` or the admission veto: the input
close waits at most 2 s for in-flight Oboe callbacks and aborts if they have
not quiesced (`voice_monitor_jni.cpp:46-53`, called at `:190`), and the
module's reasons carry the iOS labels (`route-bluetooth`, `route-wireless`,
`permission`, `route-unknown`; `:239-253`).

Tests, each with its reversal: jest on a module fake that refuses the route
and `begin` while no host is open (first Play engages after the edge and
`beforePlay` reaches no module method; a tap before Play prompts, saves and
begins nothing; a reopen that ends the monitor is engaged again at the edge
in both orders of event and edge; pause and resume issue no `end` or `begin`;
an unplug mid-song is not begun again; the switch off reaches no module
method at the edge; iOS never subscribes). JVM: the `idleRefusal` table, and
`begin` not reading it.

## Slices

- **PR 1: iPhone.** Shared policy and build membership, iOS bridge and session
  intent, controller, UI, strings, tests. The reporter's case.
- **PR 2: Android.** Bridge, Kotlin route facts and lease, link the monitor
  targets. Merges with the flag off (decision 12): no Android device is
  available.
- **Later, separate record:** takes on phones.

Packages:

| # | Content | PR |
|---|---|---|
| 0 | Read-only inventory (done) | - |
| 1 | Route policy, null-by-default admission veto, phone build membership | 1 |
| 2 | iOS bridge and session intent (two units; its gate passed on a device) | 1 |
| 3 | Controller, preference, lease-only entry, reopen around a session change | 1 |
| 4 | UI, strings in 15 locales, purpose strings | 1 |
| 5 | Device driver on a test iPhone, simulator UI driver, assisted checks; the flag turns on in a follow-up commit after those checks | 1 |
| 6 | Android bridge | 2 |
| 7 | Android controller wiring | 2 |
| 8 | Direct path on the song host, only if the delay gate fails; on iOS it needs package 9-style zCore work first | gated |
| 9 | zCore session option set, last resort | gated |

## ADR 0019

0019 is unmerged and proposed; this record lands first and must not wait.

- 0019 reserves a `songWithInput` intent and says HFP, `defaultToSpeaker` and
  Measurement "are not inherited" by it. This record decides that intent's set
  and it **is** the capture set, because zCore's lease accepts nothing else.
  0019 yields on that sentence when it rebases.
- This record yields on ownership: it adds no code that sets category, mode,
  options or activity. The writer stays the existing coordinator; what is new
  is a second kind of lease holder (the monitor, through the lease-only entry)
  and a native configure that is verify-only under that lease. When 0019 WP6
  moves all writers to one native owner, monitoring moves with `capture`, and
  rule 5 (close, change, prepare again) becomes the owner's "park, set,
  reopen" step.
- Both edit `NativePlaybackAudioSession.{h,mm}`, `NativePlaybackAudioSessionPolicy.mm`
  and `ios-audio-input-session.ts`. 0019 WP6 rebases over this record's merged
  change. S2 (a cleaner option set) is best done there, with the zCore edit it
  needs.

## ADR 0017 on iOS

This record **qualifies ADR 0017 decisions 2 and 10 on iOS**. 0017 says the
song host is never reopened for monitoring, monitoring never retunes a song
output, and a song period is never shrunk for it. On iOS the session is
process-global and the output host cannot survive a category or lease change
(facts), so engaging or releasing closes and reopens the song host, and the
song then runs at the buffer the capture session negotiates (the 5 ms
request). The qualification is limited to those two moments: while monitoring
stays engaged, a song joins, leaves and re-prepares without touching the
session, as in 0017. Android is not affected: its input stream is independent
of the song output and 0017 holds as written.

## Consequences

- Monitoring ships on the desktop mechanism with no change to zCore, the
  session core or the service, and one null-by-default veto in the monitor
  client.
- A song with monitoring on runs under PlayAndRecord / Measurement at a smaller
  buffer. Song level, tone or CPU may differ from the off state; M3 and the
  device check measure it. With the switch off nothing differs.
- Toggling mid-song on iOS costs one audible gap the length of a song prepare.
- The iOS mic indicator should be lit only while the monitor is engaged
  (unverified, risk 7).
- The desktop classifier marks wired phone routes "delayed" and adds a
  virtual-route warning (`voice_monitor_client.cpp:170-172`, `:206-210`). The
  phone UI ignores both and shows its own route line and the ms figure.

## Risks

1. **The re-prepare entry in `native.ts`.** It is new control flow in a file
   two open PRs edit. It is kept to one method built from existing steps, and
   its jest test fails when the release or the prepare is skipped.
2. **Wired output under `defaultToSpeaker`.** Research cites Apple's text that
   it may keep a plugged headset from taking the route. Training already runs
   this set with wired routes classified (`audio_input_ios_session.cpp:11-12`),
   but the device check must show the song stays in the headset. If not: package 9.
3. **Measurement mode may lower the song level.** Device check; a level trim
   under monitoring is the fix, not a mode change (the lease forbids it).
4. **Queue delay.** If M2 fails, package 8 edits the files this record avoided,
   and on iOS it first needs zCore's duplex format check changed ("Gate result").
5. **Android is unrun.** Silent VoicePerformance on some devices (research,
   Honor and MediaTek) is unhandled until a device run.
6. **Lightning.** The iPhone available for the device run is USB-C. The
   reporter's route (an iPhone 14 with regular Lightning headphones with a mic,
   App Store build) is confirmed only by the reporter after release.
7. **Background.** Whether iOS keeps the mic indicator lit under PlayAndRecord
   with the input unit closed is unverified.

## Tests

Each has a negative control: a deliberate reversal that makes it fail.

- Route policy table: every port kind to its reason (`ctest`, host).
- Re-admission: on a fake backend whose inventory still lists the previous
  output UID (otherwise the service's lost-output guard fires first), a reopen
  onto a built-in output with the veto set renders zero voice frames and
  reports the reason; the same test without the veto shows today's `admit`
  letting the voice through.
- Desktop unchanged: `voice_monitor_client_tests`, `voice_monitor_source_tests`,
  `voice_monitor_client_clock_tests`, `voice_monitor_waveform_tests` and
  `tests/tooling/voice-monitor-rt-include.test.cjs` pass with no existing case
  edited; the veto cases are added.
- Off state inert, iOS: the session policy test asserts the playback intent
  applies and verifies Playback / Default / 0 exactly as before, and that under
  a monitor lease the configure never calls `setCategory`, including after the
  monitor itself has ended.
- Off state inert, Android: with the switch off the bridge opens no input
  stream and the playback open request is byte-equal to today's.
- Controller (jest): engagement rule, each state of the table, transitions only
  while not rendering, background, permission denied, legacy song.
- Build membership: `check-native-component-sources.js` and the pod sync accept
  the new manifest list and reject an unlisted file.
- i18n: `mobile/__tests__/i18n.test.ts` over 15 locales.
- Reopen around a session change (jest): engage and release each release the
  generation before the session call and prepare again after it; a start
  against the old generation is never issued.
- Lease-only entry (jest): the monitor's acquire calls `acquireLease` and never
  the native `startCapture`; Training's acquire is unchanged.
- Device driver, on a dedicated test iPhone with a wired headset left plugged
  in and microphone permission granted once to a stable bundle id, run muted
  (monitor gain at minimum and master muted; the voice peak is read before
  gain and master, `voice_monitor_client.h:100-115`): engage on the real wired
  route, voice peak above zero, song position advances, M1 counters flat,
  switch off restores the playback triple and closes the input.
- Simulator driver: UI states of the table, and the refusal on the simulator's
  speaker route (no engage, no session change). It opens no capture, so it
  runs on a host without an audio input.

## Merge evidence

| Slice | Required to merge | Required to show the switch to users | Deferred |
|---|---|---|---|
| PR 1 iPhone | CI green; host `ctest`; jest; i18n; simulator UI driver; device driver on the test iPhone (wired headset plugged in, no person) | The device driver's M1-M3 on the wired route, plus one assisted check by a person: voice heard and song in the headset at a sane level, unplug mid-song ends monitoring with no voice on the speaker, a Bluetooth headset connecting is refused, the lock screen closes the input while the song continues. Port types and results recorded in the private handbook | Lightning headphones (reporter); 3.5 mm adapters |
| PR 2 Android | CI green (all ABIs compile and link); host `ctest`; Kotlin and jest unit tests | A device run per the `singz-dev` handbook: wired 3.5 mm or USB-C, M1, measured delay, unplug | Everything on a device |

PR 1 merges with its flag off; the flag turns on in a follow-up commit once the
assisted run has passed. No Android device is available, so PR 2's flag stays
off.

## What this unblocks

Issue #136's first half on iPhone; Android one device run away; takes on phones
on the same capture owner; the `songWithInput` intent for ADR 0019 WP6.

## Open

- Owner, after the device run: accept the measured delay or open package 8.
- Not settled: the two-unit design on a wired or USB route (the gate ran on
  the built-in route); how often Android input timestamps are only callback
  estimates (device only).
