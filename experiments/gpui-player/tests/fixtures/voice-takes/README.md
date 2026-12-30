# Voice take compatibility fixtures

These are synthetic fixtures with Electron's real v1 sidecar shape, never a
user profile or recording. `electron-complete.json` includes a bypassed
pitch-follow slot, manual offset, formant preservation, Unicode title/artist/input
and exact capture anchors. `electron-legacy.json` omits additive fields.

`gpui-sidecar.json` is checked against the Rust sidecar writer in
`gpui_fixture_matches_rust_sidecar_writer`. Both Rust and the desktop's real
TypeScript timeline, effects and conform validators read it. Both runners also
check `gpui-conform-request.json` against their request constructors.

`effects.json` is the shared acceptance/rejection table for the exact
`isVoiceTakeEffects` rules (including empty arrays, fractional offsets and unknown
fields). `song-ids.json` was populated by executing the actual
`src/renderer/src/audio/voice-song-id.ts` function with its two TypeScript type
annotations removed. Vitest imports that function directly and Rust reads the
same expected IDs; the vectors include UTF-16 surrogate pairs, Unicode case,
drive-letter paths, UNC paths, trailing separators and POSIX case sensitivity.

`orphan.wav` is a deterministic mono PCM16 48 kHz WAV with 480 samples and a
single click (16000 followed by zeros), intentionally without `orphan.json`.
Store tests copy it into a unique temporary data directory to prove recovery
listing and bounded waveform reads. The fixture directory is never a live store.

Focused checks:

```sh
cargo test --locked --manifest-path experiments/gpui-player/Cargo.toml voice::
```

The TypeScript case is `tests/unit/gpui-voice-takes.test.ts`; it uses the standard
Vitest configuration and existing node_modules. No dependencies are installed.
