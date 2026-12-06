# The native playback bridge contract

The C++ playback core (`native/playback/`) is driven by TypeScript across three
different bridges: the iOS React Native module, the Android one, and the
Electron addon on the desktop. They share a core and a great deal of intent,
and they are **not** the same interface. This file states what actually
crosses, in which direction, in what units, who is allowed to reject what, and
where the three disagree on purpose.

It is a description of the code as it stands, not a design proposal. Every
claim here is pinned by a test — the surfaces by
`tests/shared/native-playback-bridge-manifest.json`, the shared behaviours by
`tests/shared/native-playback-agreement-cases.json`. Both files are read by
more than one language: the manifest by the two mobile packaging suites, a
vitest over the Electron addon and a native ctest; the agreement cases by that
ctest and a vitest. If this document and the code ever disagree, one of those
two files is wrong as well, and fixing it is part of the change. See
**Changing the contract** at the end.

Line numbers drift. Every reference names the identifier too, so it can be
re-found after it moves.

- The phone surface: `mobile/src/playback/native.ts` (parsers, wrapper,
  request builders) over `NativeAudioRuntime`.
- The iOS bridge: `mobile/ios/FolderAccess/NativeAudioRuntimeBridge.mm` →
  `NativePlaybackBridgeSupport.mm`, `NativePlaybackBridgeSchema.mm`,
  `NativePlaybackBridgeResult.mm`.
- The Android bridge:
  `mobile/android/app/src/main/java/com/singzplayer/NativeAudioRuntimeModule.kt`
  → `playback/NativePlaybackBridgeSchema.kt` → `split/SingzCore.kt` →
  `mobile/native/bindings/android/native_playback_jni.cpp`.
- The desktop: `native/electron/playback_addon_bridge.cpp` → `CaptureOwner` in
  `src/main/capture.ts` inside `audio-service.ts` → asynchronous process RPC
  in `audio-process.ts` → IPC in `src/main/index.ts` → `src/preload/index.ts` →
  `src/renderer/src/audio/desktop-native-playback.ts`.
- The core: `native/playback/native_playback_session.h` / `.cpp`,
  `playback_cue_plan.{h,cpp}`, `native_playback_graph_document.{h,cpp}`.

## 1. How the two phones and the desktop differ, in one paragraph each

**iOS** boxes every number as an `NSNumber` and never as text. That is not
style: `NSJSONSerialization` is not correctly rounded, so a double that
crosses as a string is a different double on arrival — the `mlGridJson` bug
cost 49 of 2041 probabilities their last bit. The comment at
`NativePlaybackBridgeSupport.mm` (`SingzNativePlaybackLanePeaks`, ~:977) says
so at the one place it would be tempting. Consequence: `uint64` counters
degrade to doubles, and the schema's JS-safe-integer gate is what keeps that
honest.

**Android** builds one JSON line in C++ (`appendStatus`, `resultJson`,
`appendCleanup`, `unloadJson`, `capabilityJson` in `native_playback_jni.cpp`),
crosses it as a `String`, and parses it in Kotlin with `org.json`, where every
`Number` becomes `putDouble` (`NativeAudioRuntimeModule.kt`, `putJson`). Text
is safe here because Kotlin's parser *is* correctly rounded. Doubles are
written `%.17g` by `appendDouble` (~:141) with non-finite coerced to zero, and
strings are escaped to pure ASCII by `appendQuoted` (~:66) so `NewStringUTF`
can never be handed invalid UTF-8.

**The desktop** has no such loss: `setCounter` and `setSignedCounter`
(`playback_addon_bridge.cpp` ~:77, ~:82) render 64-bit integers as **decimal
strings**, which is why every 64-bit counter in `DesktopPlaybackStatus` is
typed `string` — the 32-bit ones stay `number` — and `generation` becomes a
`bigint` only inside
`src/main/capture.ts` (`parseGeneration`). Inbound, `exactU64` accepts a
`napi_bigint` or a number no larger than 2^53−1.

## 2. Gates

A bridge is usable only when every one of these matches. The phones check all
of them in `parseNativePlaybackCapability` (`mobile/src/playback/native.ts`);
the desktop replaces the whole set with one capability string.

| gate | value | phones | desktop |
|---|---|---|---|
| `interfaceVersion` | `3` | `NATIVE_PLAYBACK_INTERFACE_VERSION` | not used |
| `playbackContractVersion` | `2` | `NATIVE_PLAYBACK_CONTRACT_VERSION` | `DESKTOP_PLAYBACK_CONTRACT_VERSION` |
| `playbackBuild` | `singz.native.playback-session.anchored-preview.v4` | `NATIVE_PLAYBACK_SESSION_BUILD` | `DESKTOP_PLAYBACK_CAPABILITY` |
| `buildId` (iOS) | `singz.ios.zdsp_runtime.phase-ios-q32-time-pitch-v3` | `NATIVE_PLAYBACK_RUNTIME_BUILDS` | — |
| `buildId` (Android) | `singz.android.zdsp_runtime.phase-android-q32-time-pitch-v3` | same | — |
| eight capability booleans | all `true` | `graph`, `audioHostAdapter`, `playbackSession`, `playbackCleanupProof`, `playbackHandoffLease`, `playbackTransport`, `scheduledCues`, `timePitch` | — |
| `playbackSwap` | `true` on both phones today | read, **not gated**: a `false` (an older binary) keeps native playback and makes every cue, training or pitch change a stop → prepare → start instead of a seam | — |

`playbackBuild` is the core's own `nativePlaybackSessionCapabilityTag()`
(`native_playback_session.cpp`), so all three bridges get it from one place.
All three bridges reject a `playback` block whose `version` is not `2`
(`parsePlayback` in `playback_addon_bridge.cpp`, and the two
`NativePlaybackBridgeSchema` files). The desktop goes further and **refuses a
prepare whose `capability` field does not equal its own build tag**
(`parseConfig` in `playback_addon_bridge.cpp`) — the only capability-tag
refusal anywhere.

`ownership: "coordinated"` and `activation: "experimental-4c"` are published
by both phone bridges and **read but never gated** by the parser
(`native.ts`, `parseNativePlaybackCapability`). They are labels. Treat them as
documentation that happens to travel on the wire.

### Codec gate

`mediaCodec` carries `{abiVersion, formatMask, dynamicallyLinkedFfmpeg,
runtimeVersion, capabilityTag}`. `abiVersion` must be `1`, and
`nativeMediaCodecIsValid` (`native.ts`) accepts exactly three shapes and
nothing between them:

| shape | mask | ffmpeg | tag | runtimeVersion |
|---|---|---|---|---|
| native | `0x007` | false | `singz-prepared-audio-fd-wav-flac-mp3-v2` | empty |
| base (before native MP3) | `0x003` | false | `singz-prepared-audio-fd-wav-flac-v1` | empty |
| full matrix | `0x1ff` | true | `singz-prepared-audio-fd-ffmpeg-full-matrix-v3` | non-empty |

**native** is every build since zcore gained its own MP3 decoder
(`third_party/zcore/zcore/src/media/mp3_streaming_source.cpp`, over the vendored MIT-0 dr_mp3 —
`third_party/native/dr_mp3/README.md`): WAV, FLAC and MP3 with no FFmpeg at
all, so an unsplit phone song's `song.mp3` or an MP3 custom track plays and
streams on the native graph. MP3 is native on FFmpeg builds too; FFmpeg keeps
the codecs zcore has no decoder for. **base** is no longer produced by any
build; it stays accepted so a stale binary under a newer JS bundle (Metro over
an old install) reads as the WAV/FLAC build it is, and its MP3 lanes stay on
the legacy engine through the per-extension bits below.

The desktop reaches the same tiers differently: its capability is assembled in
main (`playbackCapability` in `src/main/capture.ts`), which offers **native**
only when the loaded addon's `playbackStatus().mediaCodecTag` — the addon's own
`decodedAudioCapabilityTag()` — says so, and **base** otherwise.

A third tag exists in C++ and no TypeScript parser accepts it:
`singz-prepared-audio-fd-ffmpeg-partial-runtime-v2`
(`third_party/zcore/zcore/src/media/decoded_audio.cpp`). A partial-ffmpeg build therefore reads
as "no native playback" on both facades. That is deliberate; it is recorded
here so nobody re-derives it from a silent decline.

Per-extension bits (`codecSupportsExtension` in `native.ts`, against
`third_party/zcore/zcore/include/zcore/media/decoded_audio.h`): wav `0x001`, flac `0x002`, mp3
`0x004`, **m4a needs both** AAC `0x008` and ALAC `0x010`, aac `0x020`,
ogg/oga `0x0c0`, opus `0x080`, aif/aiff `0x100`.

## 3. Methods

### The phones: sixteen, same name, same arity

This is a rule, not an observation. **A native method whose arity disagrees
with JavaScript is never dispatched and never says so** — no work, no error,
no red box, just an app that looks healthy. `mlGrid` shipped that way on iOS
for ten minutes of confusion. Arity below counts what JavaScript passes; the
promise pair (iOS `resolver:`/`rejecter:` segments, Android's trailing
`promise: Promise`) is excluded on both sides.

| method | arity | argument |
|---|---|---|
| `status` | 0 | — |
| `session` | 0 | — |
| `prepare` | 2 | generation, request |
| `configureOutputSession` | 1 | generation |
| `openOutput` | 1 | generation |
| `start` | 1 | generation |
| `stop` | 1 | generation |
| `transport` | 2 | generation, command |
| `setControl` | 2 | generation, control |
| `previewClick` | 2 | generation, sound (`0` ordinary, `1` accent) |
| `lanePeaks` | 1 | generation |
| `unload` | 1 | generation |
| `unloadRetainingLanes` | 1 | generation |
| `positionNow` | 0 | — (**synchronous**) |
| `suspendOutput` | 1 | generation — the background park's hold |
| `resumeOutput` | 1 | generation — its release |

`positionNow` is the player's clock and the one **synchronous** method: it
answers on the JS thread out of the core's lock-free publication rather than
resolving a promise through the control queue. That changes how its arity is
counted — there is no resolver/rejecter pair to discount — so the manifest
records `synchronous` as part of a method's identity, and both bridges must
agree on it as well as on the name and the count. iOS spells it
`RCT_EXPORT_BLOCKING_SYNCHRONOUS_METHOD`, Android
`@ReactMethod(isBlockingSynchronousMethod = true)`.

`suspendOutput`/`resumeOutput` hold and release a parked song's stream while
the app is in the background. iOS never calls them (it keeps rendering in the
background by decision) and its host refuses them, but the surface is the same
on both bridges; on Android the release requires audio focus, like `start`.

iOS additionally exports `codecTargetProof` (arity 0) behind
`#if defined(SINGZ_CODEC_TARGET_PROOF)`; Android's equivalent lives on
`SingzCore`, not on this module, so it is outside the shared surface. Android
additionally exports `debugAudioFocusChange` (arity 1), a debug-build-only
door onto the focus listener that `focus-loss-android.cjs` drives; a release
build refuses it. Both are listed apart in the manifest (`iosOnly`,
`androidOnly`) so neither widens the shared list.

The TypeScript wrapper (`nativePlaybackBridge` in `native.ts`) requires ten of
the sixteen to exist and refuses the whole module otherwise. **Six are
optional**, each with a defined fallback, because each was added after a
shipping build: `session()` falls back to `status().session`, `lanePeaks()`
resolves `null`, `unloadRetainingLanes()` falls back to `unload()`,
`positionNow()` falls back to the polled clock, and without
`suspendOutput()`/`resumeOutput()` a backgrounded park renders silence through
an open stream instead of holding it. In every case an old binary
degrades rather than breaks — it loses lane parking, or reads its position
from the poll instead of the core — which is the point, but it also means the
degradation is silent. If a phone seems to have lost a capability rather than
playback, this list is where to look first.

`session()` exists because `status()` re-enumerates the output devices on
every call, and the poll wants only the session block. Asking the phone where
it is rather than what it is is the whole point of the method — and since
`positionNow()` took over the playhead, the poll runs about once a second
instead of several times.

There are 25 JNI symbols behind these, not 16: `nativePlaybackClaim` and
`nativePlaybackRequestCancellation` have no
`@ReactMethod`: they are reached through `prepare` and cancellation, and appear
only in the JNI surface below.

### Android's JNI surface

Twenty-five of the 44 `external fun` declarations in `split/SingzCore.kt` are
the playback surface. The other 19 are the splitter, analysis and the
audio-host and capture inventory — served by `Java_`-prefixed symbols, all in
`singz_core_jni.cpp` bar `nativeCodecTargetProof`, which has its own
`codec_target_proof_jni.cpp`. One of them, `replaceAudioHostDevices`, is on
the playback path: `refreshHostInventory` calls it from both `status` and
`prepare`. The playback
twenty-five are registered
dynamically by `RegisterNatives` in `JNI_OnLoad`
(`native_playback_jni.cpp`) — for playback there are deliberately **no**
`Java_…`-prefixed symbols. Registration is atomic: any mismatch fails
`JNI_OnLoad` outright
rather than surfacing at the first call. The manifest pins both lists and that
they are equal, because a rename on one side alone is a crash at load, not a
compile error.

### The desktop: a different contract

Nineteen addon exports: sixteen have an IPC channel and preload method, one
is internal to main, and two are dormant.

| export | IPC channel | preload |
|---|---|---|
| `preparePlayback` | `audio-host:playback-prepare` | `prepareDesktopPlayback` |
| `openPlaybackOutput` | `audio-host:playback-open` | `openDesktopPlayback` |
| `startPlayback` | `audio-host:playback-start` | `startDesktopPlayback` |
| `pausePlayback` | `audio-host:playback-pause` | `pauseDesktopPlayback` |
| `resumePlayback` | `audio-host:playback-resume` | `resumeDesktopPlayback` |
| `stopPlayback` | `audio-host:playback-stop` | `stopDesktopPlayback` |
| `seekPlayback` | `audio-host:playback-seek` | `seekDesktopPlayback` |
| `setPlaybackLoop` | `audio-host:playback-loop-set` | `setDesktopPlaybackLoop` |
| `clearPlaybackLoop` | `audio-host:playback-loop-clear` | `clearDesktopPlaybackLoop` |
| `reanchorPlayback` | `audio-host:playback-reanchor` | `reanchorDesktopPlayback` |
| `setPlaybackLane` | `audio-host:playback-lane` | `setDesktopPlaybackLane` |
| `setPlaybackMasterGain` | `audio-host:playback-master` | `setDesktopPlaybackMasterGain` |
| `previewClick` | `audio-host:preview-click` | `previewDesktopClick` |
| `playbackStatus` | `audio-host:playback-status` | `desktopPlaybackStatus` |
| `presentationQuery` | **none (internal)** | **none** |
| `unloadPlayback` | `audio-host:playback-unload` | `unloadDesktopPlayback` |
| `unloadPlaybackRetainingLanes` | **none** | **none** |
| `playbackLanePeaks` | **none** | **none** |
| `measurePlaybackLanes` | `audio-host:playback-measure` | `measureDesktopPlaybackLanes` |

`measurePlaybackLanes` is the one export with no phone counterpart at all,
and the second promise-returning one (the manifest pins both as
`synchronous: false`): the desktop open's **lane measure**, which reads every
lane once through the streaming source on a worker and answers with the
header, the lane waveform's peaks, the seek bar's envelope and the whole-lane
RMS (`native/playback/lane_measure.h`), so a song native playback will play
is put on screen without Chromium decoding it first. The phones never
needed it — they open on the project doc and let the feeder's background
pass draw the bar. Its shape is under `laneMeasure` in the manifest and in
§6 below.

`unloadPlaybackRetainingLanes` and `playbackLanePeaks` are **dormant**:
compiled, exported, reachable by nothing. For
lane parking the core says so itself — `NativePlaybackLaneRetention`,
`native_playback_session.h:133-137`, "LIVE ON THE PHONES, DORMANT ON THE
DESKTOP". Nothing vouches for `playbackLanePeaks` that way; it simply has no
caller. Naming both here is the point, since an export with no caller is
otherwise indistinguishable from one whose caller was deleted by accident.

Two further IPC channels have no *dedicated* addon export:
`audio-host:playback-providers` and `audio-host:playback-capability` are
served from main-process state, which `src/main/capture.ts` assembles by
calling `audioHostProviders` and `playbackStatus`.

Absent on the desktop entirely: `session`, `configureOutputSession`,
and any training toggle. The desktop's transport is per-command
rather than one `transport(command)` call, and its `mediaCodec` block is
assembled in TypeScript (`capture.ts`) rather than read from the addon.

### Desktop idle click preview and training route latency (ADR 0015 WP1b)

Desktop `previewClick(accent, gain)` is a shared-service client, independent of
song generation. Accent is boolean and gain is the metronome's linear 0..4
client level. It opens the selected common output when idle and renders while
a song is paused, without advancing that song or changing the host's buffer
policy. Sixteen queued/active 55-ms one-shots are the total bound; overflow
returns `queue-full`. Invalid input returns `invalid-configuration`; output
failure returns `output-unavailable`. The renderer returns a typed failure and
never falls back to Chromium after a native refusal. The temporary legacy
preview remains only when the native entry and native owner are both absent.

`PreviewClickMixer` prepares ordinary/accent PCM at 48 kHz using the timbres
in §10 and interpolates it at the current output rate. Queue and voices have
fixed storage; the callback neither allocates nor locks. Its client level is
applied before the shared service master ramp and final ceiling, so app volume
is applied once. `trainingCueStatus().previewClicks` publishes decimal-string
enqueued/started/completed counters and numeric pending count independently of
song lifetime. The hardware driver is `tests/e2e/idle-click-preview-smoke.cjs`.

`trainingCueStatus().routeLatency` is an immutable ADR 0004 snapshot projected
from one native host status, or null when no live output exists. It carries
interface version, V1 struct size, route generation, platform-reported provenance, confidence, flags,
measurement time, automatic/render/external/user-trim nanoseconds and the
native-composed `graphToAudibleNs`; all 64-bit values cross as decimal strings.
Native uses `composeRouteLatency` with `AutomaticComplete`, so explanatory
components are never added twice. Scheduling requires a snapshot and returns
that same object with its cue receipt. Training's audible deadlines use only
`graphToAudibleNs / 1e9`, including any already-composed signed trim; no
Chromium `outputLatency` or `baseLatency` participates.

## 4. What goes down

### `prepare(generation, request)`

Fourteen fields, of which four are required — `lanes`, `outputDeviceUid`,
`outputChannels` and `sampleRate`. Units are stated because half of
them are frames and half are seconds, and the two are only interchangeable
once a sample rate is fixed.

| field | unit | bound | required |
|---|---|---|---|
| `lanes[]` | — | 1..16, each `{id, path, gain, muted, solo}` | yes |
| `lanes[].gain` | linear | 0..4 | no (defaults 1 on the phones) |
| `outputDeviceUid` | — | ≤1024 bytes (desktop) | yes |
| `outputChannels` | channel indices | 1..64 entries, each <64, no duplicates | yes |
| `sampleRate` | Hz | ≥1; the desktop additionally clamps to 8000..384000 | yes |
| `maximumFrames` | frames | 1..8192; default 4096 | phones no, desktop **yes** |
| `bufferFrames` | frames | `0` = let the host choose; 0..8192 (desktop) | phones no, desktop **yes** |
| `masterGain` | linear | 0..4 | phones no, desktop **yes** |
| `maximumRetainedBytes` | bytes | 1..2^53−1 | no |
| `handoffLease` | token | ≥1, JS-safe; omitted when zero | no |
| `playback` | — | `{version: 2, transport, cues}` | phones no, desktop **yes** |
| `training` | — | see below | no |
| `preparedStartProjectFrame` | project frames, signed | JS-safe | no |
| `initialTransport` | — | `{state: playing\|paused, loop?}` | no |
| `swapFromGeneration` | generation | the generation this prepare replaces as a seam on its running stream; `0`/absent = a fresh start. One more positional JNI argument on Android; a config key on the desktop | no |
| `streamLanes` | bool | play the lanes straight out of their FLAC instead of decoding first (`config.streamLanes` in the core); absent = decode. A `parseBool` on iOS, a `jboolean` on Android, an optional bool config key on the desktop — the desktop bridge did not accept it until 0.21.1, which is why the desktop decoded six lanes for seconds on a Play the graph prepared ahead could not serve. The desktop sends it by default on macOS and Windows (`desktopStreamLanesPreferred`); Windows joined once the streaming source's `readAt` became a positioned `ReadFile` — the prepare dups a second descriptor per lane for the waveform pass, and seek+read on the shared file position was a race between the two threads | no |
| `graphDocument` | — | `{format: 1, engine: "singz-dsp", nodes, connections}` | no |

Desktop `setPlaybackMasterGain(0, gain)` updates the process-wide shared-service
master even without a song and never opens a device. Positive generations keep
the song ownership and stale-generation checks, update its reported master value,
and publish that value to the same service master. Main applies `SINGZ_MUTE` to
both forms. The desktop bridge sets the internal `serviceOwnsMasterGain` prepare
flag: the graph's app gain stays unity and its final output limiter uses
meter-only processing, so app attenuation happens before the safety ceiling. Graph-authored trim and internal
limiter effects stay active. Other products retain their in-graph gain and
output limiter. The service's -1 dBFS ceiling is final for every service-owned
master, including custom documents whose output limiter authors a higher
ceiling (such as 1.0); that final authored ceiling is replaced by the service's.
Training PCM carries only its reference/client level, with no second app-volume
factor. After song, training and microphone clients sum, the service applies a
128-frame linear master ramp followed by an in-place -1 dBFS hard ceiling.
For service-owned masters, `outputPeak`, `outputClippedBlocks` and output RMS
come from this final shared bus, including cues and microphone clients: peak
and RMS are post-ceiling (peak caps at -1 dBFS), and a callback counts as clipped
only if its post-gain signal is `> ceiling`; equality is not clipping (the old
graph detection used `>=`). Peak keeps the existing 20 dB/s release. Polling
never consumes the saturating clip count; each graph starts a fresh count on
its first rendered block (including a swap landing), while pause, seek and
reopening that same graph retain it. Preparing a candidate does not reset the
active meter. The final pass publishes only into the graph admitted in that
callback, whose gate remains held through publication. Confirmed stop freezes
that graph's count; subsequent idle callbacks cannot alter it, and reopening
the same graph resumes counting without importing intervening idle clips.
With no graph, the per-generation status/getter and desktop RPC
keep the idle service peak/RMS but report zero clipped blocks. The service's
lifetime total remains internal diagnostics and never enters the song clip
indicator. Non-service products retain their graph meter.
This stage has no lookahead, storage delay or effect on graph/output latency,
callback timestamps, presentation history or take placement. The legacy second
monitor host remains outside this stage until the common-host migration lands.
The device-free Node-API regression can be run against a current addon with
`node tests/e2e/service-master-addon-smoke.cjs <path-to-singz-capture.node>`;
it proves both zero generation encodings reach the service and invalid values
and stale positive generations remain refused.

`playback.transport` is `{entrySeconds, durationSeconds, playbackRate,
transposeSemitones, countInAnchorSeconds?}` — seconds, a ratio, semitones, and
an optional anchor. `entrySeconds` is 0..43200; `playbackRate` 0.25..4.0;
`transposeSemitones` −24..24. `countInAnchorSeconds` (≥ `entrySeconds`; absent
or −1 = the entry) is where a count-in LANDS: the cue planner counts the
pre-roll down through negative frames to it, so a Play from a scrubbed or
paused spot counts in there rather than at the top. The facade sends the spot
the singer heard — the render head less presentation latency and the floored
display trim — never the render head.
Two consequences every facade owes, and the desktop owed them late (0.21.2):
a plan's count-in is fixed at prepare, so **Play with the count-in on from a
parked transport is a restart, not a resume** — stop, unload, prepare anchored
at the paused spot, open, start (`restartWithCountIn` on the desktop, the
phones' `restartPausedWithCountIn`); resuming instead counted in once per
open and never again. For the same reason **a structural change inside a
count-in that lands past the top of the song is a rebuild anchored at that
landing**, never a seam: the core accepts a swap during a pre-roll, but the
candidate has no landing of its own, so the adopted pre-roll clock counts up
to 0 and the song comes in at the top (measured on both phones, training on
and the click alike, before they learned it; the desktop's `reconfigure` does
the same). The count-in starts over to the same spot, playing or paused as it
was — and when the change turned the count-in OFF, the song starts flat at
the landing instead, since an anchor on a plan with no pre-roll starts at 0.
At the TOP of the song the landing is the entry, so a seam while playing
carries the pre-roll clock across correctly and is allowed. A REBUILD there (a
refused seam, a route change, a seam before it that never landed) is anchored
at the landing on the desktop like every other count-in rebuild, and never
starts at the negative frame: a plan started at a signed pre-roll frame has no
anchor, so the dots went out, and a new plan with a shorter pre-roll is
refused after the old generation is gone. The phones start that rebuild at
the song's first frame instead (divergence 15). A
seam anywhere else continues the run: its position floor and its landing
carry across, and so does the count-in's tail still sounding past it unless
the seam changed the count-in itself (its bars, or the grid it clicks on). And **the bar holds at the landing while the core is at
a negative frame** (and when paused inside one), as legacy's clock clamps at
the start offset until the music enters: the desktop clamped the negative
frames to 0 instead, which drew every mid-song count-in at the top of the
song and parked the bar there on a Pause inside it. "Negative" is enough
because the core never reports a frame between 0 and a landing it has not
reached: a pre-roll that ends exactly on a callback boundary lands at the next
callback's first slice, and the status for the callback in between reports the
landing, as a transport edge (audible projection restarting), and a seam that
lands in that callback carries the landing across. It used to report
frame 0 for that callback — every count-in on WASAPI's 480-frame callbacks
against a grid on the 20 ms lattice — which is how the desktop's bar still
fell to 0.00 one Space burst in five after the hold above had shipped.
**While no generation answers at all**, between a stop and the first report
of the generation prepared after it (a restart with the count-in, a six-call
rebuild), the phones' bar shows where the next generation starts: the paused
spot, the landing, the frame the rebuild read. Once a song is left stopped
(stopped outright, or a rebuild that failed) it shows where Play will start,
which is the top only when nothing is remembered. Their stop and prepare zeroed the position
the clock falls back on, and the bar read 0:00 there for up to ~170 ms (the
Android emulator, a Play from a pause at 40 s). The dots come from the
core's `countInEventCount`/`countInBeatsPerBar`/`preRollFrames` laid over
the grid the facade would have clicked itself, and stay up for one
presentation latency after the landing because the last clicks are still
sounding then. They are read on the render head projected from the last
status, never on the status alone: a last click closer to the landing than
one poll is heard between two polls, and the desktop's raw read left its dot
unlit (the phones read the synchronous clock, projected by its age).
`durationSeconds` is schema-checked and then **discarded** by all three
bridges, which is worth knowing before trusting it.

`playback.cues` is `{click, countInBars, volume, accent, beatGrid?}`.
`countInBars` is 0..2, `volume` 0..1, and a `click` with no `beatGrid` is
refused by the builder in TypeScript before any bridge sees it
(`buildNativePlaybackPreparePlayback`).

`training` is either `{mode: 'period', periodFrames, laneIds, enabled}` or
`{mode: 'windows', windows, laneIds, enabled}`, never both. `laneIds` is 1..16
unique known ids; `windows` is 1..16384 entries, each with
`endProjectFrame > startProjectFrame`, and the set must not overlap. The
frames are project frames, computed in TypeScript as
`Math.round(seconds * sampleRate)`.

The desktop takes `lanes` as a **separate second argument**, not a request
field, and adds three fields the phones do not have: `capability`, `provider`
and `accessMode` (`asio` implies `exclusive`). It has no `handoffLease` because
it owns the lease internally.

### `transport(generation, command)`

Six kinds, exact keys, nothing else accepted:
`{kind: 'pause'}`, `{kind: 'resume'}`, `{kind: 'seek', projectFrame}`,
`{kind: 'set-loop', startProjectFrame, endProjectFrame}` with `end > start`,
`{kind: 'clear-loop'}`, `{kind: 'reanchor'}`.

Frames here are **non-negative** project frames, JS-safe, on both phones
(`parseJsSafeNonNegativeInt64` on iOS, `nonNegativeFrame` on Android): a
negative seek into pre-roll is refused at the bridge. So are the training
windows and `initialTransport.loop`. Inbound, `preparedStartProjectFrame` is
the only signed frame there is — the opposite of the session block, where six
are signed; see §5. The desktop spells each command as its own export, and
its `seekPlayback` takes a signed frame bounded by ±2^53−1.

### `setControl(generation, control)`

Exactly one of three shapes per call, enforced on both phones:
`{laneId, gain, muted, solo}` · `{masterGain}` · `{trainingEnabled}`. The
desktop has the first two as separate exports and no third.

### `configureOutputSession(generation)` and `openOutput(generation)`

Phones only. `configureOutputSession` is the AVAudioSession/AudioFocus
activation, kept as its own serialized command between legacy suspension and
the output open. Its iOS result carries **its own error table** —
`configuration-failed` and `verification-failed` are not
`NativePlaybackError` values (`NativePlaybackAudioSessionPolicy.mm`).

## 5. The session block

83 keys on both phones plus three Android-only ones, polled every second
(`NATIVE_TELEMETRY_POLL_MS`, 1000 ms; `NATIVE_TELEMETRY_IDLE_POLL_MS` doubles
that to 2000 when nothing is playing). The poll used to carry the position as
well, which is why it ran several times a second; the synchronous
`positionNow` clock carries the playhead now, and this block carries
everything that is not the playhead. `NATIVE_PRE_ROLL_POLL_MS` (200 ms) is
armed **only on a build without that clock** — count-in dots sample the poll
grid there and cannot be projected — so on both shipping bridges it never
fires.
`parseNativePlaybackSession`
returns `null` if any of the **69 strictly parsed** keys is missing or out of
type. The other fourteen are the twelve read leniently and the two nothing
reads at all, both noted below.

A `null` does not always cost just one tick. The wrapper substitutes an empty
session, and what happens next depends on the path. On iOS the generation gate
drops it, so the poll really is discarded. On **Android** the empty session
reads as `state: 'unloaded'`, the owner-retired branch fires first, and
playback stops with the wrong reason attached ("Android changed audio focus or
the output route"). Through `status()` on an older binary with no `session`
method, the same `null` makes the whole capability absent and native playback
disappears. The trigger for all three is native/JS drift, which is what this
document exists to prevent — so treat this list as load-bearing rather than
advisory.

Reader column: **poll** = read every tick by the transport projection or the
UI; **proof** = read to decide whether an operation succeeded; **log** = for
the log dialog and diagnosis only.

### Identity and state

| key | type / unit | reader |
|---|---|---|
| `generation` | uint, JS-safe | poll — stale generations are dropped |
| `state` | enum `NativePlaybackState` | poll |
| `hostState` | enum `AudioHostState` | poll |
| `terminalReason` | enum `AudioHostTerminalReason` | proof |
| `terminalOrdinal` | uint | proof — distinguishes two terminals of one kind |
| `message` | string | log (desktop calls it `error`) |

### Host format

`sampleRate` (Hz, float), `maximumFrames`, `nominalBufferFrames`,
`outputChannels`. All poll. The desktop nests these four under `format` and
adds `inputChannels`.

### Transport and projection

| key | type / unit | reader |
|---|---|---|
| `transportGeneration` | uint | poll |
| `transportState` | enum, 5 values | poll |
| `transportTelemetryQuality` | enum, 4 values | poll — gates whether position is trusted |
| `lastTransportBoundary` | enum, 11 values | poll — the discontinuity reason |
| `renderedProjectFrame` | **signed** project frames | poll |
| `audibleProjectFrame` | **signed** project frames | poll — what the singer hears |
| `audibleProjectionQuality` | `current` \| `unavailable` | poll |
| `continuousFrame` | uint frames | poll |
| `durationFrames` | uint frames | poll |
| `remainingPreRollFrames` | uint frames | poll |
| `renderedFrames`, `audibleFrames` | uint frames | log |
| `transportDiscontinuities` | uint counter | poll on the desktop (its re-anchor watch and poll cadence); log on the phones |
| `seekCount` | uint counter | poll — the seek receipt: one per seek command the callback applied, whatever boundary its callback emitted; a seam carries it across |
| `cueEventsCompleted`, `nextCueEventIndex` | uint | log — parsed strictly, read by nothing |
| `preparedStartProjectFrame` | **signed** project frames | proof — where this generation was prepared to start |

Outbound project frames are signed because pre-roll is negative:
`renderedProjectFrame`, `audibleProjectFrame`, `preparedStartProjectFrame`,
`preRollFrames`, `loopStartFrame` and `loopEndFrame`. That is the single most
common misreading of this block — and it does **not** carry back inbound,
where `transport` takes non-negative frames only.

### Loop

`loopEnabled` (bool), `loopStartFrame`, `loopEndFrame` (signed project
frames), `loopCount` (uint). All poll — see §9 for the one place TypeScript
and the core disagree about the loop end.

### Latency

`presentationLatencyFrames`, `graphLatencyFrames`,
`devicePresentationLatencyFrames`, `totalPresentationLatencyFrames`, and the
nested `latency` object `{outputDeviceFrames, bufferFrames,
externalRouteFrames, presentationFrames}`. All uint frames, all poll.

Two identities are enforced by the parser and reject the entire session if
violated:

```
latency.presentationFrames === presentationLatencyFrames
presentationLatencyFrames === totalPresentationLatencyFrames
                          === graphLatencyFrames + devicePresentationLatencyFrames
```

The desktop's `latency` has `inputDeviceFrames` and **no**
`presentationFrames`; the phones' has `presentationFrames` and no input.

### Time-pitch

`playbackRate` (ratio, >0), `transposeSemitones` (−24..24),
`timePitchAnchorsPrepared`, `timePitchAnchorsPublished`,
`timePitchAnchorMisses` (uint counters), `timePitchReplacementReady`,
`timePitchLoopPriming` (bool), and `timePitchAnchorOutcome` (uint code,
documented value-by-value at `native_playback_session.h`, ~:523-582). Poll for
the two scalars and the outcome; log for the rest.

### Swap

`swapPendingGeneration` names the generation still rendering while
`generation` already names its replacement; `retiringSwapGeneration` the one
being retired; `swapLandings`/`swapLateLandings` count the seams this stream
has landed and those that missed their budget; `swapPrimeNs` the last
candidate's prime time and `swapLandingFrames` the landing budget. All six are
read leniently (`?? 0`): a binary without them still plays, it just never
seams. Poll for the first two (the facade's armed/landed decision); log for
the rest. The desktop addon emits the same six (2026-09-06) and its prepare
takes `swapFromGeneration` like the phones': the desktop facade seams a cue,
training or pitch change while the song renders (one prepare naming the
running generation, no stop, no unload, the landing awaited on
`transportGeneration`) and rebuilds when the core refuses the seam, when the
song is paused, or on the forced route-change rebuild, where the stream a seam
would keep is the one that went away. That wait is bounded by reads (40
statuses), so a seam can still be ARMED when it returns: a transposed song's
landing waits out its Stretch prime. The next change waits for the landing
too, for at most a second (`SEAM_LANDING_WAIT_MS`, the phones'
`SWAP_LANDING_DEADLINE_MS`; the core caps a landing's budget at 0.75 s), then
seams from the landed generation. Before that wait, a change reading the
armed status saw the new generation over the old transport and refused itself
("no trustworthy signed transport position"), and a loop set right after a
transpose was lost. A seam that never lands in that time leaves the outgoing
transport rendering, and that transport still holds the song's position: the
change is rebuilt from its frame, and stopping the armed generation retires
both graphs.

**A prepared graph names ONE output device, and a phone's route does not hold
still.** The uid, the channels and the sample rate go into the prepare, and
`SingzVerifyPlaybackAudioSession` refuses the handoff unless the active route
is still that device — "The active iOS output route does not match the
prepared device", which it also answers when iOS reports more than one output
at once. The two drift apart routinely, because the graph is prepared when the
song OPENS while Play can be minutes later, and in between a car connects,
headphones come out, or a call ends on another endpoint. A field log caught it
twice on one iPhone two days apart: the graph was prepared for the speaker,
Play was refused, and the player sat STOPPED with an error until the song was
closed and opened again, which prepared against whatever was live by then and
played first time. Nothing retried, because the route was only ever read when
a graph was prepared. The iOS coordinator now reads it again at exactly that
refusal (`reprepareForMovedRoute`): the inventory is `currentRoute` at the
moment it is asked (`third_party/zcore/zcore/platform/ios/audio_host_ios.mm`), so a status taken
after the refusal is the route the session actually has — the same device
means the refusal was about something else and is reported unchanged, a
different one means the old generation is released and the graph prepared
again for the route the singer is on. Once per Play, and only before `start`
has been issued, since past that callbacks may have rendered and a retry would
be a second audio owner. "Moved" is asked the way the verifier asks it — the
device and the rate must match while the prepared channel INDICES only have to
fit, so a route that grew a channel is the same route and buys no rebuild.

### Memory and retention

`retainedBytes`, `graphArenaBytes` (bytes) and `laneDecodeFallback` (string,
empty when the parallel decode pool got what it asked for).

`parkedLaneBytes` and `parkedLaneCount` are emitted here by all three bridges
and **read by nobody**: `parseNativePlaybackSession` parses neither, and the
park proof in §8 reads them off the *cleanup receipt* instead. On this path
they are diagnostics, not state.

Streamed lane ring storage is fixed for the generation and is included in
`retainedBytes`: two reusable 131072-frame rings at the default options,
2097152 bytes per stereo lane (1048576 mono), versus 4194304 stereo bytes
with the previous pair of 262144-frame rings. Eight stereo lanes retain
16777216 ring bytes instead of 33554432. Short songs round each ring down to
the next power of two covering the lane. The live ring now spans 2.73 s at
48 kHz; refills target 65536 frames (1.37 s) ahead and stages hold 32768 frames
(0.68 s) for long lanes. A lane that fits one ring stages its entire extent:
a Start or seek at its last two frames can wrap to the head in that same
callback, before the feeder could stage another region. Both ring allocations
survive swaps and exchange live/standby roles;
no callback allocation, temporary full-sized third ring or hidden retained
ring storage is involved. Decoder/resampler scratch and graph arenas are
separate from this per-lane ring byte count.

### Mix, training, cues, graph, health

`masterGain`, `referenceGain` (linear); `trainingEnabled` (bool),
`trainingLanes` (≤16 unique non-empty strings); `preRollFrames` (**signed**
frames), `cueEventCount`, `countInEventCount`, `countInBeatsPerBar`,
`previewClicksEnqueued`, `previewClicksStarted`, `previewClicksCompleted`,
`previewClicksPending`; `graphNodeCount`,
`graphConnectionCount`, `latencyCompensatedEdgeCount`, `topology` (string).

Health counters: `xruns`, `deadlineMisses`, `discontinuities`, `renderFailures`,
`adapterRenderFailures`, `terminalRenderFailures`, `parameterOverflows`,
`nonFiniteSamples`, `rejectedBlocks`, `graphStatusCode`, `graphStatusDetail`.

`lanes[]` carries `{id, cursorFrames, totalFrames, gain, muted, solo}` and
deliberately **no** peak envelope: it never changes for a generation and this
runs several times a second. `lanePeaks` publishes it once instead.

The desktop's lanes carry two more, which the phones' do not emit yet:
`streamed` (the lane plays out of the streaming feeder's window rather than a
whole decode) and `starvedBlocks` (u64 string: render blocks this generation
that wanted a frame the window did not hold, and played silence). ZERO is the
design at a seek, a seek while paused, a loop wrap and a mid-song start: the
session accepts a seek immediately and publishes a coalescing request to the
feeder thread. The old position keeps playing while the latest landing is
decoded; the callback changes position only after it can claim every lane's
armed standby ring. `seekCount` advances when the batch lands, including the
superseded requests retired with it, so the latest seek's receipt is not
published early. Each callback drains the mailbox into a fixed render-owned
batch, releasing superseded seek plans and anchor slots while staging is still
pending. A long scrub therefore retains only its latest seek, including across
an earlier loop edit or resume. Pause silences the next callback immediately;
its ordered application also leaves the eventual landing paused. A following
Resume still waits for that landing. Stop cancels a pending streamed jump and
silences any final callback before host quiescence. Loop edits and other
non-coalescible commands preserve their order in the bounded pending batch;
a flood of those commands can still exhaust its capacity. After one second
of output callbacks without an armed stage, transport falls back to reactive
demand feeding; a stalled decoder can then starve and the counter reports it.
The deadline advances while paused, because the host still renders callbacks.

Desktop `AudioEngine.play()` and mobile `startHandle()` both replay an ended
song with seek-to-top (or loop A), then resume, so that path uses the same
asynchronous staging. Fresh Start, restored mid-song starts and count-in
landings are primed AND staged during prepare, before any host callback;
start itself performs no decoding. Setting a loop while already past B stages
its implicit folded entry before enabling that loop, and the feeder stages A
again before each wrap when the live ring cannot retain it. The render-side
handoff (`StreamingLaneGroup::commitJump`/`transportJumped`) only performs
bounded atomic claims, pointer stores and resident-range publications.

`stagedJumps` (u64 string) is the positive
half: jumps this generation that landed on a region the feeder had staged and
the transport swapped in — it moves when a jump was ANSWERED, which is how a
muted driver proves the lanes were fed rather than merely that nothing was
counted. One starved block per block is a lane the feeder has stopped
feeding — the song plays its metronome and none of its stems, and nothing else
in status can tell that from a healthy song. Main watches the counter and logs
`lanes starving` once a lane has starved for 3 s without a break
(`judgeLaneStarvation`, src/main/capture.ts).

### Twelve keys read leniently

`countInEventCount`, `countInBeatsPerBar`, `laneDecodeFallback`,
`graphStatusCode`, `graphStatusDetail`, `timePitchAnchorOutcome` and the six
swap counters (`swapPendingGeneration`, `retiringSwapGeneration`,
`swapLandings`, `swapLateLandings`, `swapPrimeNs`, `swapLandingFrames`) default
(to `0` or `''`) rather than rejecting the session. They are the compatibility
seam for a JS bundle newer than the native binary under it — which on the
phones is the normal state of affairs, since Metro serves JS live.

### Android's three extra keys

`sampleFormat` (always `"float32"`), `routeGeneration`, `streamGeneration`.
The desktop publishes the latter two as well; iOS publishes neither.

### The desktop's four extra keys

`callbacks`, `invalidCallbacks`, `graphSnapshot` (a whole structured graph, no
phone equivalent, gated by `validGraphSnapshot` which returns `null` on any
inconsistency), and `capability`.

## 6. Results, receipts, peaks and outputs

### Result

Phones: `{ok, error, generation, state, sampleRate, maximumFrames,
nominalBufferFrames, outputChannels, message}` — where `error` is the **enum
name** and `message` is free text. Android adds `sampleFormat`.

Desktop: `{ok, errorCode, error, generation, state, format, latency}`. Note
the swap, which is the single easiest thing to get wrong when reading across:

| meaning | phones | desktop |
|---|---|---|
| the `NativePlaybackError` name | `error` | `errorCode` |
| the free-text explanation | `message` | `error` |

The desktop also emits `ownershipRetained` on prepare, and adds exactly three
error codes to the core's fourteen: `native-audio-busy` and
`platform-not-ready`, raised by the addon and by main alike, and
`unauthorized-path`, raised by main only. The full
union is `DesktopPlaybackErrorCode` in `src/shared/types.ts`. Everything else
it returns, `invalid-generation` included, is a core name.

### Unload receipt and the cleanup proof

Phones: the result object with a nested `cleanup` of **eighteen** keys —
`safety`, `error`, `generation`, `state`, `retainedBytes`, `parkedLaneBytes`,
`physicalOwnershipRetained`, `processQuarantineRetainedBytes`,
`processQuarantineReserved`, `processQuarantinePoisoned`, `terminalReason`,
`coordinatorState`, `coordinatorEpoch`, `coordinatorOwnerSession`,
`coordinatorOwnerGeneration`, `handoffLease`, `globallyComplete`,
`fallbackSafe`.

Desktop: the result object with **four flattened** keys and no nesting —
`cleanupComplete` (the rename of `globallyComplete`), `retainedBytes`,
`parkedLaneBytes`, `physicalOwnershipRetained`. Everything else is dropped.
The renderer is required to read `cleanupComplete` and forbidden to infer
safety from `ownershipRetained` (`src/shared/types.ts`, `DesktopPlaybackResult`).

### `lanePeaks`

`{ok, error, generation, bucketCount, lanes[{id, peaksValid, peaks}],
message}` on all three, with `error` meaning the enum name **even on the
desktop** — the one place the desktop follows the phones' convention. The core
pins `bucketCount` at 96 (`kNativePlaybackLaneSummaryBuckets`); TypeScript
accepts up to 4096 as a defensive stack bound and requires
`peaks.length === bucketCount` exactly.

### `laneMeasure` (desktop only)

`measurePlaybackLanes` takes one object, `{lanes: [{id, path}],
peaksPerSecond, minimumPeaks, maximumPeaks}` — the three numbers are
`bucketsFor` from `audio/peaks.ts`, sent rather than compiled in so the
renderer owns how fine its waveform is — and answers `{ok, error, lanes}`
with, per lane, `{id, ok, error, sampleRate, channels, frameCount,
durationSeconds, rms, peaks, envelope}`. `peaks` and `envelope` are
`Float32Array`s (a lane's peaks are up to 400k floats; boxed numbers that
size would cost the IPC clone more than the measure), `frameCount` is a
number rather than a decimal string because it is a length the renderer does
arithmetic on and never a counter, and `error` is the `DecodedAudioStatus`
name (`ok`, `unsupported-format`, `io-error`, `cancelled`, …). A lane with
`ok: false` is the renderer's cue to decode that one lane itself; `ok: false`
on the result means the measure did not run. The envelope is
`summarizeLanePeaks`' statistic at the same 96 buckets as `lanePeaks`, and
`tests/native/lane_measure_tests.cpp` holds both statistics to the full
decode.

**Header probe.** `statistics: false` on the request (optional; absent means
`true`, and Box's four-key wire schema never sees it) asks for the header
alone: the streaming source is opened and `info()` answers — `sampleRate`,
`channels`, `frameCount`, `durationSeconds` — and not one block is read, so a
lane whose bytes are still in the cloud costs its open and no more, and the
cancellation callback is never polled. A probed lane comes back `ok: true`
with empty `peaks` and `envelope` and `rms: 0`; a lane the source cannot open
or that declares no audio is refused with the same status a full measure gives.
This is what the desktop's open waits on (`App.tsx` → `readLanes(…,
{progressive: true})`): the song is playable on its headers, and the three
statistics follow in a second call (`measureLaneStatistics`) once the graph has
been prepared. The main-process lane-measure cache answers a probe of a lane it
holds with the **complete** lane, and never stores a probe's result.

**Timings.** Each lane carries `openMs` (opening the source — the header, and
for a file still downloading the wait for it) and `readMs` (the statistics
read; 0 for a probe). They are diagnostics: the `lanes measured` / `lanes
probed` log line prints them per lane, and the capture owner strips them
before the result leaves it, so they are neither cached nor part of a lane's
identity.

### Outputs

`{uid, label, default, channels, sampleRate}` on both phones, plus
`channelLabels` on iOS and `sampleFormat` on Android. The desktop has no
`outputs` in its status at all; device inventory is a separate export.

One subtlety worth keeping: iOS reads `default` from `device.defaultOutput`,
Android computes it as `device.uid == inventory.defaultOutputUid`. Android
also passes its inventory through `inventorySampleRate`, because the raw
`nominalSampleRate` can be zero — a listing that showed JS a usable 48 kHz
while the route check saw the zero is how every Android handoff came to be
refused.

## 7. Enum tables

Every wire string below is byte-identical across the bridges that publish it.
What differs is the **fallthrough**, and it differs on purpose in one case and
by accident in another. Both are pinned.

| enum | count | strings |
|---|---|---|
| `NativePlaybackState` | 8 | `unloaded`, `preparing`, `prepared`, `output-open`, `running`, `stopped`, `terminal`, `quarantined` |
| `AudioHostState` | 8 | `closed`, `open`, `running`, `stopped`, `device-lost`, `error`, `unsupported`, `suspended` (the background park's held stream: opened, not rendering, resumed in place) |
| `AudioHostTerminalReason` | 7 | `none`, `route-changed`, `interrupted`, `media-services-lost`, `media-services-reset`, `device-lost`, `provider-failure` |
| `NativePlaybackTransportState` | 5 | `stopped`, `pre-roll`, `playing`, `paused`, `completed` |
| `NativePlaybackTransportTelemetryQuality` | 4 | `unavailable`, `initial`, `current`, `lastGood` |
| `NativePlaybackTransportBoundaryReason` | 11 | `none`, `stream-generation-changed`, `sequence-gap`, `sample-rate-changed`, `route-generation-changed`, `timestamp-quality-changed`, `clock-reanchored`, `source-seek`, `source-loop`, `device-lost`, `source-frame-overflow` |
| `NativePlaybackAudibleProjectionQuality` | 2 | `unavailable`, `current` |
| `NativePlaybackCleanupSafety` | 3 | `not-owned`, `complete`, `uncertain` (phones only) |
| `NativePlaybackCoordinatorState` | 4 | `available`, `native-owned`, `fallback-leased`, `poisoned` (phones only) |
| `NativePlaybackError` | 14 | `none`, `invalid-generation`, `invalid-state`, `invalid-configuration`, `cancelled`, `decode-failure`, `limit-exceeded`, `resource-exhausted`, `graph-failure`, `host-failure`, `provider-failure`, `queue-full`, `teardown-uncertain`, `unsupported-playback-rate` |
| `NativePlaybackGraphNodeRole` | 3 | `input`, `processor`, `output` (desktop only) |
| `NativePlaybackGraphNodeKind` | 15 | `unknown` … `unavailable-silence` (desktop only) |

`lastGood` is the one camelCase value on the wire. It is not a typo and
changing it breaks the parser's `oneOf` on both phones.

**Fallthroughs.** `NativePlaybackState` falls through to `terminal` on both
phones and to **`quarantined`** on the desktop. `NativePlaybackError` falls
through to `host-failure` in the core (`nativePlaybackErrorName`) and to
`provider-failure` in both the iOS hand-rolled copy and the TypeScript
`nativeErrorCode`. The graph-name tables return `nullptr` — they have no
string fallback at all.

Android and the desktop take error names from the core function. **iOS keeps a
hand-rolled copy** in `NativePlaybackBridgeResult.mm`. It calls the core
function twice — once for the `lanePeaks` wire field, once inside a
teardown-uncertain rejection message — and for every other wire field uses the
copy. That is a divergence register
entry, not a design.

## 8. Lifetime

```
claimGeneration ─▶ prepare ─▶ configureOutputSession ─▶ openOutput ─▶ start
                                                                       │
                       transport / setControl / previewClick ◀─────────┘
                                                                       │
                                        unload ── or ── unloadRetainingLanes
```

**Generations** are minted in TypeScript (`claimGeneration` in `native.ts`),
monotonic, never reused, never reset. Anything the core answers for a
generation other than the current one is dropped.

**The handoff lease** is a bearer token and the sharpest edge in this file. A
clean release mints one in the cleanup receipt; TypeScript stores it
process-globally and must carry it into the **next** prepare, after legacy
output is fully suspended. Discarding it wedges native playback for the rest
of the process — this song and every song after it. `prepareHandle` clears the
stored lease *before* invoking the bridge, because once the bridge is entered
the token may have been consumed even if JavaScript observes a rejection.
Zero means "claim fresh from Available"
(`NativePlaybackPrepareConfig::handoffLease`).

**Delivery tokens** are minted only by `openOutput` and `start` and are never
exposed to TypeScript at all — they live inside the bridges
(`acknowledgeDelivery`, `abortDelivery`, `abortPrepareDelivery`) and exist so
that a React Native promise rejection cannot leave the core believing an
output was delivered.

**Cancellation** has two layers. TypeScript holds a start-operation epoch and
re-checks it at every await boundary in the start sequence. On the core side
`requestCancellation` is the admission call a stop or unload dispatcher makes;
it takes no callback and simply advances the cancelled-through mark that the
decode pool polls. The callback with the sharp contract is the
`DecodeCancellation` argument to `prepare`
(`native_playback_session.h:777-784`): it may run on up to
`kNativePlaybackMaximumConcurrentLaneDecodes` decode threads *plus* the
calling thread, so it must be thread-safe, must not block, and must issue no
session commands.

**Park versus release.** `unloadRetainingLanes` keeps the decoded lanes so the
next prepare can adopt them; adoption matches on the whole lane set, same
order, exact source keys. The two outcomes have **two different proofs**, and
the park proof is not the release proof with a term removed:

```
graphSurrendered  = cleanup.generation === generation
                 && !physicalOwnershipRetained
                 && processQuarantineRetainedBytes === 0
                 && !processQuarantineReserved && !processQuarantinePoisoned

release  = graphSurrendered && globallyComplete && fallbackSafe
        && handoffLease > 0 && retainedBytes === 0

park     = graphSurrendered && receipt.ok
        && retainedBytes === parkedLaneBytes
        && globallyComplete === false && handoffLease === 0
```

A healthy park reports `safety: 'uncertain'` and `error:
'teardown-uncertain'`, so `receipt.ok` is the only thing left that
distinguishes it from journal exhaustion. On a park TypeScript deliberately
publishes no lease and does not release legacy output: the coordinator stays
`NativeOwned` across it, and the adopting prepare passes lease `0`.

A retry of a failed unload must use **the same retention**. Retrying a park as
a plain release silently drops the lanes the rebuild is about to adopt.

**None of this crosses into TypeScript on the desktop**, but the addon keeps
all three internally. It holds the handoff lease in its own owner struct and
replays it into the next `claimGeneration`; `openPlaybackOutput` and
`startPlayback` each mint a delivery token and turn a refused acknowledgement
into `TeardownUncertain`; and `unloadPlaybackRetainingLanes` really does pass
`NativePlaybackLaneRetention::Park` — it simply has no caller. What the
renderer sees of all of it is one optional boolean, `cleanupComplete`.

## 9. Validation: who rejects what

The core is authoritative. A bridge schema may reject earlier — that is a
better error message and a smaller blast radius — but no bridge is entitled to
*accept* something the core would refuse, and nothing downstream may assume a
check happened because one bridge does it.

| rule | core | iOS schema | Android schema | desktop |
|---|---|---|---|---|
| lanes 1..16 | yes | yes | yes | yes |
| **duplicate lane id** | **yes** | no | yes | yes |
| training ids unique | yes | yes | yes | yes |
| **training ids name a prepared lane** | **yes** | no | no | no |
| training windows disjoint, `end > start` | **yes** | yes | yes | yes |
| **duplicate graph node id** | **yes** | no | yes | no |
| **duplicate port id per node** | **yes** | yes | yes | yes |
| **duplicate connection** | **yes** | no | no | no |
| one producer per input | **yes** | no | no | no |
| one source/gain/training binding per lane | **yes** | no | no | no |
| exactly one output / master / cue / time-pitch node | **yes** | no | no | no |
| graph caps: 128 nodes, 256 connections, 16 ports and 64 parameters per node | yes | yes | yes | yes |
| `playbackRate` 0.25..4 | yes | yes | yes | yes |
| `transposeSemitones` −24..24 | yes | yes | yes | yes |
| gain 0..4 | yes | yes | yes | yes |
| beats 2..20000, separation >0.05 s | yes | yes | yes | yes |
| median BPM 30..300 | yes | yes | yes | yes |
| meter ∈ {2,3,4,6} | yes | yes | yes | yes |
| `playback` block required | — | no | no | **yes** |
| `muted`/`solo` required | — | no | no | **yes** |
| `sampleRate` upper bound | 384000 (cue plan) | none | none | 384000 |

The bottom half of the graph column is the part to remember: **the core is the
only thing that rejects a duplicate connection, a doubly-produced input, or a
second master gain** (`materializeNativePlaybackGraphDocument`,
`native_playback_graph_document.cpp`). Only the first has an error of its
own, `NativePlaybackGraphDocumentError::DuplicateConnection`; the second
reports `InvalidConnection` and the third `InvalidBinding`, and both of those
codes cover half a dozen other conditions each, so neither identifies the
rule that fired. A fourth bridge that skipped these checks would cost nothing
at the boundary and everything in the graph compiler.

The desktop's eligibility window is deliberately narrower than the phones':
`playbackRate` 0.5..1.5 and integer `transposeSemitones` −12..12
(`desktop-native-playback.ts`). That is a product decision about which
desktop sessions are allowed onto the native path, not a disagreement about
what the core accepts.

## 10. Product policy that lives in the core

These are decisions a singer can hear, and on the native path they exist only
in C++ — so changing the core changes the product on every platform at once,
silently.

The catch is that **both legacy engines** restate three of them by hand, and
those copies do not move when the core does. The click synthesis appears
verbatim in `src/renderer/src/audio/engine.ts` (`makeClickBuffers`, ~:787-799)
and again in `mobile/src/engine.ts` (`ensureClickAudio`, ~:699-720) — two
legacy copies of the native timbre. The shared-service idle preview has its own
fixed PCM table, compared directly with the canonical cue plan by
`preview_click_tests`. The gridless count-in constants
(`SEC_COUNT_TICKS`, `SEC_COUNT_PERIOD`) are in both files too, and both
engines compute the training parity themselves. Change a click constant in the
core and both legacy metronomes keep the old timbre — a difference a singer
hears the moment the backend switches under them. Divergence register entries
10 and 11.

**Click timbre and level** — `native/playback/playback_cue_plan.cpp:23-30`.
Duration 55 ms, attack 1.5 ms, decay 12 ms; ordinary 1046.5 Hz (C6) at
amplitude 0.62, accent 1568 Hz (G6) at 0.9. The envelope is a linear attack
times an exponential decay times a sine (`clickPcm`, ~:246-258). The
metronome `volume` is **not** baked into these buffers: it is applied
downstream in the reference gain, matching Web Audio's buffer-then-gain
ordering.

**The gridless count-in** — `playback_cue_plan.cpp:18-19`, applied at
~:320-347. With no beat grid, a count-in is three ticks per bar one *output*
second apart, and the pre-roll is multiplied by `playbackRate` so the ticks
stay a real second apart at any tempo. A gridless plan carrying downbeats is
rejected outright.

A click TRACK is a different question, and every bridge refuses one with no
grid to click on (`playback_addon_bridge.cpp:812`, the Kotlin and TS schema
validators). That refusal is a contract check, not a product answer: the
click is a saved setting of the SONG (`settings.metronome`) while the grid is
a detection that can be absent, stale, or still running, so the two disagree
routinely and nothing turns a click off when a grid goes away. The desktop
facade used to raise the mismatch as a product error and a singer met
"Playback could not start: Native metronome playback requires a beat grid"
over a song that would not play at all — Play, the prepare ahead and every
structural change died on it, while Web Audio played the same song with its
clicks silent (`armClicksFromCurrent` returns on a null grid). It sends
`click: false` instead now, and the click returns on its own when a grid
arrives and the running generation is rebuilt around it. That is a softer
answer than the one an out-of-band grid gets: a median tempo outside 30..300
BPM or a `beatsPerBar` that is not 2, 3, 4 or 6 is refused by `parseBeatGrid`
and takes the whole prepare with it, so the song falls back to Web Audio
rather than merely losing its click.

**A divergence, deliberate and desktop-only:** the phones still throw for a
click with no grid (`mobile/src/playback/native.ts`), and
`nativePlaybackEligibility` turns that into `eligible: false` with "the saved
metronome configuration is not supported natively" — so the same project
plays on the phone's legacy engine while the desktop plays it natively with a
silent click. The song plays either way, which is why the phones were left
alone with the desktop field report in hand; the phone player also hides its
Click chip when a song has no grid, so only a setting saved elsewhere gets
there.

**Tempo and meter admissibility** — `playback_cue_plan.cpp:21-22` and
`isMeter` at ~:36-39. Median (not mean) inter-beat interval must land in
30..300 BPM; `beatsPerBar` must be 2, 3, 4 or 6. A song outside those bands
gets no native click.

**The −1 dBFS safety limiter** — 0.891250938 linear, installed last in the
graph after the output mix, so it bounds the metronome too. It has **two**
definitions in C++, and the one to change is not the obvious one:
`kNativePlaybackLimiterCeiling` (`native_playback_session.h:29`) is installed
by `prepareFixedLegacy`, a source-level parity oracle nothing calls, while
what the product actually renders is a bare literal in the synthesized graph
document (`native_playback_graph_document.cpp:390`,
`{{"ceiling", 0.891250938}}`).

What holds the two together is
`tests/native/native_playback_session_tests.cpp` (~:2386, ~:2604): it renders
through the real prepare and asserts the rendered peak against the constant
within 1e-5, so moving either half alone goes red. There is no TypeScript
implementation. The value appears once on that side, hardcoded in a
`tests/unit/desktop-native-playback.test.ts` fixture that supplies its own
graph document — the one copy nothing pins.
`src/shared/graph-document.ts` and its generated twin carry the
`safetyLimiter` node **type**, not its ceiling. One more warning for anyone
grepping the number: `kMonitorLimiterCeiling`
(`native/electron/audio_monitor_session.h:15`) is the same value in the
desktop input-monitor graph, which is a different graph and out of scope here.

**The two-decode budget** — `kNativePlaybackMaximumConcurrentLaneDecodes = 2`,
`native_playback_session.h:65`, with the measurement that chose it in the
comment above (six five-minute stems: one worker 5163 ms / 881 MB, two
2592 ms / 1097 MB, three 1930 ms / 1308 MB, six 1311 ms / 1940 MB — roughly
211 MB per extra worker). A phone's jetsam budget is the other half of that
argument. The default retention cap is 1 GiB
(`kNativePlaybackDefaultMaximumRetainedBytes`); the phones actually send
1 250 000 000 (`MAX_DECODED_BYTES` in `mobile/src/projects.ts`).

**Odd-period training** — `trainingInside`,
`native_playback_session.cpp:2082-2094`, and identically in
`third_party/zcore/zdsp/src/runtime/scheduled_gain.cpp`. In period mode, **odd period index
means inside means ducked**; period 0 is heard. Window mode excludes the end
frame. The TypeScript engines compute the same parity in *seconds*
(`Math.floor(pos / periodSec) % 2 === 1`) where the core divides *frames*, so
the two can disagree by one block at a boundary.

## 11. Divergence register

Known, deliberate or tolerated differences. Each is pinned so it cannot widen
unnoticed, and each is a candidate for its own change — none should be
"fixed" as a side effect of something else.

1. **The loop fold disagrees at exactly the loop end.** TypeScript folds when
   the position is past the end (`foldFrame`, `mobile/src/playback/native.ts`,
   ~:4049-4056); the core wraps when it reaches it
   (`callbackProjectFrame >= callbackLoopEnd`, `native_playback_session.cpp`,
   ~:1250). At the end sample the core has already wrapped to the start and
   TypeScript still reports the end. The modulo arithmetic is otherwise
   identical, and both the live clock and the polled fallback fold this way.

   Worth knowing how this entry reads today: the fold used to live in
   `backend.ts`'s `projected()`, and when the synchronous clock replaced that
   projection it was easy to conclude the divergence had gone with it. It had
   not — it moved into `native.ts` and changed spelling, from `% span` to
   `% (end - start)`. The agreement fixture pins both operators from source
   for that reason, rather than grepping for the shape either one used to
   have.
2. **At-end is exact in the core and approximate in TypeScript.** The core
   completes on `projectFrame >= durationFrames`; both TypeScript facades use
   a 0.01 s epsilon (`parkedAtEndOfSong` in `native.ts`,
   `src/renderer/src/audio/engine.ts`). At 48 kHz that is 480 frames. This one
   survived the clock work: the epsilon is about deciding when to PARK a song,
   not about where the playhead is.
3. **iOS hand-rolls the error-name table** while Android and the desktop call
   the core's `nativePlaybackErrorName`. Three copies of one table, and the
   TypeScript fallback (`provider-failure`) differs from the core's
   (`host-failure`).
4. **CLOSED.** `DesktopPlaybackStatus` used to declare eight fewer fields than
   the addon emits — `graphStatusCode`, `graphStatusDetail`,
   `timePitchAnchorOutcome`, `countInEventCount`, `countInBeatsPerBar`,
   `laneDecodeFallback`, `parkedLaneBytes` and `parkedLaneCount`. All eight are
   declared now, and the two sets are compared for equality by
   `tests/unit/native-playback-bridge-manifest.test.ts`, so the gap cannot
   reopen quietly. The unload receipt still has the same gap in miniature: it
   emits four cleanup keys and `DesktopPlaybackResult` declares three,
   `parkedLaneBytes` being undeclared anywhere in `src/`.
5. **`ownership` and `activation` are never gated.** The phones publish
   `experimental-4c`; the parser reads the strings and ignores them.
6. **The iOS schema checks fewer duplicates than Android's** — no duplicate
   lane id, no duplicate graph node id. Both are caught by the core, so this
   is an error-message difference, not a safety one.
7. **`presentationQuery` is desktop-internal**, synchronous and live: main's
   voice-take adapter calls it through the audio-process binding RPC. Its
   manifest entry has `internal: true` and null `ipc`/`preload`; raw host-time
   queries are not exposed to the renderer. Mobile method sets are unchanged.
   **`unloadPlaybackRetainingLanes` and `playbackLanePeaks` are dormant on the
   desktop** — exported, never called.
8. **Scalar bounds are restated two to four times** — in TypeScript, in each
   bridge schema, and in the core. The agreement fixture pins the values in
   one place; generating them from one source is future work.
9. **`hasReference` is derived three different ways** in the node-count
   predictor: the phones from whether a playback block was supplied, the
   desktop as a hardcoded `true`, the core from whether a cue plan exists.
10. **Both legacy engines restate the click and the gridless count-in** —
    `src/renderer/src/audio/engine.ts` and `mobile/src/engine.ts`. One timbre,
    with neither legacy copy compared against the canonical native plan.
11. **The training parity is computed in seconds by both TypeScript engines**
    and in frames by the core, so the two can disagree by one block at a
    period boundary.
12. **Inbound transport frames are non-negative while outbound project frames
    are signed.** Both are deliberate; together they are easy to misread.
13. **The desktop measures its lanes at open; the phones do not.**
   `measurePlaybackLanes` exists on the desktop alone: its renderer draws a
   lane waveform at one bucket per millisecond and hides a silent
   guitar/piano lane before the song is on screen, both of which used to
   come from a full Chromium decode. A phone draws a 96-bucket bar from
   `lanePeaks` after the song is already playing and hides nothing, so there
   is nothing for it to measure up front. Deliberate, and pinned as a
   desktop-only export rather than a method the phones forgot.
14. **Only the desktop's lanes say whether they are starving.** `streamed`,
   `starvedBlocks` and `stagedJumps` (§5) are emitted by the desktop bridge alone and pinned
   under `session.desktop.nested.lanes`; the phones' lane objects keep the six
   common keys. The core fills all three for every platform — the gap is the
   two phone bridges, which would need a native rebuild to carry them — so a
   phone lane the feeder stops feeding is still invisible to every phone
   driver and to the phone's log. Deliberate for now: the desktop is where the
   field report came from (0.23.3, "the metronome plays, but the stems
   don't"), and main is where the warning is written.
15. **A rebuild inside a count-in at the top of the song starts the count-in
   over on the desktop and skips it on the phones.** The desktop anchors it
   at the landing, as it does every count-in rebuild (`reconfigure`,
   `countingIn`), so after the gap the singer hears a whole count-in. The
   phones prepare it at the song's first frame (`preparedStartProjectFrame`
   in `mobile/src/playback/native.ts`, the `: 0` arm), so the song comes in
   at once. Only a rebuild reaches this: a refused seam, a route change, or
   a seam before it that never landed. An ordinary change seams on every
   platform and carries the count-in across. Pinned on the desktop by the
   facade test "PLAYING inside a count-in at the top, a change no seam
   takes…".

## 12. Changing the contract

1. Change the core first. It is the authoritative row of every table above.
2. Change **all** bridges that publish the affected surface, in the same
   commit. A key added to one is the failure this whole file exists to stop.
3. Update `tests/shared/native-playback-bridge-manifest.json` by hand. It is
   deliberately not generated: regenerating it would let drift fix itself
   silently, which is the opposite of a pin.
4. Update this document, including the divergence register if the change
   creates or closes an entry.
5. Bump `playbackContractVersion` when a wire shape changes in a way an older
   JavaScript bundle cannot read. Adding a key that the parser reads leniently
   is not such a change; removing or retyping one always is.
6. Run everything: `cd mobile && npx jest`, `npm test`, `npm run typecheck`,
   `cd mobile/android && ./gradlew :app:testDebugUnitTest`,
   `bash mobile/scripts/test-native-playback-bridge-schema.sh`, and the native
   ctests.
7. **Mutation-check the new pin.** Delete the key you added from one bridge
   and confirm exactly the intended test goes red. A pin that cannot fail is
   worse than no pin, because it reads as coverage. For native tests, delete
   the object file first — a stale binary passes a test whose source you just
   changed.

### Offline voice-take conform (ADR 0016)

The desktop capture addon additionally exports `conformTake(inputPath,
outputPath, request, jobId)` (four arguments, asynchronous) and
`cancelTakeConform(jobId)` (one argument, synchronous, cooperative). They are
control-plane binding RPCs used by `src/main/voice-take-conform.ts`, never render
callbacks or renderer-facing file APIs. Native work runs on a libuv worker in
SingZ Audio, with at most four pending jobs, an eight-minute work deadline and a ten-minute
conform RPC deadline. A newer
request for the same song cancels and drains the previous job before rendering.

The portable `native/playback/take_conform` API accepts canonical PCM16 mono WAV
and a strictly increasing take/project anchor map (both coordinates at the raw
take rate), recorded pitch settings, ordered effects, placement, song duration
(at output rate), and output rate. It produces a PCM16 mono lane at tempo-1
project time. Each anchor interval is stretched by delta-project/delta-take;
settings changes update the continuous processor for pitch compensation. The first pitch slot is
fused into the stretch pass to avoid another phase-vocoder stage. `pitch-follow` applies
`-recordedTranspose + manualOffsetSemitones` when enabled. Bypass leaves that
slot inactive; the song bus still applies its ordinary
`currentTranspose - 12*log2(currentTempo)` to every lane. `preserveFormants` uses the pinned Signalsmith backend's formant compensation
(`setFormantFactor(1, true)`) in the offline pass. Current
transport settings are never part of the conform cache key.

Offline processing uses the same pinned Signalsmith 1.3.2 backend, cheaper
preset, seed and tonality limit as `signalsmith_time_pitch.cpp`; it does not
instantiate its equal-frame-count real-time ProcessorHandle. Blocks have
unequal input/output counts. One instance retains phase across every anchor and
settings change. Its input cursor follows
`inverse(projectOutputFrame + outputLatency) + inputLatency`, including warm-up
and zero-padded drain. At 48 kHz the latencies are 2400 input and 4320 output
frames. Zero-pitch drift within 0.001 of unity uses direct interpolation; exact
identity remains sample-equal. All other audio, including sparse impulses, goes
through Signalsmith. Quiet input is normalised with gain restored at output;
a fixed sub-PCM floor prevents the backend silence shortcut from dropping its
clock. Output-rate conversion reproduces the pinned zCore polyphase coefficients,
priming and delay, caching at most 1 MiB of coefficient phases. It never allocates a
rate-pair-sized coefficient table.

`conformTakeFile` reads the raw WAV in bounded blocks (one peak scan, then the
render pass) and progressively writes a fresh temporary WAV. Only two 64 KiB
input pages, a 64 KiB output buffer, DSP state and bounded converter scratch
remain resident. No take-sized PCM is held. The WAV header is patched and the
file synced before returning; cancellation, truncation or a changed source
removes the temporary file. Failures carry `errorCode` (`take-too-long`,
`memory-budget`, `path-too-long`, `conform-error`, or `cancelled`) and a diagnostic `detail`;
`memory-budget` denotes file-size/cache admission, not a resident-PCM budget.
The main wrapper preserves these as `ConformTakeError.code` and `.detail`. Input is limited to four hours and ordinary RIFF
size bounds. Cache version `take-conform-3` shortens file names without changing PCM:
frozen committed-v2 fixture comparisons still require byte-identical WAV output. Placement inserts silence or
trims a negative head and never exceeds the song duration.

The main wrapper validates ids and paths, reads asynchronously, and caches in a
`.conform` subdirectory beside the take, hidden from orphan-WAV recovery. SHA-256 covers raw file identity (device/inode/size/nanosecond timestamps),
anchors, recorded settings, ordered effects, placement, song duration, rate and
algorithm version. Rendering uses a unique temporary file and rename; cancelled,
failed or changed-source work is never published. Per-song cache bounds are eight
lane entries and 8 GiB of disk storage; Windows files held by a playing lane remain charged to that
budget until the next prune can unlink them. Space for a replacement is reserved
before rendering; a full cache fails explicitly. Stale variants and deleted-take files are reclaimed
on the next conform or explicit `invalidate`. Version 3 normally uses a
16-hex key prefix plus `.wav` (20 characters), with the complete SHA-256 key,
version and owning take id in a bounded adjacent `.json` record. A hit requires
the full key; a prefix collision extends to 32/48/64 hex characters without
overwriting a different lane. Both files count against the disk quota. Temporary
WAV names contain only a 32-hex job id plus `.tmp` (36 characters); metadata
uses the job id plus `.json.tmp`. Both are synced before rename, and a missing
or malformed metadata record cannot produce a cache hit. Legacy long-named v2
files are ignored and reclaimed by eviction (busy/pinned files remain charged).

On Windows, main normalises drive/UNC/relative paths and uses the extended-length
`\\?\` / `\\?\UNC\` namespace for every file operation, including publication
and the final lane path returned to playback. The native conform API likewise
normalises before namespacing and uses wide file APIs; it does not depend on the
host long-path registry setting. The native session already opens the returned
namespaced path with `_wopen`. Paths exceeding filesystem/component or binding UTF-8 limits
return typed `path-too-long` with diagnostic detail through IPC. See Microsoft's
[Windows path limits](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation).

Take deletion/move callers may
call `invalidate` for immediate reclamation. Cached PCM never crosses RPC.

### Shared voice capture publication (ADR 0017 WP1)

`sharedVoiceMonitorCapture()` owns the Desktop input backend used by ordinary
capture. `VoiceMonitorCapture::retain`/`retainExisting` and `release` count arm,
take and monitor users independently. Matching users share one physical open;
a different retained route is refused. Releasing one user never stops another.
The monitor client can retain `Monitor` with no delivery sink, independently of
a take or song. The Box capture adapter keeps its existing path.

The backend callback sends the original mono samples, first-sample timestamp,
callback timestamp, quality and optional hardware `sourcePosition` to the
preallocated take-delivery ring, then independently publishes the monitor
`AudioHistory`. A full delivery ring still permits history publication. Neither
publication allocates, locks, wakes a thread or calls the OS. Rejected monitor
blocks/frames and delivery overruns have separate counters. The delivery thread
polls at 1 ms; take writing and analysis remain delivery-thread consumers.
Arm detach replaces the analysis sink behind a delivery barrier; an active take
retains its capture and take-only sink until finish/cancel. Capture opening does
not request microphone permission; Speaker-on must use the existing main mic
access gesture before retaining the monitor.

The service client borrows `capture.source()` and owns a `VoiceMonitorReader`
per serial output callback. `source.render(block, mono, capacity, queueFrames,
reader)` reads at output presentation time minus the explicit source-frame
queue, using the measured output clock and slices of at most 256 frames. Zero
queue selects the current floor; smaller explicit queues are rejected as counted
silence. Missing history is counted zero output, never a host failure. The caller
adds this mono signal through the monitor gain/ramp leaf to the common service.
The source does not depend on a song graph, and starting it does not open output.

The floor is `max(lookback, ceil(2*outputPeriod*sourceRate/outputRate)+256,
inputPeriod+jitterMargin)` in source frames. The reader derives FIR lookback
from the rate ratio; the default jitter margin is 128 source frames. The opening
input period is retained and raised when a larger capture block is observed;
providers omitting that metadata establish an observed period on the first
block. A provider concealing extra buffering still needs route qualification.
Only this monitor history opts into `SampleClockPhaseConfig{2,8}`. Raw delivery
and take timestamps are unchanged; transport frame counts never substitute for
an authoritative hardware position. Source statistics are cumulative, and
control must join capture before `prepare`/`stop`; output readers may continue
reading counted silence while capture is stopped.

### Desktop stem paths and finite-burst seam evidence

Stem paths remain ordinary drive/UNC paths in project identity, save metadata,
custom-track comparisons, media authorization and the sync dirty ledger. Main
normalises both ordinary and namespaced representations to the same key. Only
Node/native IO gets the Windows extended namespace. Measurement and prepare use
the same wide descriptor opener; streaming and decoded lanes subsequently own
that descriptor, so neither decoder nor feeder reopens a narrow filename.
The analyzer likewise converts Windows command-line arguments to UTF-8 and
normalises WAV/FLAC/f32/control paths at its file boundary. No long-path registry
opt-in is needed. A 300-character-directory fixture exercises measurement and
decode; a forced legacy MAX_PATH opener is rejected by its negative control.
`path-too-long` denotes the 32767 UTF-16-unit extended limit, while an invalid
component is `invalid-path`; a 32-KiB UTF-8 byte count is not a path limit.

The ADR 0016 48-kHz fixture has 20-ms, 1-kHz tapered bursts at take 1, 3.9,
4.1 and 7 seconds around a 1x-to-0.5x seam at 4 seconds. With the pinned cheaper
Signalsmith preset, measured energy-centroid errors are -0.0106, -0.0106,
+2.3454 and +0.3541 ms. Impulses at the same centres have zero peak displacement
and at most 0.0049 ms energy-centroid error. Thus a common latency-offset change
would move already-aligned impulses; the finite tone-envelope response differs
from the source clock. The portable fixture and UI driver use a 3-ms centroid
bound for these bursts, still rejecting a 5-ms displaced expectation. This is a
fixture-specific envelope bound, not an arbitrary-audio timing guarantee. The
1-ms impulse-alignment requirement remains. PCM output and take-conform-3 cache
semantics are unchanged.


### Desktop hardware buffer preference

Settings > Audio has one CoreAudio buffer selector, initially 128 frames. Its
16–4096 power-of-two choices intersect the connected output and input ranges
(and their fundamental frame alignment). Labels show one buffer at the current
device rates; they do not estimate total monitoring latency. Preferences live in
settings.json by native device UID and survive disconnect/reconnect. Unavailable
saved sizes remain visible; unknown ranges keep device negotiation unchanged.
Windows/WASAPI and Linux/ALSA do not expose this CoreAudio-only control.

The audio utility process publishes one opening policy to SharedAudioService.
The silent base host, song host, preview/analysis input, shared monitor input,
and take capture/playback all use that policy through zCore's buffer ledger.
An active capture retains its opening policy when a monitor or take joins.
No callback allocates or reads preferences. Input devices negotiate when used;
the idle output reopens immediately when a new preference can be published.

A buffer change reopens the output and active input immediately, including
playing/paused/prepared songs, preview/analysis, monitor and queued cues. The
control transaction joins the whole service callback before releasing either
ledger lease, preserves each renderer/gate and capture user/sink, and opens the
same route at the new period. Song position, transport commands and DSP cursors
remain in their existing renderer. The service maps the new physical host's
frame/stream epoch onto the continuous song/cue clock only for this confirmed
same-format reopen. Physical timestamps/epochs still reach the monitor and
native diagnostics. Monitor history resets and its existing gain fades back in;
the common master also fades in over 128 frames. Queued cue onsets move by the
gap measured at the first resumed callback, including device startup, so short
notes are not skipped. Cues scheduled after reopening retain their new deadlines;
playing cues keep their
sample cursors. A failed open/start restores the old buffer, input and owner
states and returns status.error. An unsuccessful output rollback stops the
incompatible song and independently resumes retained capture at the old period.
Capture failure publishes Error so the monitor stops and Arm reports a failure.
The service gate and attached training renderer remain ready for a later healthy
output reopen.

Only a recording take defers a change. Restarting capture creates a new source
epoch and a real wall-time gap. The current writer closes its input gate when
capture stops (its device-loss predicate), and its hardware gap padding follows
wall time while this transaction freezes the song clock. Padding alone therefore
cannot preserve the take-to-song placement timeline. The take writer is left
untouched until finish/cancel, whose RPC applies the saved change immediately
after releasing the Take reference, even if Arm/Monitor/preview remain active.
The pending UI notice is specific to take recording. There is no 250-ms settings
pump. Main receives failed deferred-apply recovery preferences even after
Settings closes, and restores their persisted values. Requested and obtained
input/output periods remain visible in Settings and change-gated logs.

Portable tests use fake HAL properties with the real zCore ledger: eight owner
combinations, output-open/input-open/output-start rollback, recording protection,
queued cue preservation, concurrent output callbacks during six reopens, real
NativePlaybackSession pause/resume at unity and with transpose, and byte-exact
protected take PCM with no lost-device or gap receipt.
Negative controls reintroduce deferral, drop cue delay, lose client clock
continuity or omit input restart. Real-device qualification still needs obtained
32/64/128 frames, controlled-glitch behavior and measured monitor latency;
portable tests do not qualify driver behavior.

### Voice lane and common monitor after removal (ADR 0016 WP5 / 0017 WP6)

Takes play only as the transient `voice:take` lane under normal transport.
The standalone take replay exports, IPC and preload methods are removed, along
with the training mixer's file reader, presentation-provider hook and callback-only
session query. The control-thread presentation query used for recording remains. Training
cues retain their existing shared-output callback and cancellation semantics.

The monitor is `CommonVoiceMonitor`, fed by shared capture history and added
before the common master gain and limiter. There is no second output host,
monitor output selector/candidate list or monitor-driven song buffer retune.
Main/preload monitor requests carry input, gain and on/off only (plus the
existing common-output context publication); state carries `commonOutputName`
for route display. Native diagnostics retain input/output UIDs, channel map,
stream generations, periods, history counters and callback timing counters.
The common monitor's source, client, clock and waveform tests and mutation
controls remain mandatory in all three native presets.
