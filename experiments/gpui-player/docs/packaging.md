# Native desktop packages

Packagers copy an already-built runtime. They do not build or download anything and need no Node or Electron.

A package holds the app, `singz-gpui-audio`, `singz-analyze`, the pitch model, training sounds, licences and a
manifest of final file hashes. macOS also holds the two download helpers. Inference engines come from
`--engines-dir`; optional models are managed by the app.

## Rules the packagers enforce

- The runtime is in `target/release`. `target/debug` needs `--allow-debug`; other paths are refused.
- A binary built with `ui-tests` is refused.
- The output path must not exist.
- Node addons and known Node or Electron runtimes among the engines are refused.
- The GPUI notices must match the reviewed digests for the current Cargo and vendor locks. See the
  [dependency review](../vendor-patches/DEPENDENCY-REVIEW.md).
- Song downloads: macOS only. Use a runtime without the download helpers and notices for Windows and Linux.

## Build the runtime

```sh
python3 scripts/gpui-vendor.py
cargo build --release --locked --manifest-path experiments/gpui-player/Cargo.toml
python3 scripts/build-gpui-native.py --codec-pack /path/to/codec-sdk
```

Build the codec pack with `scripts/gpui-codec-runtime.py`. `--basic-only` gives a reduced runtime that is not for
release. macOS helpers load codec libraries from `@loader_path/ffmpeg`, Linux from `$ORIGIN/ffmpeg`, and Windows
DLLs sit beside the helpers.

For a build that must have Google Drive, set `SINGZ_GPUI_REQUIRE_DRIVE_CONFIG=1` while compiling (the source is
`mobile/gdrive.config.json`), save the output of `singz-gpui-player --native-build-info`, and pass
`--require-drive-config --build-info-file <file>` to the packager.

## Windows and Linux

```sh
python3 scripts/package-gpui-desktop.py --platform linux --engines-dir vendor/native-engines \
  --runtime-dir experiments/gpui-player/target/release --output-dir /tmp/SingZ-Linux
python3 scripts/package-gpui-desktop.py --platform windows --engines-dir vendor/native-engines \
  --runtime-dir experiments/gpui-player/target/release --output-dir /tmp/SingZ-Windows
```

- The engines folder needs `llama-server` and `crispasr` for the target.
- Linux packages are assembled on a POSIX host, so executable modes survive.
- On Windows the payload takes the access rights of the output parent, not those of the private staging folder.
  ZIP distribution carries no machine-specific rights.
- `--installer <path>` also builds an NSIS installer (Windows host). Signing is used only when the `SINGZ_SIGN_*`
  variables are set; CI builds it unsigned.

## macOS

```sh
python3 scripts/package-gpui-macos.py --runtime-dir experiments/gpui-player/target/release \
  --engines-dir vendor/native-engines --font-license-dir experiments/gpui-player/assets \
  --output '/tmp/SingZ Preview.app' --version <version> --ad-hoc-sign
```

The script produces the app, a DMG and a manifest. Stage the torrent and site helpers first, or pass
`--without-song-downloads`. Codec libraries go in `Contents/MacOS/ffmpeg`, their data in `Contents/Resources`.
The bundle declares the highest minimum macOS among its binaries; the packager refuses more than 14.0.

Developer ID signing, notarization and the download helpers are described in
[macOS signing](../../../docs/MACOS-SIGNING.md). An ad-hoc signature is for local checks only.

## Release

`.github/workflows/native-release.yml` builds macOS and Windows; there is no Linux release job. Non-test releases
require the update signing key, or publishing is refused.

## Checking a Windows package

To test a normal close, send `WM_CLOSE` only to the window with a non-empty client area. GPUI also owns a
zero-size dispatcher window, and closing that one looks like a shutdown failure.
