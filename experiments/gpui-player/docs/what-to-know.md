# What to know before changing the native app

Source files are named by file name only.

## Budgets (targets, not all met or measured)

Compared with the Electron desktop on the same machine, song and display. Reference song: 5 minutes, 6 lanes,
lyrics and pitch line; long variant 12 minutes.

| # | Area | Target |
|---|---|---|
| N1-N3 | Frames | Panel refresh, p99 within one period, 0 dropped over 3 minutes. 60 Hz is the interim gate; 120 Hz (p99 8.3 ms) the release target |
| N4 | Input | Pan, zoom and resize on screen within one frame (nothing measures this yet) |
| N5 | Idle redraw | No presented frames when nothing changes; the visible catalog equalizer may animate |
| N6 | Idle CPU | Under 1% of one core, app plus helpers |
| N7 | Playing CPU | No higher than Electron; target half |
| N8 | Windows GPU | App and compositor share no higher than Electron |
| N9 | Memory | Steady footprint no higher than Electron |
| N10 | Memory growth | None over 20 open and close cycles |
| N11 | Audio | `starvedBlocks` 0 during 60 s of pan, zoom and resize |
| N12-N14 | Startup, song open, installer size | No higher than Electron |

- Measure release builds, three runs, median and worst, over the whole process tree. Debug builds and hidden runs
  that render test images are not a baseline. See [tests/perf](../../../tests/perf/README.md).
- A draw or callback count is not a presented frame rate.

## Owner's decision: when native may become the default desktop app

All of these, or it is a no-go. No code states this list; this document is its record.

- N1-N14 met on the reference Mac and on a physical Windows laptop, release builds, visible display.
- Native end-to-end lanes green on both on the same commit, with an Electron control run beside the Windows one.
- Two weeks of beta with no open data-loss, sync or playback-timing report and no unexplained crash.
- Updater and rollback exercised from real signed artifacts on both platforms; the Electron handover and the way
  back both work.
- The accessibility floor of [decision D-06](decisions/D-06-accessibility-level.md) is met, or the owner accepts
  the stated gap.
- The owner says go.

## Checks only a person can do before a release

- Real Google sign-in, consent, sync, delete, rename and name reuse against a test library. Suites use local
  servers.
- Physical microphone, permission prompt, device hotplug, audible monitoring and output. Drivers are muted and
  replay generated audio.
- Real file and save dialogs: drivers substitute a callback.
- VoiceOver and Narrator announcements. CI does not run the route audit: run
  `tests/ui/test_native_accessibility_routes.py` with `--enforce-floor`.
- Lyrics alignment quality, and Precise mode with the real weights: tests use stub runtimes.
- A signed, notarized package on a clean machine and on the oldest macOS it declares.

## Release and platforms

- The macOS package declares the highest minimum macOS found in its binaries. No deployment target was found for
  the main C++ helpers, so check the declared minimum of each release.
- The public update keys in `updater_manifest.rs` are still empty placeholders. An app released with them rejects
  every update, so put the real ones in before the first signed release.
- Releases are built for macOS and Windows only; the Windows installer is intentionally unsigned.
- Song downloads ship in the macOS package only.
- Electron's offer to switch is off until the last Electron desktop release (`native-handover.ts`).
- The Qwen server has a 180 s start budget, separate from the 45 s engine probe; a first run can be slow while GPU
  shaders compile (field observation). Do not shorten it from warm-start timings.

## Platform quirks that are easy to reintroduce

- Building FFmpeg with a localized MSVC fails; install the English compiler resources. Field observation; the
  build script does not handle it.
- Closing on Windows in a test: see [packaging](packaging.md#checking-a-windows-package).
- Copying a source tree to a test machine as a ZIP drops executable modes, and shell fixtures then fail.

## Data and compatibility

- `nativeEmptyTracks` and `nativeOriginalDisabled` are read by both desktops. No phone code mentions them, so the
  phone may show an emptied song's retained audio again.
- Emptying a song on Drive moves the old generation into history instead of discarding it.
- A 404 from Drive is never proof that something was retired.
- A training take is held in memory until it is finished; a crash mid-take loses it.
- The Electron handover file has a [written format](electron-handover-format.md) shared by both apps; change code
  and document together.

## Tests

- Run `cargo test` with `SINGZ_NO_SYNC` unset: with it set the Drive service never syncs and mocked sync tests
  cannot pass. Every app driver sets it.
- Raising a measured budget needs the reason written beside the number.
- An intermittent engine-probe timeout has been seen in full-suite runs without a proven cause. Do not fix a
  recurrence by raising a deadline.
