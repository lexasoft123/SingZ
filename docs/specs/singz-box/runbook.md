# SingZ Box runbook

## Launch

Run commands from the repository root after the normal
[development setup](../../DEVELOPMENT.md). Desktop remains the default;
Box development uses an explicit selector:

```bash
npm run dev                 # Desktop development
npm run dev:box             # Box development, windowed
npm run build               # main/preload + isolated Desktop and Box renderers
npm run start:box           # production Box, fullscreen/kiosk
```

For a windowed production run, set `SINGZ_BOX_WINDOWED=1`. `SINGZ_SURFACE=box`
is an alternative development selector. Hidden E2E runs never enter kiosk mode.
The dedicated [Box package](packaging.md) starts Box without a selector.

Production outputs are `out/renderer/index.html` for Desktop and
`out/renderer/box/box.html` for Box. Box assets stay under
`out/renderer/box/assets/`; they are not merged into Desktop's asset graph.

## Included behavior

- Prepared local projects and a shared Drive collection, with verified
  stems/lyrics download, retry, cancellation and retained offline cache.
- Readiness requires nonempty prepared stems and strict cached synchronized
  lyrics. Partial, damaged, unsupported, empty-stem and malformed projects do
  not enable Sing. Original audio is optional when those checks pass.
- Cached lyric validation preserves real timing, accepts 50 ms rounding
  tolerance and legacy zero spans, and rejects out-of-line, backward,
  non-finite, empty and untimed data. Opening a song never invokes lyric
  search, transcription or alignment.
- One app-lifetime `MultitrackEngine`: generic paused open plus explicit preview Sing/Play start, native transport clock,
  play/pause/seek, end handling, per-word highlighting and explicit cleanup.
- Audio Settings with native device inventory, remote navigation and draft
  Apply/Cancel. Linux/ALSA output selection is session-only. Browsing preserves
  playback; Apply pauses and never resumes automatically. Mac/Windows preview
  device lists are read-only. Failed rollback blocks Play and seeking; retained
  native quarantine requires an app restart.
- On-demand mixer, persistent queue and accepted per-project mix snapshots.
  Reorder/remove never changes the active song. Switching asks for confirmation
  and opens paused without consuming; only the explicit player Next action starts the next song and removes the one that played; nothing advances automatically.
- Remote spatial navigation, amber focus, five-second singing chrome timeout,
  and complete wake-chord consumption, including repeats and releases.
- Setup, account, approved/revocable phone controls, storage, diagnostics,
  capability-gated network/system pages and privacy controls.
- English, Russian and Simplified Chinese dictionaries. Other locales use
  English in memory without changing Desktop's saved language preference.
- Chrome-free production fullscreen/kiosk. Desktop keeps its normal window,
  updater, preferences and launch behavior.

Unknown artist and unavailable analysis display `—`; neither artist nor
microphone activity is inferred. Local splitting, lyric authoring and editing
remain in Desktop SingZ. Microphone monitoring uses the external mixer. Real
Wi-Fi provisioning and signed automatic system updates/rollback require an
appliance OS service; those actions are disabled when it is unavailable.

## Version updates and Box environment

The app talks to the host updater over a Unix socket and speaks contract level 2
(`resources/linux/box-levels.json` sets the range; level 1 answers are still
accepted and are read-only). The host owns staging, the install, the trial and
rollback. The app shows the version and progress screens (S23-S25), reports
`ready`, `alive`, `busy` and `idle`, and in policy `auto` asks for the install
with a 60 s notice when the Box is idle. `reboot` and `reset` stay unavailable.

The decision to install is made in one place, in the main process: the platform
service reads the host snapshot, and the install gate judges that very reply (and judges
again in the step that writes the request, with no await in between). Any doubt counts as
busy. The parts of that decision follow.

How the pieces fit, as the code does it today.

- **Health.** `ready` is sent once per app start and retried until the updater accepts a
  reply that itself speaks level 2; it is never restated, and the loop pauses while the
  host answers only at level 1 and resumes on an upgrade. From the moment it is accepted
  the renderer sends `alive` about every 9 s in every phase (the updater counts a beat
  only inside a trial and ignores it otherwise), so the app never has to discover that a
  trial began. A refused or lost beat is retried within the same interval. While the host
  says installing the app polls every second. The app that is itself the version being
  installed is not locked by the host's `installing` answer.
- **Point of no return.** An automatic install opens the socket first. When every other
  step is done the screen is asked whether anything touched it (the updater gives the
  client 300 ms from accept; the bound is 150 ms). On a quiet answer the newest snapshot
  (a refusal can carry one too), the newest policy, the input counters and every live veto are
  read, gated and written with no await in between. Input after the answer is late by
  design. Before an install request, automatic or manual, the audio host's playback is
  read again, and a read still outstanding, failed or newer than the answer in hand
  counts as busy at the write.
- **The notice.** The countdown starts only when the screen says the notice is painted.
  Moving between its buttons (direction keys, Tab, a press inside it) is input: the notice
  stays as a prompt (Install now and Later), nothing installs by itself, and it closes
  after one countdown length without input. A notice action carries the version it was
  shown for.
- **Later.** One operation for the countdown and S23. The hold (per version, monotonic
  clock) is set before the host is asked; a refusal never lifts it, and only a snapshot
  that shows another staged version, or the host's confirmed postponement, ends it.
  Delivery is retried with visible feedback. An unconfirmed Later never expires locally, and
  survives a restart once it is on disk (see below); the 24 h deadline belongs to the host
  once it confirms.
- **Storage fails closed.** The postponement file is valid only in the current or the
  legacy shape with nothing else in it, versions accepted by the host's own validator,
  non-negative safe-integer dates and unique versions. A temp file left by a cut write is
  never parsed and also makes the state unknown. Unknown blocks automatic installs. It is
  cleared by a Try again whose read succeeds, by a different version being staged during
  the run, or by the host confirming a postponement for the staged version (a fresh Later
  chosen on the notice ends it this way; nothing is written over an unreadable file before
  that). Install now does not clear it: it installs once, but the next automatic install
  stays blocked until one of those happens. There is no background re-read. Temp files
  are removed after a successful save, on a best-effort basis. A choice survives a
  restart once its save has reached the disk or the host has recorded it; a process lost
  before both has no such guarantee.
- **The two Later notices.** When the saved choices could not be read, nobody chose
  Later: Try again only reads the file again (a saved choice that it brings in applies and
  is delivered; without one nothing is postponed), and the notice also offers Later as a
  choice of its own, which is the way out of a permanently broken file. A Later that was
  chosen and not confirmed shows "could not save your choice to wait", and Try again
  delivers it again.

- **Health and choices never wait for the disk.** `ready`, the trial state, the heartbeat
  and delivering a Later go ahead while the file is slow, hung or unreadable. A failed save
  or removal is retried. Shutdown waits up to 4 s for a queued save and a Later in flight.
- **Gate inputs.** Input time, the playback of both the screen and the Box audio host
  (unknown, restoring or retained playback is not idle), pairing, Drive sync (`syncing` and
  `pending` hold an install, a run still in flight counts even after the account was
  disabled; `retrying` and `blocked` do not), the notice's own token (Later, any other key,
  losing the screen and a suspend all cancel it) and accepted readiness. Idle time
  and the lock's age use a monotonic clock; deadlines stored in the file are epoch times,
  converted on load. A manual install still needs the accepted readiness, a host state that
  permits it and no loaded song; it skips the checks that are only about installing by
  itself (idle time, the `auto` policy, a pending Later, pairing, sync, the countdown). A version that was
  staged but whose install failed before anything stopped (`update.error` with `low-disk`,
  `snapshot-too-large`, `internal` or `load-failed`) is not installed by itself until a
  newer successful check, and by hand it can be tried again.
- **The install lock.** Main owns one committed lock. It stays while the updater's answers
  say installing or rollback, however long that takes, and it ends when no valid answer has
  come for 60 s (a malformed answer is not a valid one). The Settings hub, keys, pointer and
  phone commands all follow that one lock, as do the Back buttons and the "controls are
  locked" text; the app that is the version being installed is not locked. An accepted
  install or rollback answer outranks anything asked before the host took the command (a
  heartbeat, a read), so those can neither suppress nor lift the lock. A reloaded page does
  not know the lock until main answers: until then keys, the pointer and the phone are
  held, with nothing shown, it asks every second, and after 10 s without any state it opens.

| Variable | Meaning |
| --- | --- |
| `SINGZ_BOX_PLATFORM_SOCKET` | Path of the host updater socket. Unset: no platform, no polling, nothing is sent |
| `SINGZ_BOX_AUDIO_SOCKET` | Path of the Box audio host socket. `ready` is only sent once this host answered a snapshot request |
| `SINGZ_BOX_PHONE_PORT` | Fixed TCP port (1024 to 65535) of the phone controller, for a host firewall that allows one port. Unset or empty: an ephemeral port. An invalid value is logged once and ignored. A port that is already taken makes the phone listener unavailable with a reason; there is no silent fallback to another port |

Run the update driver (fake host updater and fake audio socket; no Drive, no
library) after `npm run build`:

```bash
node tests/e2e/box-updates.cjs
```

It uses a scratch profile and `SINGZ_E2E_HIDDEN=1`, writes captures under
`build/box-updates/` (never committed) and fails when any check cannot reach its
assertion. On Linux CI-like runs use `xvfb-run -a node tests/e2e/box-updates.cjs`;
there it also runs one scenario against the real Box audio host (`startHost` from
`tests/shared/box-host-client.cjs`, or the packaged host when
`SINGZ_BOX_AUDIO_HOST_EXECUTABLE` is set), and skips that scenario with a printed
line on macOS. `--only "<part of a name>|<another>"` runs selected scenarios. If a
hidden window delivers no animation frames (Xvfb) the frame-interval scenario
shows the window without activating it.

The frame-interval scenario judges a software-rendered run (Xvfb, CI runners) against
the same run's own baseline: it fails when the polled worst interval is more than one
frame above the baseline worst, or the polled median is more than 2 ms above the
baseline median, and it prints all four numbers. Set `SINGZ_E2E_REAL_GPU=1` on a
real-GPU run (the Box session) to also enforce the absolute budget: no interval above
two frames of the 60 Hz display (2 x 16.7 ms) plus 2 ms, whatever the run's own median
was. The scenario also fails unless it saw several increasing progress values on screen
while it measured. The fake host's golden snapshots are
`tests/fixtures/box-platform/`; the updater keeps an identical set, so a fixture is
changed on both sides together. A unit test fails when a file is added there without a
parse or wire case.

## Native policy and shutdown

Desktop native/storage preferences are unchanged. Linux Box uses an in-memory
native+streaming policy and requires a capable native backend. It does not
silently present a Web Audio fallback as native. A detached browser AudioContext
avoids claiming the default output before native inventory and route selection.
The same policy drives lane measurement, prepare-ahead and Play/rebuild.

Desktop close behavior is unchanged. Non-persistent Box uses the existing
Box-only normal-close handshake: pause, flush accepted controls and project
saves, complete bounded native cleanup, then acknowledge close. Renderer cleanup
is bounded at eight seconds and main has a twelve-second fallback. Application
quit resumes once every window still pending has completed or been destroyed
(windows that already finished their close are not waited for), with a global
fifteen-second fallback so quit always resumes. Box backend disposal (phone
service and controller) is bounded at five seconds before `app.quit()`.

An unreadable, corrupt or newer-version `box-state.json` is renamed to
`box-state.json.corrupt-<ms>` and Box continues from defaults, which can show
setup again. The bytes are kept, never deleted. Because a platform rollback to
an older build treats a newer schema the same way, any future `box-state.json`
schema version must stay readable by the previous version (or keep a
previous-version copy beside it) if preferences and the queue are to survive a
rollback.

Persistent Linux Box is opt-in and uses an explicit independent native audio
host and socket. Native-first background recovery associates the actual project
through a service-lifetime descriptor; it does not persist native PCM or promise
recovery after a hard kill, native-service crash/restart or power cycle.
Graceful UI close drains admitted work and privately detaches without native
pause, stop, unload, replay or level restoration.

Microphone analysis is owned by the audio host, not the UI. It reads its saved
selection (`microphones.json` in the audio profile; a corrupt or newer file is
renamed `microphones.json.corrupt-<ms>` and the default is used) and starts at
host launch. Closing or restarting the display never stops it; the TV stripe
shows Off (all inputs off), Starting…, No input (interface missing; it retries
by itself) or Unavailable (a real fault). The old per-browser channel choice is
imported once, only while the host still holds its default selection.

Relaunch performs a read-only reattach only to an already-running native
session, including paused transport, when the host epoch and generation match
and the transport is commandable. It restores the real project, synchronized
lyrics, current native controls and position without normal open, migration,
reprepare, Play or Settings replay. Explicit Refresh/Stop recovery is required
when recovery metadata is unavailable, project files or identity changed, the
host is not commandable, lyrics are missing, empty or invalid, or retained state
is stale or unsupported. A prepared, never-started output-open session cannot
resume and uses explicit Stop.

### Retained-session recovery qualification

`node tests/e2e/box-retained-recovery.cjs` is the retained-session qualification
driver. It generates a 180-second stems-only fixture with synchronized lyrics
and asserts a non-null project graph. It uses private HOME/XDG/profile roots,
muted logical routes and a device-free environment, closes the actual
`BrowserWindow`, then relaunches Box while the independent host remains alive.
A qualifying run checks the real UI project, lyrics, current controls and
position, and the same host epoch and generation through close and read-only
reattach after relaunch. Refresh while retained is safe and preserves that
identity; explicit Stop is the controlled fallback and must confirm release of
the reviewed identity. Final end-to-end qualification is still required;
`tests/e2e/box-audio-host-smoke.cjs` alone covers only the headless host and
does not verify renderer close/restore.

During close, reattach and fallback, a test-only recorder on the private Unix
socket observes actual native RPCs. The recorder must reject forbidden automatic
RPCs while permitting the explicit Stop release. Qualification requires that
command evidence plus the identity, position and UI evidence above.
`transportDiscontinuities` is DSP clock-reset/jitter telemetry, not a native
command counter; do not infer pause, stop, seek, reprepare or level changes from
it. Telemetry remains diagnostic. FLOW 8 routing, physical microphones, CEC and
audible latency remain separate hardware gates.

## Application checks

```bash
npm run typecheck
npm test
npm run build
node tests/e2e/box-smoke.cjs
node tests/e2e/box-cjm-smoke.cjs
node tests/e2e/box-updates.cjs
```

Run app drivers sequentially. They use isolated userData/library/models/pack
roots, generated silent fixtures and no production account. After desktop-only
bootstrap, generate the mobile shared modules required by the full suite as
specified in [development checks](../../DEVELOPMENT.md).

To run the basic smoke against an installed app, set `E2E_PACKAGED` to its
executable before `node tests/e2e/box-smoke.cjs`. Packaging and co-installation
checks are documented in [packaging](packaging.md).

## Device acceptance

Use a supported board/TV/audio interface and a separate test profile/library.
Retain the prior runtime and a rollback path before replacing an appliance
runtime. App checks do not authorize firmware, hardware mixer or host OS changes.

For quiet automated playback checks, enable **Global overrides → Metronome →
Always off** before Play and verify native `cueEventCount` and
`countInEventCount` are zero. A zero song master gain alone does not prove that
generated click/count-in cues are silent. Keep original project preferences
unchanged; the override belongs to this Box profile.

Verify fresh startup focus without pointer input, actual directions/OK/Back,
4K scale and fonts, output inventory, explicit route Apply, silent catalog previews, and one-action Sing/Play from the preview.
Check cancelled/failed opens and repeated remote input do not start a different song.
During playback, inspect native frame/callback progression, underrun/error
counters and the physical PCM format. Browse mixer/queue/settings, then verify
Back and wake-only input. Reach mixer sliders from its normal initial focus using
only remote directions before changing a value: directly focusing a slider in
a test does not verify that a person can reach it. Check both Main and Stems,
master gain readback, and return from each mixer tab. Pair a handset, approve it on TV, exercise playback,
mixing and queue changes, and revoke it. Confirm QR scanning and audible output
with a person; telemetry alone cannot establish either.

Qualify always-on microphone analysis (meters live after a display restart,
service restart and reboot with no remote input; unplug/replug recovery; All
inputs off persists), microphone routing/monitoring, USB reconnect/device-loss,
long-run playback, latency and physical CEC/HID behavior separately. Network
provisioning, signed image installation, boot health and rollback need real
OS-service and failure-injection tests; the screen contract alone is insufficient.

See [HDMI-CEC input](cec-input.md) for adapter selection, remote mappings, diagnostics and physical qualification.
