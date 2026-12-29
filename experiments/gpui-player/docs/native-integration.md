# Native integration

How the app and its helpers work together. Source files are named by file name only.

## Processes

| Process | Role | Lifetime |
|---|---|---|
| `singz-gpui-player` | Interface and all file, network and policy work (Rust) | The app |
| `singz-gpui-audio` | Output, capture, mixing, monitoring, takes, pitch, training sounds (C++) | Started on first need, lives until quit |
| `singz-gpui-audio` with a one-shot flag | Offline work: decode, compact, measure, waveform, export, take conform and recovery, lyric envelope | One job |
| `singz-analyze` | Pitch, key and beat analysis | One job |
| `llama-server`, `crispasr`, the splitter pack's Python | Lyrics alignment, transcription, separation, beat model | One job |
| `singz-gpui-torrent`, `singz-gpui-site` | Song downloads and site sign-in (macOS) | While Downloads needs them |

There is no Node, Electron, N-API or web renderer in this path.

Offline jobs run in their own process so they never block the audio helper's command loop or share its memory.
Child processes are started with argument lists, never through a shell, and with no console window on Windows.
A helper registration is kept only until its child is reaped, so a reused process id is never signalled
(`process_registry.rs`).

## Threads and freshness

- The GPUI thread only sends intent and reads state. Disk, network and child pipes belong to workers
  (`integration.rs`).
- One transport thread owns the audio helper. Helper messages and continuations share one FIFO
  (`integration_transport.rs`). Preparation and job joins run elsewhere and never hold the connection
  (`integration_jobs.rs`, `integration_job_lanes.rs`).
- Every project load has a strictly increasing load id. Every job and reply carries it, and obsolete results are
  dropped. Add the same fence to any new asynchronous result.
- Selections, dialogs and searches carry their own serials, so a late receipt cannot revive a dismissed panel.

## Helper protocol

- Line based: one command line in, one JSON reply out. Nothing is pushed.
- A command is at most 4096 bytes and a reply at most 1 MiB. Paths and ids inside command lines are hex encoded;
  a path that does not fit is refused as `path-too-long`.
- Telemetry keeps only the latest snapshot with its receipt time, so a stalled interface catches up instead of
  replaying old clocks. Older telemetry cannot undo a newer route receipt or revive a failed project.
- Large uploads (lanes, beat grid, carry windows) are begin, chunks, apply. A partial, malformed or refused upload
  leaves the active graph as it was.
- Only an accepted receipt changes accepted state. An optimistic control is corrected by the receipt.
- `SINGZ_MUTE` holds the master gain at zero whatever later commands ask.

## Audio device ownership

- The audio helper is the only process that opens audio devices. Playback, training cues, monitoring, takes and
  pitch share one output service and one capture.
- Master volume and mute are applied by the output service's master stage, so they cover song, cues and voice.
  The in-graph gain only keeps the balance between song and reference.
- The helper never opens an input or asks for microphone permission at start. Only an explicit action does: arm,
  record, Enable or Retry, the player's microphone button, or the Speaker switch. Opening Settings never prompts.
- Device enumeration runs on its own worker in a cancellable process, never on the transport queue.
- Output choice is saved in `audio.json`: written under a lock, preserving unknown fields, synced and atomically
  replaced. Input choice and channel are kept the same way.
- Choosing an output rebuilds the stream there, keeping song position, mix, loop, tempo and transpose, and stays
  paused until Play. It is not a seamless handoff. A missing selection is refused before the working route is torn
  down.
- With a saved device absent, the song opens on the system default and a warning is shown. The preference is kept.
  When the device returns the helper switches back, after any live take or monitor ends; if it fails to open,
  playback returns to the previous route. Picking a device stays strict.
- An empty saved device means the system default. Play rechecks it, so a graph prepared before a default change is
  not reused on the old device.
- Losing the device in use stops playback, ends monitoring and keeps a Retry action.
- Linux: a busy ALSA endpoint can report no channels. Capabilities already proven are kept while the endpoint is
  still present (`audio_devices.rs`).
- Windows: WASAPI and ASIO are explicit choices. One is never substituted for the other. A provider change is
  admitted only while the helper is idle, and it restarts the helper (`integration_provider.rs`).

## Project load and unload

- The helper keeps running across songs. A load is `project-begin`, one `project-lane` per lane, optionally
  `project-graph`, then `project-apply`. `project-cancel` and `project-unload` must name the current load id.
- `project-begin` unloads the previous project and waits for its cleanup proof first.
- A switch resets graph, lanes, transport, tempo, transpose, loop, region, count-in, metronome and carry. It keeps
  the process, device choice, master, capture, monitor, pitch analysis and a running training cue.
- A take never spans two songs: the take is finished under its own song before the next one loads.
- The helper refuses begin, cancel and unload while a take is being written.
- If cleanup is uncertain the helper is dropped instead of reused.
- Preparation starts paused. A new load releases the old project before preparing the next.
- A saved project with playback semantics this app does not support is refused. There is no simulated playback or
  silent fallback.

## Open and Save

- Open accepts audio, a project folder or its `project.json`. Loose audio becomes a private unsaved working copy;
  Save publishes it into the library and never overwrites an existing song.
- Save checks the fingerprint of the metadata it loaded, reports an outside edit as a conflict, writes atomically
  and keeps unknown fields, source hashes and number precision. Save does not migrate the format.
- Saves have their own queue and outlive navigation (`integration_save.rs`). Navigation that depends on a Save
  waits for it, and Save waits for pending audio receipts.
- Automatic analysis results are saved into existing projects through the same queue, keeping concurrent mix
  edits. Loose imports stay private until the user saves.
- WAV and FLAC stems are read natively, FLAC preferred when both exist. Other source formats depend on the codecs
  in the build.
- Writers take leases in a fixed order: config, library root, project. Publication re-checks what it captured.

## Transport and editing

- The display follows the native audible project time, with a rendered-time and latency fallback around seeks, and
  interpolates between replies. Decoding and control traffic never block rendering.
- Tempo and transpose changes swap in a new graph on the same stream, reusing decoded sources and keeping pause,
  loop and mix.
- Play and pause carry command serials, so an older receipt cannot reverse a newer click. Edits, Save and
  navigation wait for the typed rate and metronome receipts.
- Count-in is part of playing intent. Play with count-in rebuilds the paused plan at the audible position.
  A handoff within the same song uses `play-flat` so the count-in does not restart, and a route change restores the
  plan paused.

## Metronome and beat grid

- Commands: `met-begin`, `met-beats`, `met-bars`, `met-apply`, `met-preview`. Chunks arrive in order with at most
  96 values.
- The C++ cue plan owns click timing and audio. Rust has no DSP, timers or click waveforms.
- Click loudness combines with app master through a paired song and reference gain.
- A requested click without a grid stays a saved intent; count-in works without a grid.
- Hand-placed bars are kept apart from the detector's grid, which stays unchanged underneath. Bar drags preview,
  commit on release, and Alt-click clears the correction.
- Detection starts when the grid is missing or older. Manual and newer grids are never replaced. Re-detect keeps
  live bar corrections; a refusal keeps the old grid.
- Only guitar and piano are excluded when their whole-lane RMS is below 0.004, measured on every channel. Mixer
  mute, solo and gain do not change detector input.
- The model phases are bounded at 120, 180 and 180 seconds. A missing or failed model gives an explicit diagnostic
  before the native fallback. No weights are downloaded during analysis.
- App-wide metronome preferences are kept atomically, preserve unknown fields and refuse corrupt or future
  versions. A song without its own settings inherits them.

## Pitch and key

- Missing or stale vocal pitch and harmonic key are analyzed independently, so one failure keeps the other result.
- Analysis does not block transport, is bounded, and is cancelled when the project changes. The source file's size
  and modification time must be unchanged. Newer detector results are kept.
- A key guessed from the melody is for display only. It never authorizes song-key training and is never stamped.

## Voice and takes

See [ADR 0019](../../../docs/adr/0019-gpui-voice-through-the-common-mixer.md) for the design.

- Monitoring joins the common mixer, so the song and cues keep playing while the singer hears themselves. It and
  buffer-size control are macOS only; other platforms answer with a typed reason. Take recording, pitch analysis
  and training recording work on all three.
- One capture serves monitor, take, analyzer and training recording. Opening it twice would split timestamps and
  fail on exclusive devices.
- Voice commands run on the transport thread (`integration_voice.rs`). The take store is Rust (`voice/`,
  `voice_takes_ui.rs`); conform is a one-shot helper process that can be killed to cancel.
- One take is audible at a time, as the transient lane `voice:take`. It never enters `project.json` or Drive.
- The take lane follows the song key by an offline shift, shown in the lane and switchable.
- If the helper dies during a take, the raw WAV is repaired and listed as recovered. The monitor comes back off.
- While a take, monitor or capture is active, a failed project command does not kill the helper. If it must be
  replaced, the take is finished first.

## Training

- Cues (test tone, exercise notes, confirmations) are rendered by the C++ helper and work without a loaded song.
  "Playing" ends after callback completion plus output latency.
- Entering Training pauses the song. Leaving, changing instrument or route, opening Settings or opening a song cancels
  cues. The helper itself would keep one across a song switch. A cancelled cue cannot arrive late. The song stays paused afterwards.
- Scoring is scalar work in Rust (`training_scoring.rs`, `training_lock.rs`); audio and pitch detection stay in the
  helper. Telemetry from another owner or generation, stale, duplicated or older than the response window is
  rejected.
- A song-key exercise needs a key stamped by key detector version 2 or newer; otherwise the singer confirms it.
  The app always shows setup and range before starting.
- Sample recording stores mono PCM16 of at most 30 seconds, taken before pitch detection. Export never removes the
  retained original and never marks the project for sync.
- Only completed sessions are stored, one receipt each, never raw audio or pitch frames. Receipts are written
  through a private synced file and hard link, so a retry deduplicates and conflicting content fails. A malformed
  or future preferences file is reported and preserved.

## Recovery and shutdown

- When the helper exits unexpectedly, one replacement is started and the project is prepared from the accepted
  in-memory snapshot, paused at its last position, without reopening the editor (`integration_recovery.rs`).
  Automatic recovery stops after three in a row for one song.
- Recovery refuses changed, missing or linked media.
- A failed command retires the helper, except as described under voice. A cancelled read only cancels the project.
- Quit finishes a live take, reads its receipt, then asks the helper to quit; end of input does the same. A helper
  that has not exited after 750 ms is killed.
- Every worker cancels and reaps its own children on shutdown. The log is flushed last.

## Jobs

### Separation

- Engines: `SINGZ_DEMUCS`, then Demucs on the expanded GUI path, then Python module launchers, unless system
  engines are disabled; then the installed pack. A real `--help` probe proves an engine. Every Split rediscovers.
- System Demucs splits instruments only. Lead and backing needs the pack.
- Inference reads private copies only. Results stay outside the library until Save.
- The current graph keeps playing and accepting changes during a split; position and playing state are restored at
  handoff. A re-split keeps the original destination and refuses outside metadata changes.
- A re-split publishes audio and metadata together under the write lease, with a journal that restores an
  interrupted publication. Instrument stems are compacted to FLAC; float vocal residuals stay WAV.
- Unused working copies are pruned after a day. Copies with unsaved results are exempt from that and go only when
  the size budget needs the room. A copy in use is never pruned (`source_jobs.rs`).

### Models

- Downloads use the system `curl` and `tar`, never run downloaded code, validate the splitter pack format, stage
  multipart replacements and journal their publication. A failed replacement keeps the working files.
- Readiness is proven by probing the interpreter, not by files being present. The Electron app's staging files are
  never deleted.

### Lyrics

- Lookup uses file tags, then the LRCLIB artist and title ladder, one request at a time, honouring Retry-After.
  A confirmed miss differs from a service failure. Text-only results cannot be applied.
- Edited lyrics are sticky. An alignment mismatch reports and keeps the saved words. Sidebar alignment publishes
  an accepted result directly; editor alignment stays a draft until Save.
- Missing models are downloaded only after explicit consent.
- Publication prepares glyphs off the render thread, then replaces the file under the writer lease only if the
  lyrics still match what was captured. A commit that beat a cancel still reports its receipt before later work.
- Editor Save drops the derived alignment and lookup fields, keeps unknown ones, and keeps a credit only if one was
  supplied. A failed sync-ledger write is a warning, not an unsaved draft.

### Rename, delete, custom tracks, export

- Rename releases media first and uses an exclusive directory move that never replaces even an empty folder. A
  failed metadata write rolls the move back. For a song in the library the move is journaled, and the next catalog
  load finishes the title after a crash. Outside the library there is no journal: a crash in between leaves the old
  title in the moved folder.
- Delete is limited to the configured library and refuses links and changed confirmations. The folder is hidden,
  the deletion is recorded for sync, then removed. Before that record it rolls back; after it, leftovers are
  reported with a recovery path. A failed delete of the open song reopens it paused.
- Custom tracks: at most 16 active lanes. Original bytes are published on Save and only unused custom files are
  pruned.
- Removing the last lane keeps an empty project (`nativeEmptyTracks`, `nativeOriginalDisabled`), with no silent
  placeholder audio.
- Export ignores mixer, loop, tempo and transpose, never replaces existing files, keeps finished outputs after a
  later failure, and changes no project data.
- Carry the line: only accepted receipts update the configuration and turn marks. Global settings have no enabled
  flag. Arming unmutes only the selected guide lanes.

### Logs

- The live log keeps 4,000 entries, messages cut at 2,000 UTF-16 units; the current and ten previous sessions are
  kept, each up to 8 MiB. An unwritable disk is shown and does not stop playback. Exports never replace a retained
  session file.

## Google Drive

- An independent worker does OAuth and sync over its own HTTP client; it never opens a browser itself or logs
  credentials (`drive_auth.rs`, `drive_service.rs`).
- Local changes are recorded in `sync.json` as durable intent with sequence numbers; clearing keeps newer marks,
  and more than 100 projects marks the whole library. A wake from sleep shortens the retry delay.
- A project is captured under its writer lease, which is released before any HTTP. The network never reads a live
  file (`drive_snapshot.rs`).
- Accepted bytes are published before later generations replace them. Retiring remote files needs positive local
  delete or rename records and exact ids; a 404 is not proof (`drive_retire_transaction.rs`).
- Browsing and downloading use a separate read-only worker and cache. A revision appears only after every payload
  is verified (`drive_restore.rs`). Adoption of phone songs publishes locally before tagging remotely.

## Updater and Electron handover

- The update feed is signed with Ed25519, against two built-in key slots so one can be
  rotated a release ahead. Both slots are still empty placeholders and accept nothing: put the public keys in
  `updater_manifest.rs` before the first signed release.
- A copy of the app applies the update outside the payload. Every phase is journaled before the change it covers,
  moves are decided from what is on disk, and an unconfirmed version is rolled back and blocked
  (`updater_apply.rs`, `updater_state.rs`). One instance per install holds the lease.
- First-run import from Electron is read only, records an outcome per item, retries what failed, and runs slow
  work after the first frame (`migrate.rs`). Automation with a custom config never reads the real profile.
- The exchange file is described in [the handover format](electron-handover-format.md).

## Song downloads

The engine and the sign-in browser are separate helpers so a fault in them cannot take down the window or the
audio. One worker owns both (`downloads_host.rs`). The design is
[ADR 0020](../../../docs/adr/0020-gpui-song-downloads.md).

## Desktop behaviour

- Window geometry is restored within connected displays (minimum 940 x 600). On macOS the Dock reopens a closed
  window; elsewhere closing the last window quits.
- Interface languages come from the Electron dictionaries at build time (`build_i18n.rs`). Switching language does
  not reopen audio. Log messages are not translated.
