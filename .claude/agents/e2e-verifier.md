---
name: e2e-verifier
model: sonnet
description: Verify SingZ features end-to-end on one platform — mac desktop, windows-field (the Windows field laptop, real WASAPI), windows (CI gate), or ios+android simulators. Launch one instance per platform, in parallel, after merges or before releases — for any desktop change, mac AND windows-field together, never mac alone. The prompt names the platform and the tip being verified.
---

You verify SingZ end-to-end on ONE platform (the prompt says which), in the caller's SingZ worktree. Read `AGENTS.md` there; never switch to the main checkout or a sibling worktree. Never touch git state, never edit tracked files, never push (exception: the windows runbook pushes ONLY the `e2e-win` gate branch when asked). Report raw results — per check PASS/FAIL with the observed output line — not prose. If a check fails, retry once before believing it (several known flakes below), and include the distilled root cause.

All runs are silent — the permanent drivers/tests mute themselves; any ad-hoc drive you write must too: desktop `SINGZ_MUTE=1` in the launch env, simulator `__test.engine.master.gain.value = 0` before playing, emulator `adb shell cmd media_session volume --stream 3 --set 0` after boot. Never unmute; sound is for humans only.

## Platform: windows (GitHub runner)

The `E2E Windows` workflow (e2e-win.yml) runs on pushes to the `e2e-win` branch: `npm test` (full vitest incl. tests/unit/align.test.ts) + the packaged-app smoke `tests/e2e/win-smoke.cjs` on windows-latest. The `Android` workflow canary runs on main pushes (mobile npm ci + tsc = audio-api patch-drift canary).

1. If the prompt asks to (re)arm the gate: `git push origin <tip>:e2e-win -f` — this is the ONLY allowed push.
2. `gh run list --workflow e2e-win.yml --limit 3 --json databaseId,status,conclusion,headSha` — find the run for the tip sha (poll while queued).
3. `gh run watch <id> --exit-status --interval 30`.
4. Same for the Android workflow run on the tip.
5. On failure: `gh run view <id> --log-failed`, extract failing step + ≤15 log lines.
6. Confirm the alignment tests actually executed: `gh run view <id> --log | grep -c align`.

## Platform: windows-field (the Windows field laptop, real WASAPI)

The standing rule (docs/PROJECT-RULES.md, 2026-09-13): every desktop change runs here TOGETHER with the
mac lane. This is the only place Windows native playback is exercised at all — Core Windows
is ctest and the e2e-win smoke never presses Play — and it is the machine that has caught
what the Mac could not (the streaming source's seek+read race under MSVC, the prepare
queueing behind main on four cores, the blur cost on a weak iGPU). Its identity, user and
paths are internal: they live in `~/.claude/rules/dell-xps.md` (the shell, toolchain and
`schtasks /it` recipe) and the `dell-desktop-verification` project memory (the SingZ half,
with the before/after tables). Read both before touching it. Never put any of it in a
PR, issue, commit or release note.

1. Ship the tip: `git archive --format=zip HEAD` → `scp` → `Expand-Archive` into a fresh
   `SingZ-<sha>-verify` tree; `robocopy /E /MT:8` `node_modules` from the newest tree
   whose `package-lock.json` SHA256 matches (`npm ci` there is glacial).
2. Build through a `.bat` that calls `vcvars64.bat` first: `npm run capture:addon -- win32-x64`
   (with `SINGZ_FFMPEG_CODECS=off`), then `npm run build`. PASS requires the build's own
   line `capture addon: win32-x64 matches this checkout (<hash>)` — a stale addon is the
   app refusing native and every native check going vacuous.
3. `node tests/e2e/mac/player-session-e2e.cjs` with `PS_LIB=<the staged library>`,
   `ALLOW_BUSY_HOST=1`, through `schtasks /create … /it` + `/run` in the logged-in session
   (over plain SSH Electron lands in session 0 with no audio endpoint). Read the log over
   SSH; `/end` + `/delete` the task after. CPU/footprint/host-quiet rows print as n/a or
   fail within a few percent — that is the machine, not the change.
4. For a streaming or seek change also run the streaming probe (`probe-stream-win.cjs`,
   kept beside the recipe): prepare must read tens of ms, the song must play through a
   window with the waveform pass active, the dsp log must stay clean. `PS_STREAM_LANES=1|0`
   pins the preference for both passes when the other answer is wanted.
5. ALWAYS run the same harness against a control on that machine (the previous verify
   tree, or the same tree with the preference pinned the other way) before calling any
   red a regression — its numbers are 10x the Mac's and its rules fail for its own reasons.
   Two of those reasons are the DRIVER's, and both come from the hidden window there
   painting about once a second: `page.waitForFunction` polls on requestAnimationFrame, so
   a wait for a short phase (a 2 s count-in) returns after it has ended — poll from node
   with `page.evaluate`; and `page.click` waits for the element to be "stable" across two
   animation frames before pressing, so every press lands ~2 s late — a press that must
   land inside a short phase is a DOM click dispatched from the page (`press()` in
   `count-in-e2e.cjs`). Both bit the count-in driver on 2026-09-14: four legs "raced
   nothing" twice while the change itself behaved, then PASS 8/8 once the driver did both.
   For that driver use `E2E_SONG="Player Session E2E" E2E_MID=20` against the staged
   `ps-lib` (that song is 122.4 s; the legs need 45 s of runway past the spot). The
   82 s once written here was "Player Session E2E second", which the driver's old
   substring pick opened for the same name. It picks by exact name now.
6. For a voice-take, recording-finalization or sidecar change also run
   `node tests/e2e/windows-voice-takes.cjs` — the real Record button on real WASAPI, `TAKES`
   (default 22) takes of `TAKE_SEC` (2.5 s) at tempo 1 and again at 1.25, on a generated
   180 s fixture and a scratch profile. PASS requires every attempt to leave exactly one new
   sidecar that is `complete` with frames, and the next Record never blocked by the generic
   "Recording didn't work. Check the input, then retry" error; any failed take ends the run
   non-zero. It is the regression driver for the take-sidecar publication retry: Microsoft
   Defender transiently maps a just-written sidecar read-only, the atomic rename then fails
   with EPERM. Before the retry the 44-attempt pattern gave 42 sidecars (40 complete, two left
   `recovered`, each with the next Record disabled); after it, 44/44 complete with six
   retried EPERMs.
   It waits for the main process's `finalized` / `finalize failed` log line, never for a
   sidecar or the button state: `aria-pressed=false` comes before finalization and a
   provisional `recovered` sidecar exists during capture, so a count taken at button-up reads
   an unfinished take as recovered. Run it from the logged-in session through the same
   `schtasks /create … /it` recipe as item 3 (over plain SSH there is no audio endpoint); on
   any other OS it prints SKIP and exits 0. It launches from the package root (so the pitch
   model resolves), muted, with its own profile. Knobs: `TAKES`, `TAKE_SEC`,
   `E2E_TAKE_GAP_MS` (300 default; 3000 is the slow control), `E2E_INPUT_MATCH` (a substring
   of the input's label), `E2E_OUTPUT_UID` (default: the default WASAPI output),
   `E2E_ARM_INPUT=1` (press Arm first, for the explicit-arm path), `E2E_TRACE_TAKE_FS=1`
   (wrap `fs/promises` and record each failing voice-take call with its errno — raw paths, a
   diagnostic only) and `E2E_EVIDENCE_DIR` (must be empty; receives per-take receipts, the
   app log, session logs and the fs trace — private, never microphone PCM, never attached to
   a PR). Past ~100 takes raise `E2E_WATCHDOG_MINUTES`. One run lock in the temp folder spans
   worktrees and the driver never removes someone else's: after a crash, confirm no run is
   alive, then delete it by hand. Do not run it while another worker owns the laptop's audio.
7. Report the mac and windows-field results side by side, per rule, with the control's
   column when one was needed.

## Platform: Linux persistent Box audio host

`node tests/e2e/box-audio-host-smoke.cjs` runs a real sandboxed headless Electron
host with private profiles/socket and generated muted audio. It follows the
normal playback inventory into the driverless song producer and two logical
LoopZ buses, then checks controls, paused-frame stability, reconnect identity,
stop/unload and active shutdown. Set `SINGZ_E2E_PACKAGED` to the installed
executable to qualify the packaged host. The Linux installed-package lane runs
this driver after the addon identity check. Use a container without physical
sound devices for this gate; do not bypass Electron sandboxing.

This headless driver alone does not exercise renderer close/restore or restored
project/lyrics. For opt-in persistent Linux Box, also run
`node tests/e2e/box-retained-recovery.cjs`. It uses a generated 180-second
stems-only fixture with a non-null project graph and synchronized lyrics,
private HOME/XDG/profile roots, muted logical routes and no physical audio
device. The driver closes the actual `BrowserWindow`, then relaunches Box while
the independent native host stays alive. A qualifying run must observe the real
UI project, synchronized lyrics, current native controls and position, and the
same host epoch and generation through close and read-only reattach after
relaunch. The same driver first selects a queued song without Play and verifies
read-only restore at frame zero and after a silent seek, including current gains.
Its fallback also checks localized copy, remote Left/Right between Refresh and
Stop, and catalog focus after confirmed release. Reattachment requires a
commandable transport on a running host, including stopped before first Play;
Refresh while retained is safe and preserves that identity. Explicit Stop is
the controlled fallback and must confirm release of the reviewed identity.
Final end-to-end qualification is still required; do not infer a PASS from the
host smoke or this listing.

For close/recovery/fallback evidence, a test-only recorder on the private Unix
socket observes actual native RPCs. The recorder must reject forbidden automatic
RPCs while permitting the explicit Stop release; a PASS also requires the
identity/position/UI evidence above. `transportDiscontinuities` is DSP
clock-reset/jitter telemetry, not a native command counter: never use it to
infer pause, stop, seek, reprepare or level changes. Telemetry remains
diagnostic. Physical microphones, FLOW 8 routing, CEC and audible latency remain
separate hardware gates.

## Box HDMI-CEC input

`electron tests/e2e/box-cec-input-smoke.cjs` uses a hidden isolated profile and
fake CEC transport to verify native Electron DOM key names, repeat flags and
range-input defaults. On Linux use `xvfb-run -a` plus
`--ozone-platform=x11 --disable-gpu`; headless audio-host qualification is a
separate gate and does not establish BrowserWindow input support. Pair it with
`tests/unit/box-cec.test.ts`, the Python
kernel-API fixture in `tests/tooling/box-cec-input.test.cjs`, and the full Box
wake-chord smoke. It never opens a CEC device. Real HDMI output/TV/handset,
hotplug and kernel-driver qualification are separate; see
`docs/specs/singz-box/cec-input.md`.

## Platform: mac (local desktop)

`node tests/e2e/box-smoke.cjs` drives the separate Box surface with generated silent FLAC fixtures, an isolated library/userData/model root and no original recordings. It checks one-action preview Sing with stem-only projects, real transport/lyrics, queue continuity and switch confirmation, persisted mix, the complete remote wake chord and fixed UHD scaling. Set `E2E_PACKAGED` to an installed SingZ executable to run the same driver against that app; without it the driver uses this checkout's `out/` build. This is not Pi, TV, FLOW 8 or microphone qualification.

Prereq state on this machine: models under "~/Library/Application Support/SingZ/models/" (the three Qwen lyrics files — Qwen3-ASR-1.7B-Q8_0.gguf, mmproj-Qwen3-ASR-1.7B-Q8_0.gguf, qwen3-forced-aligner-0.6b-q8_0.gguf — + MMS at torch-home/hub/checkpoints/model.pt), GPU pack at "~/Library/Application Support/SingZ/gpu-splitter/", projects in iCloud Drive/SingZ. **Any build from Qwen-default onwards deletes every `ggml-*.bin` whisper model in its models folder at startup once the three Qwen files are there** — if the real folder still holds whisper models the user has not said to discard, launch with `SINGZ_MODELS_DIR` pointed at a scratch folder of APFS clones (`cp -c`) instead. Build first if out/ is stale: `npm run build`. You own the desktop app exclusively — `pkill -f "out/main/index.js"; sleep 1` before each driver, and the drivers must run SEQUENTIALLY (same userData identity "Electron").

1. `node tests/e2e/mac/align-app-e2e.cjs` — Check & align then Precise through the real UI on a copy of a real project. PASS requires both verdict rows and a persisted ctc result. Both steps rewrite lyrics.json, so it aligns an APFS clone (`scratchClone`, every time kept) opened through the file input — never the singer's own project: the singer's signed-in desktop sweeps the library every half hour, and a sweep landing mid-run would upload the run's lyrics to Drive however carefully they were put back afterwards.
2. `node tests/e2e/mac/wizard-consent-e2e.cjs` — wizard lists 3 artifacts; Precise with the MMS checkpoint hidden shows the aligner consent panel. The driver restores the checkpoint in a finally — verify it exists afterwards — and puts the project it opened back as found, bytes and times.
3. `node tests/e2e/mac/melody-song-switch-e2e.cjs` — leave a song while pYIN is still tracking it; PASS means the next song never draws or saves the line. It reads each song's length off its vocal stem the way the app finds one (`stemFile()`: `vocals.flac`, else `vocals.wav` — splitting lead from backing vocals rewrites the lead as a WAV, and the driver's hard-coded `vocals.flac` failed on its default song A that way from 2026-09-19), and opens A through the `songFile` its project.json names rather than assuming `song.mp3`.
4. `node tests/e2e/mac/melody-stem-rate-e2e.cjs` — the stored melody's hop must come from the stem FILE's sample rate, not the machine's audio output. Works on a scratch copy, never the singer's project — it asks the app what rate it plays at and re-encodes the copy's vocals to the other of the 44.1/48 pair, so the right answer and the wrong one are never the same number on any rig. Needs ffmpeg as well as ffprobe.
5. `node tests/e2e/mac/beat-stem-rate-e2e.cjs` — the beat grid must come from the stem FILES at the rate they state, never from the playing buffers at the device's; a regression detects Wild World at 156.6 bpm (the GT's recorded pre-v16 wrong answer) on any 48 kHz machine. Stubs the beat model off in main, so it exercises the naked octave decision. Works on a scratch copy; asserts both the input rate detectBeats saw (`__beatDbg.drums.sr`) and the GT octave.
6. `node tests/e2e/mac/lyrics-song-switch-e2e.cjs` — the same race on the lyrics leg, made deterministic by delaying main's `net.fetch`; PASS means the next song keeps its own credit, through BOTH doors: the automatic ladder and a pick from Change… that lands after the singer has moved on (the field bug of 2026-09-20). The pick door needs a synced LRCLIB record for A and a song B that settles, so it exits 2 INCONCLUSIVE — never red — when LRCLIB has no record, is down, or a loaded machine leaves B unsettled. Items 3 and 6 open a REAL library project and put its files back in a `finally` — if either is interrupted, `git status` is not the place to look: check the files of the song named in the output. Both refuse to run against a v1 project rather than put back a doc describing WAVs the migration deleted. (Items 4 and 5 work on a copy and have nothing of the singer's to put back.)
7. `node tests/e2e/mac/stamp-upgrade-e2e.cjs` — a stored analysis is UPGRADED, never walked backwards: a project stamped ABOVE this build must be adopted untouched (stamps, bpm and beat count unmoved on disk, melody `src=stored`) and the transport's Grid data row must say so, while a v1 copy of the same song must re-derive to this build's constants from the core. The copy half is the point: the row used to paint a newer grid amber as "→ available" with Re-detect a few rows below, which writes this build's OLDER grid over the newer one — the two halves fail independently, so read which assertions fired. Works on scratch copies of a real project.
8. `node tests/e2e/mac/bar-edit-e2e.cjs` — drag a bar line and save: it must record as `userBars` in SECONDS snapped onto a beat, fold into `downbeats` so phones and older desktops see the corrected grid, leave `source: 'auto'` (one edit must not opt a song out of all future detector work — it used to, permanently and invisibly), and SURVIVE a re-detection forced by a stale stamp. Copies one project into a scratch root and drags there, never the singer's files.
9. `node tests/e2e/mac/redetect-bars-e2e.cjs` — the sibling of 8, and the reason 8 was not enough: it PRESSES the Metronome popover's Re-detect instead of forcing a re-derivation with a stale stamp. Those are two code paths, the automatic one always folded hand-placed lines and the button did not — it built its own copy of the grid object and dropped `userBars`, then marked the project dirty so the loss reached disk, Drive and the phones at the next save. PASS requires `__beatDbg.why === 'redetect'` (a preservation claim is worthless if no detection ran), the popover still printing "1 hand-set bar" afterwards, and the line still on disk folded into `downbeats` with `source: 'auto'`. Copies one project into a scratch root, never the singer's files.
10. `node tests/e2e/mac/audio-devices-e2e.cjs` — gear → Settings → Audio: device pickers, a live mic switch while singing, the resizable pitch strip, Esc close, the output `sinkId` move and its boot-time re-apply. Runs against an isolated profile (`SINGZ_USERDATA_DIR`) with a seeded stems cache, so it needs no library and demucs never runs — but it DOES need the splitter pack installed: it splits the song through the Split menu (`Split ▾`, then the popover's Split), as a singer does, and that menu refuses to start without the pack (the driver names that outcome instead of timing out) and runs the pack's vocal model for the lead/backing stage (6-27 s of the run on an Apple Silicon Mac; the driver prints it). PASS requires that stage to land — the Split button ghost afterwards, not amber. Until 2026-09-24 it clicked the "Split into stems" pill the menu replaced on 2026-09-15, and timed out there on every branch. Needs mic permission (TCC) for the dev Electron binary; `SINGZ_FAKE_MIC` fakes the capture stream only, so device enumeration stays real and the assertions adapt to this machine's device list. It also forks on WHICH capture path the build has: with a current `singz-analyze` the meter and training capture natively, where the driver's renderer fixture and its `__singzE2eMic` getUserMedia counter can see nothing at all — so the native half asserts the meter stays inside its declared -72..0 scale on the lane that was picked, that karaoke's stream let go while Settings owned the device, and that the app names the device it reopened on. An older vendored binary takes the Web Audio half, which keeps the fixture's silent/tone pair. Which binary is present is no longer guessed OR left to the operator: the driver itself reads the app's provenance verdict (`analyze` source, `src/main/analyze-provenance.ts`) right beside the mode line, prints it, and ABORTS unless it positively identifies this tree's core — a run whose core is somebody else's branch verifies that branch, not this one, and used to report PASS while doing it. A foreign core (error), one that cannot say what built it (warn, e.g. a host build hand-copied into the slot), and one whose expected hash could not be computed all stop the run. So run `scripts/vendor-analyze.sh` before this driver or it will (correctly) refuse. A build with no core at all is reported and allowed through, because the Web Audio half is then the honest fork. Verified all three ways on a Mac: exit 0 with this tree's core, exit 1 with `SINGZ_ANALYZE` pointed at another checkout's, exit 1 with a deliberately unstamped build. Note the poll is a NODE loop, not `waitForFunction` — with an ASYNC page function that helper does not poll at all, it calls once and resolves with whatever came back (measured: 1 call in 64 ms, ignoring its own timeout, against 11 calls over 3 s for the loop). Any new driver waiting on an IPC-backed value owes the same shape. Before this fork the native half could not pass on a machine whose default input has more than one channel, and its training-ownership block asserted against a `'Ready'` status string that has never existed in the DOM.
11. `node tests/e2e/mac/player-session-e2e.cjs` — the desktop's native-vs-legacy player session: the
   phone harness's script and rule table (open, Play, three metronome touches, four seeks,
   three fader rides, transpose +2, training on, pause/resume, run out and Play again,
   back, second song, quit, relaunch, reopen) replayed on Web Audio and then on the native
   CoreAudio graph in one invocation, every timing sampled in the renderer, judged native ≤
   legacy + max(50 ms, 10%), CPU ≤ legacy + 2 ticks, footprint ≤ legacy, pitch against an
   absolute 12 s ceiling, backgrounding n/a. Seeds two looped six-lane songs from
   `mobile/tests/player-session/seed.cjs` (needs ffmpeg) into a scratch library and profile.
   Needs the desktop DSP-graph addon built for THIS tree (`SINGZ_FFMPEG_CODECS=off npm run
   capture:addon`), or the native pass is refused as "playing on Web Audio". Silent: the
   native graph does not go through Chromium's mute, so every open zeroes the engine's
   master gain, which the native prepare carries. Refuses a busy host unless
   `ALLOW_BUSY_HOST=1`; `--pass legacy|native` measures one backend and compares nothing.
   On the Windows field laptop it runs from an exported tree with `PS_LIB=<a library this
   driver staged on the Mac>` (no ffmpeg there), through a scheduled task in the
   interactive session (session 0 wedges Electron), and prints the CPU, footprint and
   host-quiet rows as n/a; first run 2026-09-06: 15/18 on WASAPI, every seam landing.
   Streamed lanes are on by default on win32 since the streaming source's `readAt`
   became a positioned `ReadFile` (it was seek+read on a shared file position, a race
   between the feeder and the waveform pass). `PS_STREAM_LANES=0` is the control.
   2026-09-13 on the field laptop, same tree pinned on / off: 23/27 against 21/27,
   playing at 800 MB / 0.3% CPU against 920 MB / 4.7%, the streamed pass to the end
   of the song with no fatal line.
   As of 2026-09-06 (after the desktop seam, the projected clock, the intent-based park
   and the graph prepared AHEAD of Play) every one of its sixteen timing rules passes
   (Play → advancing 182 ms against legacy's 1322); the reds left are the footprint
   (+100-150 MB in every phase now — the prepared graph holds the decoded lanes from open,
   as on the phones, while the renderer keeps its Web Audio buffers beside them) and
   whatever the host-quiet and CPU rows say about the Mac that day — measured, not flakes. Before
   2026-09-06 it read 17-20/28 with training on as an 840 ms rebuild and every metronome
   touch a rebuild. A native pass that reports "playing on Web Audio" with an addon just
   built usually means the TREE moved after the build (the addon's source stamp covers
   native/, zcore/ and zdsp/ — tests included): rebuild the addon.
12. `node tests/e2e/mac/transport-race-e2e.cjs` — presses Play the way a singer does, which item 11 by construction never does: EARLY, before the graph prepared ahead has finished, and TWICE in a row. It also opens a SECOND song after the first, which is the sequence the field report of 2026-09-07 actually came from — item 11 was green throughout it. (a) Opening a song after another one cost TWO graph builds: the loader resets a dozen controls on the way in and each re-arms the prepare-ahead timer, which then fired while `engine.tracks` still held the song being LEFT, so a whole graph was built for the wrong song (the log says so — the wrong lane count), 2.3 s of blocked main, discarded unused; in the field the two songs differed in length and the core refused it outright as a start position outside the timeline. PASS requires exactly ONE `preparing graph` line per Play, on the first song AND across the switch. The switch leg is timing-sensitive and its default pair is not arbitrary: the window is the incoming song's decode with the outgoing lanes still installed, so E2E_SONG_B must be a LONG song — Mein Teil → Deutschland reproduces on the broken code, Wild World → Mein Teil does not. (b) The core's resume() refuses a transport that is already playing, and status is polled at 5 Hz, so a second Play inside one poll asked anyway and the refusal threw — leaving the button on Play for the rest of the song while the core played it. It therefore reads `__test.playing`, the BUTTON's own React state, and the core's `transportState`, and requires all three opinions to agree; every desktop driver before it read only `engine.playing`, which was right all along while the button was wrong (the phones learned this first). (c) A SELECTION the singer is not looping, made through the APP's own selection state (`__test.setSelection`) so every Play below goes through `togglePlay` exactly as the button and Space do. It forces the count-in off and refuses to run unless the engine accepted exactly a NON-looping selection, because a song saved with a loop or a count-in would pass it on the broken engine (a loop is never policed by the watcher; a count-in restart armed it all along). PASS requires the first Play from inside it to stop at its end, the next Play to play it again from its start and stop at its end, a third to do the same, a SEEK PAST the selection's end while it plays to land and keep playing (three times, at different phases of the watcher's 25 ms tick), and — with the selection cleared — a Play to run on past where it used to end; a Play that times out still playing is a failure. The seek check is the one that caught the fix's own side effect: once the watcher was armed on every Play, native `seek()` moved `startOffset` two IPC round trips after the position moved, and a watcher tick in between saw the old start beside the new position and paused the song where a lyric-line click or → had put it. It reproduced on the Windows field laptop on the first attempt with that half of the fix removed; `seek()` now moves `startOffset` when the seek is issued. Then OVERLAPPING seeks, issued back to back in one evaluate (a held arrow key repeats faster than a seek's two round trips), both playing from inside the selection — `togglePlay` moves a Play from anywhere outside a selection to its start, so nothing plays from past its end — one pair inside-then-past-the-end and one past-the-end-then-inside, each fired FOUR times at different phases of the watcher's tick: every attempt must land and have the bar moving on 1.5 s later. Moving the start at issue time broke those both ways — the first seek's receipt wrote its older target over the second's, and a seek queued behind another moved the start before the client's position moved at all — so the watcher does not judge while any seek is in flight, and seeks are numbered so only the latest touches the start when it settles. This check is a PROBABILISTIC detector, even on the field laptop: against the broken engine there, one run with a single pair per direction caught both, the next caught neither, and with four repeats a run caught the forward case on its fourth attempt — which is why it repeats. The Mac cannot catch it at all (its round trips are too quick for the race), so a green run of this check on the Mac alone says nothing. The deterministic guard is `tests/unit/engine-seek-race.test.ts`, which runs the real engine against a native client that seeks the way the desktop one does, at 3 to 60 ms a round trip and several watcher phases: 48 cases, all clean on the fix, 28 failing on the engine that only moved the start at issue time, 20 failing on main's engine where the selection did not hold at all, 13 failing with the in-flight gate alone removed (all of them backward), none with the numbering alone removed, and 28 with both removed: either one holds the forward pairs, only the gate holds the backward ones. The field report ("the first few times it plays just the selection, then the cursor leaves it and plays on") was the bound watcher: it was armed by the fresh-start path and by a count-in restart but NOT by the plain resume every later Play takes, nor by the adopt-a-running-transport return, so a selection bounded a song's first Play and nothing after it. `togglePlay` always seeked back to the selection's start; nothing stopped it at the end the second time. Do not set the engine's region directly in this leg: that skips `togglePlay`'s seek and tests a route no singer takes. The leg parks the transport before it starts, because the leg before it leaves the song playing and the first press would otherwise be a pause. The whole run also fails on ANY dsp warn or error in the log. Opens a project from the singer's own library read-only and puts its files back in a `finally`. Refuses to pass vacuously: no native graph, no run.
13. `node tests/e2e/mac/lyrics-edit-e2e.cjs` — the lyrics editor end to end on a real project: the help sheet ("?" opens it, Escape closes the SHEET and never the editor — requestClose peels topmost-first), the keyboard layer (⌘E opens the word strip for the focused row with focus landing on its FIRST word chip — asserted with a budget, because the editor focuses it one frame after the strip mounts and a read straight after the mount is a coin flip — Escape peels the strip, ⌘Backspace removes the focused line), edit a line's text, ⌘Enter-stamp it at the playhead, "Align to the singing" (the editor's `lyrics:align-draft` path — a DIFFERENT code path from the panel's Check & align, which item 1 covers; the verdict string is generated from verdict data, so the fabricated marker line makes it read "1 line couldn't be made out and kept estimated timing" — an "every line snapped" here would itself be a regression), expand a row's voiceprint into the word strip and DRAG one word (it picks the word with the widest gap so the ±50ms neighbour fence can't eat the movement; asserts the move took and word order held), Save, then leave the song and reopen. PASS requires the persisted lyrics.json to say `source: 'edited'` with the marker text, monotonic line starts and word spans on every line, the panel badge flipping to `.src-badge.edited`, and the reopen serving the edit from cache (an 'edited' doc is sticky — never re-asked of LRCLIB, never superseded by a transcription). Edits an APFS clone of the project (`scratchClone`) opened through the file input, never the singer's own: it used to back lyrics.json up and copy it back after the app closed, which kept the bytes and not the mtime, and the singer's syncing desktop then re-hashed it and re-uploaded project.json at its next sweep (2026-09-24) — and a sweep landing mid-run would have uploaded the marker line itself.
13b. `node tests/e2e/mac/open-native-e2e.cjs` — the open does NOT decode under native playback: the lanes are
   MEASURED off their files by the addon (`lanes measured · 6 lanes · N ms` in main's log, none refused),
   no lane has samples in the renderer afterwards (`engine.getTrackBuffer(id) === null` for every stem,
   `lanesResident === false`), every lane still has peaks at one bucket per millisecond and a 96-bucket
   envelope, Play runs on the native graph and advances, the log stays free of dsp warnings, and the
   measured vocals agree with `computePeaks` over a decode fetched back through `ensureTrackBuffer`
   (≥97% of buckets within 0.05 — resampling ripple, the device's rate against the file's). Refuses to
   pass vacuously: no measure line, no run (native off, or no addon for this tree — build it first). It
   waits for the addon's warm-up line before clicking, as a singer's pause would, and prints the open's
   click → ready (0.56 s here for a 323 s six-lane song, against 2.7 s when the open decoded) and where
   the read's time went. Opens a library project read-only and puts its files back in a `finally`.
13c. `node tests/e2e/mac/count-in-e2e.cjs` — the only desktop driver that turns the COUNT-IN on, and the guard for the field reports ("count-in is broken", "the seek bar jumps to the song start when I hit pause fast", "playback could not start: native metronome playback requires a beat grid") that every driver above was blind to because none of them counts in. Sixteen legs on a library song with a beat grid: (1) scrub to E2E_MID before the first Play, press Play — a pre-roll must be seen, `engine.position` (what the bar, lyrics and pitch strip all draw) must HOLD at the landing through it (never dip below, never run ahead), the dots (`engine.countInStatus`, the transport's own value — they never showed under native before) must fill (see the dot rule below), and the song must come in at the landing with button, engine and core agreeing; (2) Pause INSIDE the count-in — the core must be paused at a negative frame (vacuity guard) and the bar must sit where it was, not at 0; (3) Play after that counts in AGAIN to the same landing; (4) Pause well into the song, Play counts in from THERE; (5) a CONTROL CHANGE inside the count-in — the click turned on while the core is still counting — must be a rebuild anchored at the landing (a pre-roll again, the bar held, the song at the chosen spot; the seam used to hand the old pre-roll clock to an unanchored plan and the song came in at the TOP), exactly three `preparing graph` lines for the Play, the touch and the touch-back; (6) the same touch while PAUSED inside the count-in — the bar must stay where it was (the rebuild used to carry the negative frame as its signed start and moved it to 0) and the Play after it must count in to the same spot, exactly four builds; (7) Play TWICE inside one restart — one build only, the three opinions agreeing whichever way the toggle landed (a second press used to stop the generation the first had just started and build another, so the count-in began twice); (8) count-in off, Play then Pause 200 ms later as a control — no pre-roll, bar within a poll of the press; (9) Space HAMMERED — bursts of real key events (six at 90 ms with the count-in off; three at 250 ms then five at 100 ms with it on) with the bar sampled at 30 ms, the only cadence that sees a one-poll dip: the core's audible projection is unavailable for a latency after every transport edge and its field defaults to 0, which the facade read as a position until 2026-09-15 ("still jumps if I press Space multiple times fast" — one poll at 0.00 on every playing→paused edge, count-in off or on); PASS requires no backward move of the bar over 0.3 s, nothing below the leg's floor, and the three opinions agreeing after each burst; (10) NO BEAT GRID with the metronome ON — `setBeats(null)` and `setMetronome({click:true})` must both be accepted, Play must start and count in gridless (three ticks an output second apart, the engine's grid checked null at the press so the leg cannot pass on a grid) with the bar held at the landing, `engine.playbackError` must stay null, and the click must come back the moment the grid does (cue events for the song's beats again). A click track does need a grid and all three bridges refuse one without, but the click is a saved setting of the SONG while the grid is a detection that can be absent, stale or still running, and the facade used to raise the mismatch as a product error — so that song could not be played at all, while Web Audio played it with its clicks silent. (11) a count-in that ends EXACTLY on a callback boundary — the driver learns the route's callback size from the core's `continuousFrame` steps (480 frames on WASAPI, 512 on the Mac; a route whose callbacks vary is SKIPPED out loud), aims a spot whose pre-roll is a multiple of it, and reads `desktopPlaybackStatus()` back-to-back from the page across the landing: PASS requires reads within a callback of the landing (vacuity guard) and none saying playing below it — the core used to publish playing at frame 0 for that one callback, which drew the bar at 0.00 one Space burst in five on the field laptop (every count-in there is aligned) and never on the Mac by luck; (12) the last click 20 and 35 ms before the landing — PASS requires all four dots (see the dot rule); (13) a PLAIN Pause while the song simply plays, count-in off — pressed from the page 40, 120 and 180 ms after a STEADY status poll lands (two polls at least 150 ms apart, which the facade reaches two seconds after the last command), with `engine.position` sampled on a MessageChannel loop, well under a millisecond apart, until the pause settles: PASS requires no backward step of the bar at all (0.5 ms of slack), the bar settling on the frame the core parked at, and core, button and engine all paused. The facade used to stop projecting the clock the moment the pause command returned, so for the read-back's round trip the bar drew the last poll unprojected — back by about the press's distance from that poll, up to 131 ms in 4 of 28 Pauses measured per frame on the field laptop, then a jump forward to where the core parked. The window is one IPC round trip (a few ms on the Mac), which is why the sampling is sub-millisecond: leg 9's 30 ms sampler and 0.3 s tolerance could not see it, and its presses sit inside the fast-poll burst after a Play anyway; (14) PLAY and a SEEK WHILE PLAYING, count-in off — three Plays pressed from the page after a settled pause, then a seek forward and one back while the song plays, then the same TRANSPOSED +2 (two Plays, a seek, and two laps of a 1.5 s A-B loop set around the playhead), each with `engine.position` sampled on the same MessageChannel loop (600 ms, 3.4 s for the loop): PASS requires no step back of more than half the route's presentation latency (2 ms at least) at any status whose projection has not matured — on the plain route by majority, at most one of its five edges over (one callback of quantization, up to ~10.7 ms, can land on any switch, and the Mac's plain latency is 11.25 ms), transposed on every edge — none in the projection of one status, the bar never below where the run began, the three opinions agreeing at the end, and — for the Plays, where the facade polls every 10 ms until the projection matures — the unmatured window actually observed (vacuity guard; a seek while playing is polled every 10 ms, but a plain seek's unmatured window is one 11 ms latency, barely more than that period, so a read may still step over it and the leg says so; a transposed one cannot miss 151 ms and is held to it); in the loop a step back of the whole span (± the limit) is the bar wrapping with the ear and at least one must be seen. After every edge the core publishes the ear only once its projection has matured, and the render head used to stand in, a whole latency AHEAD of the ear: every Play moved the bar before the music did and stepped it back by the latency when the projection took over (9.6-11.6 ms in 6 of 6 Plays on the Mac; 150-152 ms there transposed, where the time-pitch processor puts the latency at 151 ms; 150-250 ms on a Bluetooth route), and every loop lap wrapped a latency early and then stepped back again. The stand-in is the head less the latency now, floored where the run began. A step between two MATURED statuses is not judged: it is callback quantization of the between-poll projection, up to one callback either way (6-8 ms on the Mac's 512-frame route), and it is there on every status the song plays through; (15) a SEEK WHILE THE SONG SIMPLY PLAYS, count-in off — forward and back, each pressed from the page 40 and 120 ms after a STEADY status poll lands (two polls at least 150 ms apart), with `engine.position` sampled on the MessageChannel loop for 600 ms: PASS requires the core's receipt to arrive, the bar to leave the target no later than the route's latency plus 40 ms after it first shows it (the ear reaches the target a latency after the core takes the seek at its next callback), no single step forward of more than 25 ms (one callback of quantization and room besides), and the three opinions agreeing at the end. seek() read one status back, which lands before the callback takes the seek, and left the receipt to the poll already armed, a steady 200 ms one while a song simply plays: the bar held the target for 30-185 ms while the song played on from it and then jumped forward 50-170 ms (measured on the Mac). The poll looks every edge period after a seek now, until the receipt and the projection it re-anchored have both landed; (16) a SHORT A-B LOOP, lap after lap, count-in off — a 0.25 s loop set around the playhead, played for ten two-second windows at the 50 ms status cadence every wrap re-arms, with the click turned on and off before each (a seam, so the loop is also carried across ten structural changes while it plays), `engine.position` sampled on the MessageChannel loop: PASS requires no step FORWARD of more than half the loop anywhere, the bar inside the loop throughout, one wrap a lap (one more or fewer by a window's phase), no step back inside a lap of more than 25 ms, and the three opinions agreeing at the end of each window. The core publishes its status once a callback, so a status is up to a callback stale when it is read, and right after a wrap the head less the latency stands in for the ear: when the status before had already wrapped the bar with the ear, a staler stand-in fell a hair short of the loop's start and was folded into the lap the head had left — the loop's start, its tail, its start again, in 6 of ~190 wraps on the Mac. A fold never goes back past a lap the bar has shown now. It takes a read within a few milliseconds of the ear's wrap, so the ~80 laps are what give the leg its teeth: the control jumped 5 times in 85 wraps on the Mac. A red is conclusive; a green is strong evidence, not proof. THE DOT RULE: the dots must fill to total; one short is accepted only when the last dot was lit for less than trace's page recorder can see (`lastDotWindowMs` under 10 ms — the recorder records `engine.countInStatus` every 2 ms, about every 4 ms in practice). The last dot is lit from its click to the landing, a whole beat or a few milliseconds depending on where the singer paused. This rule used to forgive one short under 200 ms, reading a 3/4 there as a dot the sampling could not see; it was not lit at all — the dots read the render head unprojected, so a last click within one 50 ms status poll of the landing never lit (measured: 20 ms before the landing 3/4 in 2 of 2, 35 ms in 1 of 2, legs 4 and 6 red on the Mac whenever a Pause parked 19-39 ms past a beat). The dots project between polls now, so a 3/4 above the recorder's resolution is a product red, never the sampler's. Every count-in after the first is a restart (`restartWithCountIn`: stop, unload, prepare anchored at the paused spot, open, start), so PASS requires exactly two `preparing graph` lines for legs 3+4 — zero means a resume pretended to count in, more means a discarded build. Any dsp warn/error fails the run. Sets the metronome VOLUME to 0 as well as the master (the clicks bypass the master bus; main clamps the cue volume under SINGZ_MUTE now, this driver asks for 0 anyway). Opens a project from the singer's own library read-only and puts its files back in a `finally`. Refuses to pass vacuously: no native graph, no planned count-in events, no run.
13d. `node tests/e2e/mac/space-focus-e2e.cjs` — Space is play/pause whatever the mouse touched last. Every button on the song screen keeps focus after a click, and from 2026-08-28 to the fix every focused button owned Space, so Space after Mute pressed Mute again and the song never started (and with a fader focused Space did nothing at all). Every driver above that presses Space does it with nothing focused, which is how that shipped green. Three legs with REAL mouse clicks and REAL key events (a DOM `.click()` does not move focus the way a singer's click does, and focus is the whole question): (1) click a lane's Mute, Space twice — the song must start and stop, `aria-pressed` must stay as the click left it, and Mute must not still hold focus; (2) click a stem fader — ArrowRight must move the fader and NOT seek the song (a focused slider owns its arrows, which is the half of the 2026-08-28 rule worth keeping), then Space twice must play and pause without touching it; (3) click into the bpm field — Space must NOT start the song (a field being typed into owns every key). A click that leaves focus somewhere else exits 2 INCONCLUSIVE, never PASS. Against the unfixed code it FAILS six ways on the Mac. Puts the song's files back in a `finally`. On the field laptop use `E2E_PROJECTS_ROOT=<ps-lib> E2E_SONG="Player Session E2E"`; its clicks land late there (hidden-window stability waits), which costs time, not correctness. It picks that card by exact name now: on a Mac copy of that library the old substring pick opened "Player Session E2E second", reported PASS, and left that song's project.json rewritten.
13e. `node tests/e2e/mac/lyrics-cancel-e2e.cjs` — the singer starts "Check & align" over lyrics that are already on screen and changes their mind. PASS requires the panel to be EXACTLY what it was before the job: the same line texts (not merely as many — a panel that re-derived its words would restore a different 36 lines and pass a count check), the same `.src-badge` class and the same credit, reached without reopening the song. A cancellation was being applied as though it were a verdict on the lyrics, so the panel went to `idle`: 36 lines became 0 and stayed 0 until the song was reopened. Nothing on disk is wrong when this breaks — lyrics.json is never touched by a cancel — which is why no cache test could see it and why the state machine itself is pinned separately by `tests/unit/lyrics-state.test.ts` (11 cases; four mutations of the fix fail 4, 4, 2 and 2 of them). It also fails on any `warn`-level `align:` line in the log for the cancelled run: killing the aligner by signal used to log its non-zero exit and then its chunk's unplaced words as two warnings, so a run that stopped cleanly read as a broken one. That check only fires when the cancel reached the WORD ALIGNER, which lives past 60% of the job — the default leg stops the job wherever it has got to (a singer changing their mind, under a minute) and the run SAYS SO rather than letting the silence read as coverage: `align-warning check COVERS NOTHING this run`. `E2E_CANCEL_AT=align` waits for 60% first and makes it load-bearing; that costs the whole listen (~6 min cold on the field laptop, seconds when the listen cache hits), so run it when the aligner or the cancel path itself has changed. The scratch copy is a `scratchClone`, which keeps every time, for that reason — the listen cache is keyed on the vocals' size AND mtime, and a copy with fresh mtimes re-listens from cold every time, which pinned the cancel to the warm-up phase and made the check structurally unable to fire. Screenshots never gate the verdict (on a weak iGPU the emptied panel outran playwright's default and the red arrived as a TimeoutError with no verdict line). Needs the Qwen3-ASR speech model installed — without it main answers `needsModel` in milliseconds and the panel reaches the consent prompt before a Cancel button ever exists, so the driver exits 2 INCONCLUSIVE rather than passing vacuously (same for an align that answers before Cancel appears). Works on a scratch COPY opened through the hidden file input, so it has nothing of the singer's to put back.
13f. `node tests/e2e/mac/stems-after-end-e2e.cjs` — the stems come back after the song ran out. The field report (0.23.3, a 48 kHz WASAPI laptop) was "the metronome plays, but the stems don't": every lane is STREAMED, playing out of a window the core's feeder keeps ~2.7 s ahead and rendering silence for any frame it does not hold, and a lane the feeder had read to its END returned before the feeder looked at where playback wanted it next — so Play after the song ran out (count-in off: a seek of the SAME graph to the top and a resume) and a scrub back out of the last seconds were never chased, and every stem played silence while the metronome, which is no lane, clicked on. A RESAMPLED lane is the one that gets there (its decoder reaches the end of the file before the filter's flushed tail fills the ring), i.e. every 44.1 kHz stem on a 48 kHz output. A muted run cannot hear any of this — the transport, the button and the bar all move normally — so it reads each lane's `starvedBlocks` from the status (`streamed`/`starvedBlocks`, desktop-only lane keys) over 3 s of playing that starts a second after each jump, allowance 5 per lane. (1) Play the last 6 s out, the app parks at the end, Play again: the song restarts from the top on the SAME generation and its lanes are fed. (2) On a FRESH graph (a count-in Play builds one, so this leg cannot inherit leg 1's), play into the last ~2.4 s and seek back while playing. Each leg first proves the lanes were fed BEFORE its jump, so a red belongs to the jump. The whole run also fails on any dsp warn/error — main writes `lanes starving · generation N · …` once a streamed lane has starved without a break for 3 s. Mutation-checked on both platforms: with the early return put back, every lane starves every block in both legs — Mac (Mein Teil, 5 lanes 44.1k into 48k) 281-282 of ~282 per 3 s window; Windows field laptop (WASAPI, 480-frame callbacks, `Player Session E2E` 6 lanes 44.1k into 48k) 301 of ~300, twice — with a `lanes starving` line for each leg's generation; fixed, 0 on every lane on both, twice on the laptop. When you put a mutated source back for the fixed half of such a check, TOUCH it: a copy restored with its old timestamp is older than the control build's object file, the incremental build skips it, and the addon then carries the control code under the fixed tree's fingerprint (the fingerprint hashes sources, not the binary) — caught on the laptop. The run also builds one short-lived graph when it turns the count-in on while paused before leg 2; that is the ordinary metronome rebuild, replaced by the count-in Play. Refuses to pass vacuously: no native graph, an unstreamed lane, an addon without the counters (`starvedBlocks`, `stagedJumps`), or a jump that did not move every reachable lane's `stagedJumps` (the feeder answered it with a staged region — the core now stages every seek, so zero starved blocks is the expected reading and no longer proof by itself) is an error; a Play that built a fresh graph instead of resuming, or an output at the stems' own rate (nothing resampled), exits 2 INCONCLUSIVE — its first line prints the output rate and every lane's file rate. Count-in off and the metronome on (volume 0), as the report had it; pins the stream-lanes preference on for the run and puts it back. Puts the song's files back in a `finally`. On the field laptop use `E2E_PROJECTS_ROOT=<ps-lib> E2E_SONG="Player Session E2E"` (the legs want a song of at least 40 s). The feeder itself is pinned by case 3c of `tests/native/streaming_lane_feeder_tests.cpp`, red on the old code for the resampled lane.

13g. `node tests/e2e/mac/played-edge-e2e.cjs` — the lanes' brightness step must sit ON the playhead line while a song plays. Field report 2026-09-24: "stem lines shadow removal is following the crosshair with delay" — the played layer had been put on a 4 Hz clock (a re-clip damages its whole visible part, and per pixel that was most of the Windows field laptop's GPU), and in a zoomed view the step trailed the line by up to ~64 CSS px while every driver stayed green. Since @singz/ui 1.9.0 each lane has `.wave-edge` (the played layer again, shown from the stack's `--p` to its own `--p-edge`); the loop writes `--p-edge` every step and catches `--p` up only once the sliver is 64 device px wide and at most every 250 ms. On a scratch copy of a library song (default "Deutschland"; E2E_SONG / E2E_PROJECTS_ROOT), hidden window: (1) whole-song view, 6 s playing — every lane's `--p-edge` equals the line's `--p` on EVERY frame, the played clip is never ahead of the line, the sliver stays within max(64 px, 250 ms of travel), big re-clips at most one per 64 px the line travelled + 2 (the 4 Hz clock made ~24 in those 6 s); (2) Pause lands the played clip exactly on the line; (3) zoomed eight steps (~3% of the song on screen, ~175-215 px/s here), 9 s — long enough for the line to reach the view's right edge and the view to FOLLOW it — the same per-frame rules, at most 4 re-clips a second while the view holds (a view change remaps every percentage, those frames snap freely), and during the follow-pan the edge layers must be HIDDEN on every mid-pan frame and visible again once the view holds and a sliver opens (a showing edge is one more filtered layer redone on every redrawn frame: on the field laptop a follow-pan went ~30 -> ~80 ms a frame with them up; mutation-checked — with the hide disabled, 89 mid-pan frames showed them and the rule FAILed); (4) paused, capturePage at the machine's own dpr: eight consecutive line columns × two sliver starts, all snapped to whole WINDOW pixels the way the loop snaps them, must each render pixel-identical to the same line with no sliver (worst ≤ 2/255; the compositor rounds clip ends OUTWARD, so an end a float hair past its pixel boundary claims one more column — two layers meeting inside a pixel both paint it, a one-pixel bright seam, and the edge's own end paints one played column past the line — and a 4-decimal percentage lands either side depending on the column, so one line position is a coin flip), and the old lagging edge must differ (≥ 16/255) so the leg can see an edge at all; (5) the same pixels rendered all played and then all unplayed must differ by a real step — unplayed at most 0.75 of the played brightness (channel sums over the pixels the played render lights; 0.59 with styles.css's 65% shade on `.lane-wave .wave-base`, 0.84 with the kit's own step alone, which read as no shadow at all once the edge sat on the line: field report 2026-09-25, "stem shadows missing at all"; mutation-checked — without the host rule the leg FAILs at 0.84). Legs 1-4 mutation-checked: the build before the edge layer FAILs five of their rules (edge off the line on every frame, 24 big re-clips in 6 s, the seam at 67/255); the kit without its start nudge FAILs the seam leg at 34-36/255, without its END nudge at 11-65/255 on every column that rounds up (the first kit build shipped to the lanes that way; the mac lane caught it). On the Windows field laptop a hidden window paints about once a second, which starves legs 1-3: run it there with `E2E_VISIBLE=1` (shown without focus, maximized; it also asserts the page reports `visible`) plus the laptop's usual SINGZ_USERDATA_DIR / SINGZ_PACK_DIR and a lab COPY of a staged library as E2E_PROJECTS_ROOT. Verified there on the edge layer's final build (legs 1-4): every rule PASS, seam worst 2/255. Exit 2 when the song is missing.

13h. `node tests/e2e/mac/loop-ahead-e2e.cjs` — an A-B loop set AHEAD of the playhead while a song plays under native playback: the bar must wait for the song to reach A. Setting one drew the bar in the loop's TAIL at once (a playhead 0.75 s before A at 0.75 s before B, a loop 5 s ahead as though the song were already inside it), because the core folded every matured audible projection into the loop, the frames before A included (the core's own test is `aLoopArmedAheadOfTheEarIsNotHeardYet`), and no driver had set a loop anywhere but around the playhead. Three scenarios from a steady status at E2E_MID (default 60, "Mein Teil"), plain and again transposed +2 (151 ms of presentation latency on the Mac's built-in route against 11): a loop 0.75 s ahead (the bar may enter it at most 150 ms before the song does and must enter it within 500 ms after, and may never run more than 0.2 s ahead of the song in one step before B), a loop 5 s ahead (never inside it within 1.5 s), and a loop around the playhead as the control (it must wrap within 300 ms of the song reaching B, so a run whose loops never armed cannot pass the other two; nothing after that first wrap is judged, the wrap itself being count-in-e2e's to police). The loop is set with `engine.setRegion` from inside the page and the bar sampled on a MessageChannel loop, well under a millisecond apart; the jump rule is measured against the time between the two samples, so a renderer that stalls and catches up is not a jump. Vacuity guards: native owns the song, the core reports the loop armed at the frames asked for, and each loop-ahead scenario sees at least one MATURED status with the render head short of A, the state the old core folded. Every structural change but the arm itself is made PARKED: made while playing, a transpose is a seam, and a loop change issued behind a time-pitch seam still landing (~75 ms on the Mac) was refused outright with "Native rebuild has no trustworthy signed transport position" until the facade learned to wait for the landing — found while writing this driver, and not its to race either way. Before each arm it also waits until the bar moves with the song: after a seek while parked and a Play, the facade held the bar on the seek's target for 0.6-0.8 s and then stepped it forward (measured 2026-09-25: the rebuilt stream's start shared the seek's callback and the seek was never receipted, since fixed in the core), which an arm timed from the held bar would read as the song. Mutation-checked on the Mac against the unfixed core: both loop-ahead scenarios fail in both halves (the bar 1.5 s and 6.0 s ahead of the song in one step, inside the loop 49-319 ms after the arm) while both controls pass; fixed, every rule passes (entered the loop 745-750 ms after the arm against the song's 750, wrapped 1297-1307 ms against 1300). The same A/B on the Windows field laptop (WASAPI, 22 ms plain and 162 ms transposed, "Player Session E2E" from 40 s), alternated twice: the unfixed core failed both loop-ahead scenarios in both halves every time (1.5 s and 6.0 s jumps, inside the loop 84-357 ms after the arm) with both controls passing, and the fix passed every rule every time (entered at 743-752 ms, wrapped at 1294-1311 ms). A run takes ~45 s there. Fails on any dsp warn/error. It pins the song to its own speed and pitch with no selection after the open (the app restores a saved tempo, transpose and selection, and every rule reads a second of song as a second of wall time), and a window whose core does not report playback rate 1 fails. Opens the project in place and puts it back as found, bytes and times (project-hold.cjs). On the field laptop use `E2E_PROJECTS_ROOT=<a lab copy of ps-lib> E2E_SONG="Player Session E2E" E2E_MID=40` with the laptop's usual SINGZ_USERDATA_DIR / SINGZ_PACK_DIR.

14. `npm run capture:verify` — loads the worktree-local content-addressed addon inside real Electron, verifies its current source/manifest/raw SHA identities (plus canonical Mach-O identity on Mac), and checks its exports plus `inputDevices`/`captureState`/`captureStats` result shapes. An explicit package snapshot can be passed to the underlying driver with `--current-source`; only a signed packaged Mac artifact uses `--signed-packaged-mac`, where raw SHA may change but both strict codesign and the sealed signature-invariant canonical digest must pass. The signed-package E2E also changes a compiled byte and re-signs it; PASS requires rejection before require. Opens no audio device, so it is safe in automated runs; PR CI load-smokes arm64 Mac, x64 Mac and x64 Windows on matching CPUs, packages Windows, and transforms/re-signs a Mac package. Build the addon first (`npm run capture:addon`).
15. `node tests/e2e/capture-addon-hardware.cjs` — BY-HAND ONLY: opens the machine's real default microphone (needs TCC), streams live analysis windows and prints callback-to-JS latency percentiles. It captures the room, so it is never part of an automated pass — run it deliberately when verifying capture changes on real hardware, and say so in the report.
16. Read every screenshot the drivers report (Read tool) and confirm it shows what the text claims. A blank window is a failure.
17. Every driver launches with `SINGZ_E2E_HIDDEN: '1'` AND `SINGZ_NO_SYNC: '1'` in its env, and calls `quiet-launch.cjs` right after launch — the window must NEVER appear over the singer's work, and a driver's writes must never sync to the real Drive. The env is the real mechanism (main never shows the window and disables throttling so timers run full-rate hidden); the helper is only the fallback for builds predating the env, because its showInactive both races ready-to-show and, even winning, still raises a window over the work. On the sync side, the env var alone was NOT enough until main gated the dirty→scheduler wiring on it too: a save inside a driver marks the project dirty, and the scheduler would have pushed it four seconds later with the launch-sync gate green — code-certain, closed before it was ever observed, and verified by an align run that appended zero sync-log rows. A new driver copies a current driver's launch block, not an older one.
17b. A driver that opens a project IN PLACE from a library (the singer's, or a staged one) holds it first: `holdProjects([dirs], backups)` from `tests/e2e/mac/project-hold.cjs` BEFORE the app launches, and `putBack()` once the app has closed, failing the run on whatever could not be put back. It puts back bytes AND mtimes, to the nanosecond on macOS: project.json's `lyricsHash` and `stemHashes` record each file's mtimeMs, so a file put back with a fresh mtime makes the singer's signed-in desktop re-hash it at its next half-hourly sweep, rewrite project.json and upload it (a lyrics-edit run did exactly that on 2026-09-24). It moves a top-level file the run added into a folder under the temp dir, printing where, and names what it cannot put back (anything under stems/, a folder the run added). A run the watchdog or a signal ends is put back from the helper's exit hook. Folder times go back too, last: the project folder's, and the library root's when nothing else in it changed during the run. iCloud stamps both with a whole second 2-4 s after any change inside a project (the put-back's own writes included), so in a synced library the put-back waits for that stamp, puts the times back after it, and returns once nothing has moved for 6 s. Expect at least 6 s of teardown there, and `library folder times …` lines. A driver that edits a project ON PURPOSE (align-app, lyrics-edit) works on a `scratchClone` opened through the file input instead, because no put-back can recall what a mid-run sweep already uploaded. Every scratch copy of a library project is a `scratchClone`, never a plain `cpSync`: cpSync carries a link inside the project over as a link, and a write into the copy then lands in the library; scratchClone follows links, refuses a clone that still holds one, and keeps every time (an APFS clone on macOS). To verify a driver change, snapshot SHA-256 AND mtime of the touched projects' top-level files, and the mtimes of the library root and each project folder, before and after the run (and once more a minute later, past any late stamp): all equal is the bar, not "the bytes came back".
18. Flake note: the first wizard click can race the engine probe (driver retries internally); a selector timeout on `.lib-card` usually means a stale app instance survived — pkill and rerun.

## Platform: native-mac (GPUI native app, local Mac)

Lane for `experiments/gpui-player` (`$G` below). Every driver is a Python script under
`$G/tests/` that launches the native helper or app itself; none is run by `cargo test`.
`tests/shared/test_native_lane_deadlines.py` fails if a `test_native_*.py` driver is missing
from this list or has no deadline, so list a new driver here when you add it.

Build (the qualify profile is `release` with a different target dir; it is the build the
numbers are taken on). Serialize it: `node scripts/with-native-build-lock.mjs --owner <task> -- <cmd>`.

```sh
scripts/worktree-setup.sh --desktop-only          # once per fresh checkout
cargo build --locked --profile qualify --features ui-tests --manifest-path $G/Cargo.toml
# binaries: $G/target/qualify/singz-gpui-player (app), singz-gpui-audio, the analyzer
python3 $G/tests/<area>/test_native_<name>.py <args>     # one driver; the args are in the table
```

A "helper" driver takes the audio helper binary, an "app" driver the `ui-tests` app
binary; use a fresh `<out>` directory per run (run_windows_ui.ps1 refuses reuse; the Python
drivers read their config from it). All run muted (`SINGZ_MUTE=1`) and hidden unless the Window column says
otherwise; never unmute. Drivers needing real models, a real recording or the network take
`--source-project`, `--models`, `--pack` and similar and are skipped from a quick pass; the
rest need only the fixtures they stage themselves.

Needs a visible window or a 2x display (everything else is hidden and any display works):
- `lyrics/test_native_lyrics_scroll.py` and `desktop/test_native_locale_ui.py`: a Retina (2x) display; lyrics_scroll asserts `deviceScale == 2`.
- `tests/perf/frames_visible.py`: a VISIBLE, unoccluded, key window, Mac on mains power, Low Power Mode off. Unfit environments are rejected, not averaged.
- `desktop/test_native_updater.py`: on Windows only, a visible (still muted) window in the logged-in session.

Expected run time: no run has been timed for this list. The "Own ceiling" column is the
deadline the driver enforces (an upper bound, not a typical time); "unmeasured" means the
driver sets only per-step deadlines. The Q-10 full Mac run records measured times; replace
the ceilings with them then. `--timeout` defaults: drive_restore 240 s, empty_drive 240 s,
drive_retirement 300 s, lyrics_live 1200 s, lyrics_real 3900 s, Qwen drivers 900 s.

| Driver | Positional args | Options | Window | Own ceiling |
|---|---|---|---|---|
| `ui/test_native_accessibility.py` | <app> <out> | - | hidden | 180 s (native_ui_observer.run) |
| `ui/test_native_accessibility_routes.py` | <app> <out> | --deadline --step --report --enforce-floor --self-test | hidden | 600 s |
| `audio/test_native_alsa_recovery.py` | <helper> <out> | --output-uid | hidden | unmeasured |
| `analysis/test_native_analysis.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `analysis/test_native_analysis_lyrics_races.py` | <app> <out> | --case --tools | hidden | unmeasured |
| `audio/test_native_audio.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `ui/test_native_accessibility_windows.py` | <app> <out> | --step --deadline --self-test | hidden | 900 s |
| `audio/test_native_audio_provider_ui.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_audio_recovery.py` | <app> <out> | --publication-fault --live-publication-fault --playback-failure-panel | hidden | unmeasured |
| `ui/test_native_bar_edit_ui.py` | <app> <out> | --sample | hidden | unmeasured |
| `analysis/test_native_beat_detection.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_carry_line.py` | <helper> | --out | hidden | unmeasured |
| `audio/test_native_carry_line_ui.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_count_in.py` | <helper> <out> | - | hidden | unmeasured |
| `library/test_native_custom_tracks.py` | <helper> | --out | hidden | unmeasured |
| `library/test_native_custom_tracks_ui.py` | <app> <out> | - | hidden | unmeasured |
| `library/test_native_during_save.py` | <app> <out> | --case | hidden | unmeasured |
| `audio/test_native_default_route.py` | <helper> <out> | --check-real-guard | hidden | unmeasured |
| `desktop/test_native_desktop_lifecycle_ui.py` | <app> <out> | - | hidden | unmeasured |
| `desktop/test_native_diagnostics.py` | <app> <out> | - | hidden | unmeasured |
| `downloads/test_native_downloads.py` | <app> <out> --engine <test torrent helper> --site <test site helper> --fixture <gpui_torrent_fixture> --audio <native helper dir> | --timeout --audio-budget --negative-control | hidden, loopback only | 180 s per launch |
| `drive/test_native_drive_adoption_ui.py` | <app> <out> | - | hidden | unmeasured |
| `drive/test_native_drive_restore.py` | <app> <out> | --timeout | hidden | 240 s |
| `drive/test_native_drive_retirement.py` | <app> <out> | --timeout --width | hidden | 300 s |
| `drive/test_native_drive_ui.py` | <app> <out> | - | hidden | unmeasured |
| `drive/test_native_empty_drive.py` | <app> <out> | --timeout | hidden | 240 s |
| `library/test_native_empty_project.py` | <helper> | --out | hidden | unmeasured |
| `library/test_native_empty_project_ui.py` | <app> <out> | - | hidden | unmeasured |
| `analysis/test_native_engine_setup.py` | <app> <out> | - | hidden | unmeasured |
| `library/test_native_first_run_ui.py` | <app> <out> | --sample | hidden | unmeasured |
| `audio/test_native_graph.py` | <helper> <out> | - | hidden | unmeasured |
| `audio/test_native_graph_ui.py` | <app> <out> | --karaoke --navigation --region --output --catalog --timeline --lyrics-countdown --keyboard --footer-keyboard | hidden | unmeasured |
| `audio/test_native_helper_lifecycle.py` | <app> <out> | - | hidden | unmeasured |
| `ui/test_native_idle_redraw.py` | <app> <out> | --only-models | hidden | unmeasured |
| `recording/test_native_input.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `library/test_native_library_import.py` | <app> <out> | - | hidden | unmeasured |
| `desktop/test_native_locale_ui.py` | <app> <out> | --voice-takes-helper <helper> | hidden; 2x display for the full locale menu, fake host for the take fit leg | 110 s for the take fit leg |
| `library/test_native_long_library.py` | <app> <out> | --stages songs,cycles,library,exfat,smb --scratch --smb-root --minutes --burst-seconds --projects | hidden | 2400 s |
| `lyrics/test_native_lyric_pitch_paint.py` | <app> <out> | --negative-control | hidden | unmeasured |
| `lyrics/test_native_lyrics_align.py` | <app> <out> | - | hidden | unmeasured |
| `lyrics/test_native_lyrics_editor.py` | <app> <out> | - | hidden | unmeasured |
| `lyrics/test_native_lyrics_envelope.py` | <helper> <out> | - | hidden | unmeasured |
| `lyrics/test_native_lyrics_live.py` | <app> <out> | --source-project --prior-evidence --pack --timeout --pitch-label-review | hidden | 1200 s |
| `lyrics/test_native_lyrics_qwen_auto.py` | <app> <out> | --source-project --models --llama-server --crispasr --audio-helper --timeout | hidden | 900 s |
| `lyrics/test_native_lyrics_qwen_real.py` | <app> <out> | --source-project --models --llama-server --crispasr --audio-helper --timeout | hidden | 900 s |
| `lyrics/test_native_lyrics_real.py` | <app> <out> | --source-project --qwen-models --pack --resume --timeout | hidden | 3900 s |
| `lyrics/test_native_lyrics_scroll.py` | <app> <out> | --timeout | hidden; 2x display (asserts deviceScale == 2) | 180 s |
| `lyrics/test_native_lyrics_tap.py` | <app> <helper> <out> | | hidden, muted, fake host | 100 s |
| `lyrics/test_native_lyrics_sidebar.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_metronome.py` | <helper> <out> | --hardware | hidden | unmeasured |
| `audio/test_native_metronome_gain.py` | <helper> <out> | - | hidden | unmeasured |
| `audio/test_native_metronome_ui.py` | <app> <out> | - | hidden | unmeasured |
| `recording/test_native_microphone.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `analysis/test_native_models.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `audio/test_native_open_steps_ui.py` | <app> <out> | --sample | hidden | unmeasured |
| `audio/test_native_playback_graph.py` | <app> <out> | --timeout | hidden | 240 s |
| `audio/test_native_played_edge_ui.py` | <app> <out> | --sample | hidden | unmeasured |
| `library/test_native_project_crash.py` | <app> <out> | --repeat-crashes | hidden | 60 s from app launch, plus up to 5 s for cleanup |
| `audio/test_native_project_cue_failure.py` | <helper> <out> | - | none (fake host) | 120 s overall |
| `library/test_native_project_delete.py` | <app> <out> | - | hidden | unmeasured |
| `analysis/test_native_project_key_ui.py` | <app> <out> | --tools-dir | hidden | unmeasured |
| `audio/test_native_project_lifecycle.py` | <helper> <out> | --baseline required, --cue-only, --no-stream-lanes | none (fake host) | 10 s per reply or `ps` call, 750 ms for quit, 5 s for cleanup |
| `library/test_native_project_picker.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_project_soak.py` | <helper> <out> | both: --switches 200 (default streamed); --switches 200 --no-stream-lanes | hidden | unmeasured |
| `desktop/test_native_quick_start.py` | <app> <out> | - | hidden | unmeasured |
| `desktop/test_native_quick_start_drive.py` | <app> <out> | - | hidden | 180 s (native_ui_observer.run) |
| `recording/test_native_recording_publication_recovery.py` | <app> <out> | --helper-stage | hidden | unmeasured |
| `desktop/test_native_settings.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `desktop/test_native_settings_relaunch_ui.py` | <app> <out> | - | hidden | unmeasured |
| `ui/test_native_shell_parity.py` | <app> <out> | - | hidden | 45 s app wait, plus up to 5 s for cleanup |
| `downloads/test_native_site_helper.py` | --helper <test site helper> --release-helper <release site helper> | --case for one browser-check regression | hidden, loopback only | 23 s for a check that needs the user, 10 s for ordinary replies and helper exit |
| `downloads/test_native_site_spike.py` | <signed spike helper> | - | visible, requires keyboard focus, loopback only | 25 s per launch, 10 s per signature check |
| `library/test_native_source.py` | <app> <out> | --real --phase-parity --fresh-models | hidden | unmeasured |
| `ui/test_native_space_focus_ui.py` | <app> <out> | --sample | hidden | unmeasured |
| `library/test_native_stem_export.py` | <helper> | --out | hidden | unmeasured |
| `library/test_native_stem_export_ui.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_streaming_rss.py` | <app> <helper> <sample> <out> | --label --baseline | hidden | unmeasured |
| `desktop/test_native_title.py` | <app> <out> | - | hidden | unmeasured |
| `downloads/test_native_torrent_helper.py` | --helper <test torrent helper> --fixture <gpui_torrent_fixture> | --release-helper --scratch-dir --measure-copy --slow-copy | no window, loopback only | 10 s per normal reply, up to 120 s for measured copy replies and 300 s for copy start |
| `training/test_native_training.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_capture.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_feedback.py` | <app> <out> | --timeout | hidden | 300 s |
| `training/test_native_training_input_recovery.py` | <app> <out> | --completing | hidden | unmeasured |
| `training/test_native_training_keyboard.py` | <app> <out> | --timeout | hidden | 300 s |
| `training/test_native_training_melody.py` | <app> <out> | - | hidden | 90 s for practice and 45 s each for the blocked and restore launches |
| `training/test_native_training_only.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_preparation.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_progress.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_recording.py` | <app> <out> | - | hidden | unmeasured |
| `training/test_native_training_recording_input.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_recording_recovery.py` | <app> <out> | - | hidden | unmeasured |
| `training/test_native_training_recovery.py` | <app> <out> | --song-backed | hidden | unmeasured |
| `training/test_native_training_run.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `training/test_native_training_running_keyboard.py` | <app> <out> | --timeout | hidden | 300 s |
| `training/test_native_training_song_keyboard.py` | <app> <out> | --timeout | hidden | 300 s |
| `training/test_native_training_ui.py` | sys.argv, see the driver | - | hidden | unmeasured |
| `audio/test_native_transport_legs_ui.py` | <app> <out> | - | hidden | unmeasured |
| `audio/test_native_transport_timing_ui.py` | <app> <out> | - | hidden | unmeasured |
| `desktop/test_native_updater.py` | sys.argv, see the driver | --binary --audio-helper --runtime-dir --engines-dir --uikit-dir --keep --work-dir --only | visible muted window (desktop session) | unmeasured |
| `recording/test_native_voice_helper.py` | <helper> <out> | --baseline-helper, --master-only, --capture-contract-only, --file-contract-only | none (fake host) | 10 s per reply or file command, 750 ms for quit, 5 s per cleanup wait |
| `recording/test_native_voice_monitor_ui.py` | <app> <out> [run\|strip\|platform\|negative\|all] [legacy app] | - | hidden, muted, fake-host helper behind a logging proxy | 150 s per launch, 900 s overall |
| `recording/test_native_voice_takes_ui.py` | <app> <helper> <out> | --negative placement\|bypass, --locales-only | hidden, muted, fake host | 100 s per launch, 5 s to reap a timed-out launch |
| `audio/test_native_waveform_measure.py` | <helper> | - | no window, no audio device | 60 s per scan |
| `desktop/test_native_whats_new.py` | <app> <out> | - | hidden | unmeasured |

For ADR 0019 runtime wiring, also run the ignored Rust case
`integration::actor_tests::voice_actor_real_helper_runtime` with
`SINGZ_WP3_NATIVE_AUDIO` set to the absolute path of the built helper. The case
launches the fake host, uses an isolated profile, and has a 20-second deadline.

Performance and presentation drivers (`tests/perf/`, repo root):

| Driver | How to run | Window | Notes |
|---|---|---|---|
| `tests/perf/frames_visible.py` | `python3 tests/perf/frames_visible.py --binary $G/target/qualify/singz-gpui-player --scenario static\|stall\|idle\|notify100 --seconds 60 --out <file.json>` | visible, key, unoccluded | `--settle` 25 s + `--seconds`; `--wait-quiet`, `--attempts` for a busy Mac |
| `tests/perf/perf_harness.py` | `--app native --command <qualify ui-tests binary> --profile release+ui-tests --display hidden --machine <id> --commit <sha> --reference-json <staged.json> --control-dir <fresh> --package <installer> --out <dir>` | hidden | `--play 180 --burst 5 --pause 60 --cycles 20` by default (about 5 min); `--deadline` 120 s per action; `--run-kind smoke` for non-baseline |
| `tests/perf/stage_fixture.cjs` | `node tests/perf/stage_fixture.cjs <fresh-dir>` | none | Stages the isolated two-project library the harness reads |
| `tests/perf/make_reference.cjs` | `node tests/perf/make_reference.cjs <fresh-dir>` | none | Reference library, 300 s and 720 s songs; needs `ffprobe` |
| `tests/perf/stage_reference_copy.py` | `python3 tests/perf/stage_reference_copy.py <template-dir> <fresh-dir>` | none | Offline fixture copy, duration depends on library size and storage |
| `tests/perf/smoke_gate.py` | `python3 tests/perf/smoke_gate.py` (see `tests/perf/README.md`; CI job `gpui-perf-smoke` in `checks.yml`) | hidden, offscreen | Thresholds in `tests/perf/smoke_thresholds.json`; `SINGZ_PERF_INJECT_FRAME_SLEEP_MS` is the negative control |
| `tests/perf/baseline_aggregate.py` | `python3 tests/perf/baseline_aggregate.py` over three `--run-kind baseline` reports per app (see `tests/perf/README.md`) | none | Offline; writes the Q-01/Q-02 baseline JSON and summary |
| `tests/perf/electron_driver.cjs` | `--command 'node tests/perf/electron_driver.cjs'` with `--app electron` | hidden | Control run beside the native one; `SINGZ_USERDATA_DIR`, `SINGZ_PERF_SONGS` |

Unit checks for the harness (no app needed, seconds): `python3.13 -m unittest discover -s tests/perf -p 'test_*.py'`
(`test_frames_visible.py`, `test_perf_harness.py`, `test_reference_fixture.py`).

## Platform: native-windows-field (GPUI native app, Windows field laptop)

Run together with native-mac and the windows-field Electron lane. Host access, the logged-in
session recipe and the scheduling of the laptop live in the private `singz-dev` handbook;
read it first and coordinate the device window. Windows paints no frame for a hidden window,
so this lane needs the logged-in desktop session (never session zero).

Build on the laptop: `cargo build --locked --profile qualify --features ui-tests --manifest-path experiments/gpui-player/Cargo.toml`,
under the native build lock. Run each case with
`tests/run_windows_ui.ps1 -Python <python.exe> -App <ui-tests singz-gpui-player.exe> -Out <new dir> -Case <case>`
(a new `-Out` every time). Cases: `key graph drive drive-retirement drive-empty adoption
provider title import delete recording recording-publication recording-publication-helper
recording-recovery training-input-cue training-input-completing training-output
training-output-standalone training-output-song training-run voice-monitor`; the script maps each to a
driver below and passes the extra flag (`--helper-stage`, `--completing`, `--song-backed`).
Per-case workflow deadline in the script: 300 s, `drive-retirement` 660 s, `drive-empty` 1500 s.
Also run `support/windows_gpu_sampler.ps1` output into `perf_harness.py --frames-json` for the
presented-frame, GPU and DWM slots (needs a real Windows run; unit-covered only so far).

Needs a visible window or 2x display: the session must be the interactive desktop; none of
these drivers asserts a 2x scale. Expected run time: not measured on this laptop; the Own
ceiling column is the driver's own deadline and the script deadline above bounds each case.

| Driver | Positional args | Options | Window | Own ceiling |
|---|---|---|---|---|
| `audio/test_native_audio_provider_ui.py` | <app> <out> | - | hidden | unmeasured |
| `drive/test_native_drive_adoption_ui.py` | <app> <out> | - | hidden | unmeasured |
| `drive/test_native_drive_retirement.py` | <app> <out> | --timeout --width | hidden | 300 s |
| `drive/test_native_drive_ui.py` | <app> <out> | - | hidden | unmeasured |
| `drive/test_native_empty_drive.py` | <app> <out> | --timeout | hidden | 240 s |
| `audio/test_native_graph_ui.py` | <app> <out> | --karaoke --navigation --region --output --catalog --timeline --lyrics-countdown --keyboard --footer-keyboard | hidden | unmeasured |
| `library/test_native_library_import.py` | <app> <out> | - | hidden | unmeasured |
| `library/test_native_project_crash.py` | <app> <out> | --repeat-crashes | hidden | Not runnable on Windows yet: the driver writes a POSIX launch wrapper and names the helper without `.exe`. See the note below. |
| `library/test_native_project_delete.py` | <app> <out> | - | hidden | unmeasured |
| `analysis/test_native_project_key_ui.py` | <app> <out> | --tools-dir | hidden | unmeasured |
| `recording/test_native_recording_publication_recovery.py` | <app> <out> | --helper-stage | hidden | unmeasured |
| `desktop/test_native_title.py` | <app> <out> | - | hidden | unmeasured |
| `training/test_native_training_input_recovery.py` | <app> <out> | --completing | hidden | unmeasured |
| `training/test_native_training_recording.py` | <app> <out> | - | hidden | unmeasured |
| `training/test_native_training_recording_recovery.py` | <app> <out> | - | hidden | unmeasured |
| `training/test_native_training_recovery.py` | <app> <out> | --song-backed | hidden | unmeasured |
| `training/test_native_training_run.py` | sys.argv, see the driver | - | hidden | unmeasured |

`ui/test_native_accessibility_windows.py` (C-61) is not a `run_windows_ui.ps1` case: run it by hand in the
interactive session (a one-off `schtasks /it` task) with a **debug** `ui-tests` build and a venv that has
`comtypes` (no admin). It is the out-of-process UIA client and judge for the whole app, 28 states at both sizes.

`library/test_native_project_crash.py` uses a POSIX helper wrapper. A Windows field run needs a
Windows launch adapter that does not exist in the repo yet, and would run outside `run_windows_ui.ps1`.
Other drivers not listed in this lane are macOS-only or helper-level and are listed under native-mac only.
`desktop/test_native_updater.py` also has a Windows leg (visible muted window; flags `--binary
--audio-helper --runtime-dir --engines-dir --uikit-dir`) that `run_windows_ui.ps1` does not
drive: run it by hand on the laptop when the updater changes.

Performance and presentation drivers under `tests/perf/`.

| Driver | How to run | Window | Notes |
|---|---|---|---|
| `tests/perf/frames_visible_windows.py` | `python3 tests/perf/frames_visible_windows.py --binary <app.exe> --scenario static\|idle --seconds 60 --out <file.json>` | visible, foreground, unoccluded | Native settle defaults to 25 s (120 s settle deadline). PresentMon sampler timeout is `--seconds` + 120 s. |
| `tests/perf/stage_reference_copy.py` | `python3 tests/perf/stage_reference_copy.py <template-dir> <fresh-dir>` | none | Offline fixture copy, duration depends on library size and storage |
| `tests/perf/windows_baseline_run.py` | `python3 tests/perf/windows_baseline_run.py --app native --run <n> --work <scratch> --template <reference> --runtime-dir <built-runtime> --package <installer> --package-profile <profile> --profile release+ui-tests --commit <sha> --machine <id> --out <file.json>` | hidden, logged-in desktop session | `perf_harness.py` allows 120 s plus configured duration per phase. The burst defaults to 60 s. |

## Platform: native-linux (GPUI native app)

Run these by hand on the Linux VM, following the private `singz-dev` Linux runbook; `run_linux_ui.py`
does not include them. Evidence so far (WP1 field run, 2026-12-17): the crash driver passed both modes
with an explicit loopback output route (the default route failed before ready), and `cue_failure` and
`lifecycle --cue-only` passed. `recording/test_native_voice_helper.py` has not run on Linux yet.

| Driver | Positional args | Options | Window | Own ceiling |
|---|---|---|---|---|
| `library/test_native_project_crash.py` | <app> <out> | --repeat-crashes | hidden, working native audio route | 60 s from app launch, plus up to 5 s for cleanup |
| `audio/test_native_project_cue_failure.py` | <helper> <out> | - | none (fake host) | 120 s overall |
| `audio/test_native_project_lifecycle.py` | <helper> <out> | --cue-only --baseline <json> | none (fake host) | 10 s per reply, 750 ms for quit, 5 s for cleanup. Full lifecycle uses the macOS heap probe. |
| `recording/test_native_voice_helper.py` | <helper> <out> | --master-only | none (fake host) | 10 s per reply, 750 ms for quit, 5 s per cleanup wait. The optional RSS baseline uses macOS `ps` output. |

`recording/test_native_voice_monitor_ui.py` (WP5) is the exception: it is a `run_linux_ui.py` and `run_windows_ui.ps1` case.
On the Linux VM run `python3 tests/run_linux_ui.py <ui-tests app> <new out> --case voice-monitor` and on the Windows VM
`tests/run_windows_ui.ps1 -Python <python.exe> -App <app.exe> -Out <new dir> -Case voice-monitor`. Off macOS the driver
runs only its `platform` stage: the Speaker, its level and the buffer select are disabled, the typed text is drawn
(`player.voice.monReasonPlatform`, `settings.buffer.unsupported`) and the app sends the audio helper no `monitor-*`
or `buffers*` command. On the Mac run it directly (`all` runs `run`, `platform` with a test-only override, and `negative`).

| Driver | How to run | Window | Notes |
|---|---|---|---|
| `tests/perf/stage_reference_copy.py` | `python3 tests/perf/stage_reference_copy.py <template-dir> <fresh-dir>` | none | Offline fixture copy, duration depends on library size and storage |

## Platform: simulators (ios + android)

Android release layout: `ANDROID_SERIAL=emulator-5582 node mobile/tests/edge-to-edge-android.cjs`
checks an installed English release APK without Metro. Use an isolated API 34+
emulator: it temporarily switches gesture/three-button navigation and portrait/landscape,
restoring navigation and rotation afterwards. Native `dumpsys activity top` content
bounds must fill the display; Library, Settings, Log and Training controls must stay
inside the system-bar/cutout safe bounds reported by `dumpsys window displays`.
An API 34 build with `edgeToEdgeEnabled=false` must fail the native content-bounds
check, proving that the driver detects the regression. UI XML, native dumps and
screenshots are saved under `E2E_ARTIFACTS` (a temporary directory by default).
The driver requires an explicit emulator serial, mutes it and never plays audio.

Do iOS first, then Android. All mobile commands run from `mobile/` in this checkout.

Environment traps (do not re-learn):
- `pod install` needs `LANG=en_US.UTF-8`; move ios/build-device aside if pod chokes scanning it.
- NEVER pipe long-running commands through `head` (SIGPIPE kills Metro/emulator); never pipe xcodebuild through `tail` — redirect to a log file, check `$?`.
- Metro runs from mobile/ on 8081 (`packager-status:running` at /status); keep an existing one.
- Metro /json mixes ALL clients and keeps stale targets: filter deviceName (gphone=emulator, iPhone=sim) AND probe candidates with a 1+1 eval.
- Hermes CDP can segfault the app under eval churn — a "fresh app state" failure may be this; relaunch + rerun once.
- iOS sim UDID C624B667-6F58-4F85-B64F-63B75545DDE2, bundle io.s-dev.singz.
- Android: JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home (NOT the
  Android Studio JBR, which is JDK 25 now: AGP treats the restricted-native-access warning from
  its `prefab` subprocess as a build error, and this app has prefab consumers — reanimated,
  worklets, and Oboe. Never derive it from `java_home -v 21`, which exits 0 handing back a JDK 8
  on this Mac), SDK ~/Library/Android/sdk, AVD "SingZ_API36", always `adb -s <serial>`; debug builds load JS from Metro at 10.0.2.2:8081.

iOS:
1. `node scripts/patch-audio-api.js` (idempotent — all patches must report applied/present).
2. `cd ios && LANG=en_US.UTF-8 pod install > /tmp/pod.log 2>&1; echo EXIT=$?`
3. Boot sim, then `xcodebuild -workspace ios/SingZPlayer.xcworkspace -scheme SingZPlayer -configuration Debug -destination "id=<UDID>" -derivedDataPath ios/build-sim build > /tmp/ios.log 2>&1; echo EXIT=$?`
4. `xcrun simctl install <UDID> ios/build-sim/Build/Products/Debug-iphonesimulator/SingZPlayer.app`
5. From the repo root, run the permanent tests sequentially: `node mobile/tests/loop-region.cjs`, `node mobile/tests/ab-repeat.cjs`, `node mobile/tests/seek-memory.cjs`, `node mobile/tests/open-close-memory.cjs`, `node mobile/tests/song-sheet-beat.cjs`, `PLATFORM=ios node mobile/tests/move-to-drive.cjs` — each prints PASS. `ab-repeat` is loop-region's other half: loop-region drives `engine.setRegion` (the mechanism, never in doubt), `ab-repeat` drives `cycleLoop`, the callback the A–B control's `onPress` is wired to (RN has no DOM, so no CDP driver reaches an actual tap) — the three-state cycle and the marks the scrub rail's band is drawn from, both of which shipped in v0.18.0 with `TEST.cycleLoop`/`TEST.loopMarks` exported and nothing referencing either. It also proves the loop goes round, asserting the position lands near A rather than merely "inside the region", which everything including the start point satisfies. Unlike its siblings it resolves the device NAME from `SIM_UDID` and matches Metro targets on that, so it still picks the right device with two simulators up (or a real phone on the same Metro, which is how the gap was found). `song-sheet-beat` seeds its own two projects in Documents and takes ~90 s; it is the only one that reads a SCREEN rather than the engine (the Song sheet's Beat row, watched through an analysis). `move-to-drive` (Phase 6) serves a fake Drive over HTTP on DRIVE_PORT (8799), rewrites the generated `mobile/src/gdrive-config.ts` to aim the app at it and restores it on exit — run it with nothing else on that Metro — seeds two songs, moves them through the library's own "Add all local songs to Google Drive" path and the app's natives, then runs the REAL desktop sync against the same store; it needs `SIM_UDID` (or `PLATFORM=android ANDROID_SERIAL=<emulator>`, which needs `adb root`). Run it three times, once per variant: default, `STAY_ON_PHONE=1`, and `CUT_MID_BATCH=1` (the fake Drive drops every request from the second song's first write — the song that went up must be listed and open with no signal, across a cold restart — then comes back for the next "Add all"). Each also seeds a phone copy of the desktop's song (never offered, marked "Also in Google Drive") and removes it on the way out.
6. `node mobile/tests/player-session.cjs --platform ios` — the backend comparison, and the slowest thing here (~15 min: it runs the whole session TWICE, once on legacy and once on the native graph, and prints them side by side). Run it after any playback change, and before a release that ships the experimental toggle. Preconditions it will refuse to start without: the Mac's default output at 48 kHz (below that the simulator's RemoteIO refuses the native handoff and the "native" pass measures legacy while claiming otherwise). One rule while it runs: **edit nothing under `mobile/`** — Metro reloads the app's JS on any change there and unmounts the player mid-session; the suite catches that with a run id and stops, but the pass is lost. Metrics, the pass rule and the two metrics deliberately NOT compared (the transpose, a full graph rebuild under native, held to an absolute ceiling; and first-audible, which the two backends measure from different events) are in `mobile/tests/player-session/README.md`. It is listed under iOS only because that is where it is usually started; **the same numbered step belongs to the Android leg too** — the command with `--platform android` drives an emulator, with the stale-APK and never-speak-during-a-decode rules enforced in the driver rather than remembered. `--platform ios-device` drives a REAL iPhone and is deliberately never part of a bare run: it is somebody's own handset and the run writes into its library, so it must be asked for by name (`IOS_DEVICE=<name|udid|identifier>`) and refuses outright when two devices are attached. It needs a development- or ad-hoc-signed Debug build and a phone that can reach this Mac on the Metro port — there is no `adb reverse` for iOS. Its CPU and memory columns come back BLANK: there is no `top` for a process on a phone, and a host-side number would describe the Mac. Two more things about it since the native clock and the background hold landed: it refuses to start on a busy Mac when a simulator or emulator is in the run (`--wait-quiet` blocks until three quiet load samples; `ALLOW_BUSY_HOST=1` runs anyway and fails the host-quiet rule, so the CPU columns never pass by accident), and on the Android leg its background step no longer holds the stream: since Now Playing (0.22.0) a song left PLAYING is kept playing under the media session (NowPlayingService), and since the sample-background fix a song left playing keeps playing on EITHER backend there, so the `backgrounded` CPU phase is COMPARED now rather than carved out — it was legacy's suspended context that made it UNCOMPARED; `graph released=0 preparing graph=0` across the window still holds. The stream HOLD itself is exercised by `now-playing.cjs` (a pause from the media controls behind Home, and a song that runs out there) and by `focus-loss-android.cjs` window 3. What no driver covers yet, and a phone check should: a foreground flip that lands mid-park, a metronome preview click straight after coming back (a held stream would swallow it), and audio-focus loss while parked.

Android:
1. Boot the AVD if `adb devices` is empty (nohup the emulator binary; wait for sys.boot_completed).
   Then silence it: `adb -s <serial> shell cmd media_session volume --stream 3 --set 0`
   (verified on API 36; the old `media volume` command no longer exists).
2. `cd mobile/android && ./gradlew installDebug > /tmp/droid.log 2>&1; echo EXIT=$?` — in a fresh
   worktree there is no gitignored `local.properties`; pass `ANDROID_HOME=~/Library/Android/sdk`
   in the environment instead of writing one.
3. `adb -s <serial> shell am start -n com.lexasoft.singz/com.singzplayer.MainActivity` (the code
   package differs from the applicationId — `/.MainActivity` does not resolve), wait ~10s.
4. Drive over CDP (pattern: read mobile/tests/loop-region.cjs for the ws/eval plumbing, but launch via adb, filter gphone): `__test.openSample()` → poll player+duration → `play()` → 3s → `position > 2` → `pause()` → `__test.back()` → poll catalog → `openSample()` again and confirm it loads (release-on-close path).
   Then `PLATFORM=android ANDROID_SERIAL=<serial> METRO_PORT=<port> node mobile/tests/move-to-drive.cjs` — owed on Android specifically: it is the one platform whose `moveProjectToCache` COPIES between storage areas (external files → filesDir are separate mounts) where iOS only renames, and whose upload runs under the stall watchdog.
5. Capture needs the SIDE-BY-SIDE debug app, which steps 2-4 do not install: build and install
   it first — `cd mobile/android && ./gradlew assembleDebug -PdebugAppIdSuffix=.debug > /tmp/mic.log 2>&1; echo EXIT=$?`
   (redirect, never pipe: a piped gradle reports TAIL's status and a build that died reads as
   exit 0, after which step 2's unsuffixed APK is what gets installed and the driver blames a
   missing package), then
   `adb -s <serial> install -r app/build/outputs/apk/debug/app-debug.apk`, launch
   `com.lexasoft.singz.debug/com.singzplayer.MainActivity`, and `adb reverse tcp:<METRO_PORT>
   tcp:<METRO_PORT>`. Then `ANDROID_PKG=com.lexasoft.singz.debug node mobile/tests/mic-android.cjs` — vocal-training
   CAPTURE, which nothing else here covers. It asserts the transport contract, not pitch: the
   input inventory and that Bluetooth never outranks the built-in microphone, the negotiated
   device/lane/format/rate, that the preset was READ BACK rather than merely requested, that
   audio actually arrives and the hardware callback fired with no overruns, and that the lease
   releases cleanly enough for a second capture to succeed. Level and pitch thresholds are
   deliberately NOT asserted — that needs a controlled acoustic environment and is pinned
   instead by the host suite's mutation-checked fixtures (tests/native/core_host_tests.cpp).
   It drives `__test.audioInput` directly, never the training screen, because tapping fixed
   coordinates tests a layout and every fault this covers was in the transport.
   Then, on the same build and package, run `focus-loss-android.cjs` (below) — the two share
   a build, and the focus one is worthless against a package the driver cannot reach.
- `node mobile/tests/play-from-anywhere.cjs --platform ios` (and `--platform android` on an
   emulator) — the native backend's Plays that are not "Play from the top of a fresh song",
   which the player-session harness never drives because it seeks, loops and pauses only
   AFTER Play, and which reached a phone in build 49 with nothing covering them: a scrub
   before Play (count-in off → flat start at the target; on → a pre-roll of negative frames
   with the bar sweeping the beats before the target, the dots lit on the clock, a landing on
   the target), an A-B armed before Play (loops inside [A,B)), Play after a pause with the
   count-in on (the graph stops and an anchored prepare counts in again with NOTHING
   DECODED — decoded lanes are parked and adopted, streamed lanes, the default since
   bdaf4e8c, are released and streamed again, and the leg asks the restarted generation's
   `laneDecodeFallback`; the landing is the paused spot) and off (a plain resume, no
   prepare), and the seek bar's level envelope
   compared across BOTH backends on one song (the colour agrees per sliver, the levels agree
   where there is signal). Silent throughout; ~2 min; prints PASS.
- `node mobile/tests/now-playing.cjs --platform ios` (and `--platform android` on an emulator,
   after ANY change to NowPlaying.m / NowPlayingModule.kt / NowPlayingService.kt /
   src/playback/now-playing.ts, or to how the app backgrounds) — the song on the Lock Screen,
   in Control Center and in Android's media session and notification, read back from the OS
   itself (iOS `NowPlaying.debugState()` reads MPNowPlayingInfoCenter/MPRemoteCommandCenter;
   Android adds `dumpsys media_session` and `dumpsys activity services`), never from what the
   app meant to send. Legs: shown on open (paused, title, no next/previous track), Play
   (playing at the tempo; Android's mediaPlayback foreground service up), pause / scrub /
   skip / play from OUTSIDE the app (Android play and pause are REAL media keys via
   `cmd media_session dispatch`; iOS goes through the DEBUG `debugCommand`, which enters the
   same handler the Lock Screen's targets call — the Simulator cannot press one), HOME while
   playing (the song must keep advancing; on Android the background park must NOT happen and
   the log must say the media session holds it), pause and play from outside while
   backgrounded (Android parks and HOLDS the stream on that pause), then leaving the song
   clears the card (Android: session inactive, service gone). This is the guard for App
   Review's 2.5.4 rejection of 0.19.0 — `audio` background mode with nothing visible using
   it. Needs the DEBUG build of THIS tree. Silent throughout; ~2 min; prints PASS.
- `node mobile/tests/sample-background.cjs` (and `--platform android`) — the bundled
  sample behind the Home Screen, on whatever backend a FRESH INSTALL uses (legacy: the
  sample decodes bundled assets). `now-playing.cjs` forces the native backend and so
  cannot see this path; App Review rejected 0.22.0 and 0.19.0 under 2.5.4 because of it.
  Run it after anything that touches backgrounding, the engines, or the sample.
- `node mobile/tests/waveform-streamed.cjs` (and `--platform android` with
   `ANDROID_PKG=com.lexasoft.singz.debug` on a device or emulator) — the seek bar's waveform
   on a STREAMED song, and the only driver whose song is deliberately LONG. The envelope is
   measured by a background pass that fills the lanes in one at a time, and `lanePeaks()`
   used to cache whichever answer it got first: the screen's first ask lands 400 ms after it
   mounts, with nothing measured, so the bar polled a frozen "0 of 6" for seventy-two seconds
   on a song whose pass had finished in four. Every suite stayed green through four broken
   builds because the bundled sample is 40.8 s — six lanes of it measure in ~0.25 s, so the
   race was always already won. This one loops the sample (LOOPS=16, ~11 min) so the pass is
   still working when the screen mounts, samples the SAME object the seek bar asks while the
   open is still running, and asserts the answer IMPROVED rather than merely arrived. A run
   where the pass beat the first ask exits 2 as INCONCLUSIVE rather than passing — lower
   LOOPS and it stops being able to fail, which is the whole failure mode it exists for.
   Verified to fail against the old code on a POCO X6 Pro (frozen at 3 of 6 for 117 s).
   ~2 min per platform; prints PASS.
- `ANDROID_PKG=com.lexasoft.singz.debug node
   mobile/tests/focus-loss-android.cjs` — audio focus loss under NATIVE playback, the one
   thing the player-session comparison cannot take away from the app: a plain playing
   song, an ARMED SWAP (a metronome change has claimed a candidate generation and the seam
   has not landed — the core keeps the song playing when only the candidate is cancelled,
   so the bridge must retire both), a HELD stream (paused, then backgrounded, the graph parked —
   paused first because a song left playing is kept playing under the media session since
   0.22.0), and a song PLAYING under that media session behind Home (window 4: the loss must
   stop it, the log must say so, and Play afterwards must work). It
   asserts that the song stops and stays stopped, that the log says why, and that Play
   afterwards starts fresh — window 3 is where the facade used to answer "Android audio
   focus is not owned" until the held-rate poll read the core. The loss is delivered by
   `NativeAudioRuntime.debugAudioFocusChange`, which exists only in DEBUG builds and hands
   AUDIOFOCUS_LOSS to the same listener on the same handler AudioManager uses; Android
   delivering the callback is Android's contract, everything from the listener down is
   ours. A release build has no such method and the driver says so. Fifteen rules; a full pass
   is 15/15.
   NEEDS REAL AUDIO INPUT: an emulator booted `-no-audio` has none and the driver will
   correctly, uselessly, report a capture that delivers nothing — prefer an attached phone, and
   note this is the one step here that cannot run on a silent AVD.
