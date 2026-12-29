# SingZ native desktop app

The desktop interface of SingZ written in Rust with GPUI. It reads and writes the same project folders as the
Electron app, plays through the shared C++ engine and needs no Node or Electron at run time.

## Documents

- [What to know before changing the native app](docs/what-to-know.md): budgets, release gate, quirks. Read it first.
- [Native integration](docs/native-integration.md): processes, protocol, audio ownership, projects, jobs, Drive, updates.
- [Packaging](docs/packaging.md)
- [Lyrics highlighting standard](docs/lyrics-highlight-standard.md): takes precedence over Electron for this effect.
- [Electron handover format](docs/electron-handover-format.md)
- Decision records in [docs/decisions](docs/decisions/)
- [Vendored GPUI patches](vendor-patches/README.md)
- [Rules for UI work](AGENTS.md)

## Build and run

You need Rust 1.100.0 (CI pins it in `.github/workflows/checks.yml`), Python 3, CMake, a C++ compiler and the
platform prerequisites of GPUI. Submodules must be checked out. On Linux, CI installs
`pkg-config libasound2-dev libudev-dev libfontconfig-dev libwayland-dev libxkbcommon-x11-dev libx11-xcb-dev
libxcb1-dev libvulkan-dev libssl-dev libzstd-dev`.

Run from the repository root.

1. Materialize the patched GPUI crates. They are not committed; `scripts/worktree-setup.sh` also does this.

   ```sh
   python3 scripts/gpui-vendor.py
   ```

2. Build the native helpers. The default build needs the pinned FFmpeg codec pack under
   `vendor/ffmpeg-codec/<target>` (build it with `scripts/gpui-codec-runtime.py`, or point
   `SINGZ_GPUI_CODEC_PACK` or `--codec-pack` at one). `--basic-only` builds a WAV, FLAC and MP3 runtime without it.

   ```sh
   bash scripts/build-gpui-audio.sh --basic-only
   ```

   On Windows use `scripts/build-gpui-audio.ps1` (`-BasicOnly`, `-CodecPack`).

3. Build and run the app.

   ```sh
   cargo run --manifest-path experiments/gpui-player/Cargo.toml
   cargo run --manifest-path experiments/gpui-player/Cargo.toml -- --project /path/to/project
   ```

The shell wrapper puts the audio helper, the analyzer, the pitch model and the training sounds in
`experiments/gpui-player/target/debug`, beside the app. `scripts/build-gpui-native.py` without arguments
writes to `target/release`, which is what a release build uses.

Keep native builds inside the compile limits in the repository's `AGENTS.md`.

## Where the app keeps data

| What | Where |
|---|---|
| Settings, logs, training history, sync state | macOS `~/Library/Application Support/SingZ-GPUI`, Windows `%APPDATA%/SingZ-GPUI`, Linux `$XDG_CONFIG_HOME/singz-gpui` or `~/.config/singz-gpui` |
| Song library | `~/Documents/SingZ` unless another folder was chosen in the app or adopted from Electron |

The app never writes to the Electron profile.

## Environment switches

These work in every build.

| Variable | Effect |
|---|---|
| `SINGZ_MUTE=1` | Silent output, whatever the volume controls say. Use it for every automated run. |
| `SINGZ_NO_SYNC=1` | No automatic Drive sync. Every app driver on a signed-in machine needs it. Unset it for `cargo test`. |
| `SINGZ_GPUI_BACKGROUND=1` | Keeps the run out of the way: no automatic release notes or Quick start, English locale. |
| `SINGZ_GPUI_CONFIG_DIR` | Isolated settings directory. |
| `SINGZ_GPUI_PROJECTS_ROOT` | Initial song library. A folder chosen in the app takes precedence. |
| `SINGZ_USERDATA_DIR` | Electron's user data folder, used to find its cached stems. |
| `SINGZ_MODELS_DIR`, `SINGZ_PACK_DIR` | Existing model cache and splitter pack. |
| `SINGZ_DEMUCS`, `SINGZ_NO_SYSTEM_ENGINES` | Choose, or ignore, a system Demucs. |
| `SINGZ_LANG` | Interface language for this run. |

Test hooks, including `SINGZ_GPUI_DEMO`, `SINGZ_GPUI_AUDIO_HELPER`, `SINGZ_GPUI_ANALYZER` and
`SINGZ_GDRIVE_CONFIG`, are honoured only by builds with the `ui-tests` feature. The list is
`tests/shared/gpui-gated-env-names.json` in the repository root. The updater's hooks (`SINGZ_UPDATE_*`) need the
`test-hooks` feature instead.

## Build modes

- Normal: `cargo build`. No test adapters.
- `--features ui-tests`: in-app drivers, review captures and the demo fixture. Packagers refuse such a binary.
- `--features test-hooks`: a test update feed and key. Never ship it.
- `--release`: the shipping profile. The `qualify` profile inherits it, for test builds kept apart from releases.

`SINGZ_GPUI_DEMO=1` (ui-tests build) opens a silent sample song for visual work. Its cards all play the same
fixture, and nothing is saved. Its waveform peaks (`assets/review-peaks.bin`) were exported from the Electron
renderer.

## Unit tests

Build the helpers first, leave `SINGZ_NO_SYNC` unset, then run:

```sh
cargo test --locked --manifest-path experiments/gpui-player/Cargo.toml
cargo test --locked --manifest-path experiments/gpui-player/crates/downloads-core/Cargo.toml
```

Some real-model tests are ignored by default and need explicit local paths.

## UI and helper drivers

Drivers are Python scripts grouped by area under `tests/` and named `test_native_*.py`. They start hidden, muted processes with
isolated settings, send input inside the app, and never move the pointer or take focus. Each takes the binary
under test and, for UI drivers, an output folder.

```sh
cargo build --locked --features ui-tests --manifest-path experiments/gpui-player/Cargo.toml
python3 experiments/gpui-player/tests/desktop/test_native_settings.py \
  experiments/gpui-player/target/debug/singz-gpui-player /tmp/native-settings
python3 experiments/gpui-player/tests/audio/test_native_audio.py \
  experiments/gpui-player/target/debug/singz-gpui-audio
```

- `--hardware`, where a driver offers it, uses the real audio device with output still muted.
- Use an isolated project for any driver that saves.
- Rebuild the helpers after changing native code; a stale helper beside the app is silently used.
- `tests/run_linux_ui.py` and `tests/run_windows_ui.ps1` run a named case on those platforms and check the window,
  foreground and process behaviour.
- Screen capture from a hidden window shows layout and state. It says nothing about frame rate.

## Comparing with Electron

Follow the [interface port review skill](../../.agents/skills/interface-port-review/SKILL.md). The built Electron
interface is the reference: same fixture, viewport, scale, locale, state and animation time.

```sh
# needs a build with --features ui-tests
SINGZ_MUTE=1 SINGZ_NO_SYNC=1 SINGZ_GPUI_BACKGROUND=1 SINGZ_GPUI_REVIEW_CAPTURE=/tmp/review \
  experiments/gpui-player/target/debug/singz-gpui-player
python3 experiments/gpui-player/tests/support/compare-ui.py \
  --reference /tmp/reference.png --candidate /tmp/candidate.png --out /tmp/diff
```

The comparator does not resize or align. Window controls and shadows are not in hidden captures.

## Performance

The harness, the limits and the CI smoke gate are described in [tests/perf](../../tests/perf/README.md).
Recorded baselines are in `tests/perf/baselines/` at the repository root.

## Window layout

The window is frameless. macOS keeps the native traffic lights inside the 52 px header, which reserves 92 px on
the left. Windows and Linux draw their own controls on the right (150 px) and keep native-style edge resizing.

## Folder map

The folders only group files and are not part of module names: `main.rs` names each file with `#[path]`, so
`src/drive/drive_auth.rs` is `crate::drive_auth`. Only `voice` is a module of its own.

| Folder | Contents |
|---|---|
| `src/main.rs` | Start-up, the player window and the list of all modules |
| `src/audio` | Transport, mixing, metronome, devices, recovery |
| `src/recording`, `src/voice` | Microphone, takes, pitch strip |
| `src/training` | Exercises, scoring, progress |
| `src/library` | Songs, projects, import, export, song key and pitch, first-run import from Electron |
| `src/drive` | Google Drive sign-in, sync, restore |
| `src/lyrics` | Lookup, alignment, editor, highlighting |
| `src/analysis` | Beat detection, analysis runs, models, engines |
| `src/downloads` | Song downloads |
| `src/desktop` | Settings, updater, log, window, quick start, release notes |
| `src/ui` | Shared drawing: header, waveforms, timeline, dialogs, translations |
| `src/ui_tests` | In-app test drivers for `ui-tests` builds, and two small test hooks that every build contains |
| `crates/downloads-core` | Client for the torrent helper |
| `assets` | Icons, textures, fixtures and font licences |
| `packaging` | Platform packaging files |
| `tests/{audio,recording,training,library,drive,lyrics,analysis,downloads,desktop,ui}` | Driver scripts by area |
| `tests/support` | Shared fixtures, observers, comparison and performance tools, and their tests |
| `tests/fixtures`, `tests/reference`, `tests/tools` | Fixture data, archived references and fixture generators |
| `tests/run_linux_ui.py`, `tests/run_windows_ui.ps1`, `tests/scrollbar_layout.rs` | Platform entry points and the Cargo integration test |
| `vendor-patches` | Patches and lock for the vendored GPUI crates |
| `docs` | The documents listed above |

The C++ helpers live in `tools/native/`, build scripts in `scripts/`, and shared UI controls and fonts in the
`singz-uikit` crate, pinned by revision in `Cargo.toml`.
