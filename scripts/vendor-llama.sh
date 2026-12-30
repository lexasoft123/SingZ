#!/usr/bin/env bash
# Build llama.cpp's llama-server into vendor/<platform>-<arch>/ for bundling.
# This is the Qwen3-ASR engine (audio in through mtmd) — the app's only lyrics
# recogniser; vendor-crispasr.sh builds its word aligner.
# Usage: scripts/vendor-llama.sh [target]   e.g. darwin-arm64, darwin-x64, win32-x64
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CHECK_CACHE=0
if [ "${1:-}" = "--check-cache" ]; then CHECK_CACHE=1; shift; fi
TARGET=${1:-"$(node -p 'process.platform + "-" + process.arch')"}
case "$TARGET" in
  darwin-arm64|darwin-x64|win32-arm64|win32-x64|linux-arm64|linux-x64) ;;
  *) echo "Unsupported native target: $TARGET" >&2; exit 1 ;;
esac
SRC="$ROOT/.engines-src/llama.cpp"
# Pinned: the audio path is young and moves week to week, so a fleet-wide
# rebuild must land the same engine everywhere rather than whatever master
# happened to be. Measured on b11026 (Mac arm64 Metal, Windows x64 CPU).
REF=${SINGZ_LLAMA_REF:-b11026}

# Read-only provisioning check: use this checkout's pin and producer inputs
# when deciding whether another checkout's artifact can be linked.
if [ "$CHECK_CACHE" = 1 ]; then
  exec node "$ROOT/scripts/engine-artifact.cjs" check "${2:-$ROOT}" llama "$TARGET" "$REF" "$ROOT"
fi
# These scripts have no cross-OS/non-Darwin cross-architecture toolchain.
node "$ROOT/scripts/engine-artifact.cjs" assert-build-target "$TARGET"
# Publishes into the shared vendor/ artifact: do not run two of this producer at once.
JOBS=${SINGZ_NATIVE_JOBS:-4}
case "$JOBS" in 1|2|3|4) ;; *) echo "SINGZ_NATIVE_JOBS must be an integer from 1 through 4" >&2; exit 1 ;; esac

if command -v ccache >/dev/null 2>&1; then
  export CMAKE_C_COMPILER_LAUNCHER=ccache CMAKE_CXX_COMPILER_LAUNCHER=ccache
  export CCACHE_BASEDIR="$ROOT" CCACHE_NOHASHDIR=1 CCACHE_COMPILERCHECK=content
fi

EXT=""
case "$TARGET" in win32-*) EXT=".exe" ;; esac
if node "$ROOT/scripts/engine-artifact.cjs" check "$ROOT" llama "$TARGET" "$REF"; then
  echo "cached: vendor/$TARGET/llama-server$EXT"
  exit 0
fi

PRODUCER_HASH=$(node "$ROOT/scripts/engine-artifact.cjs" producer-hash "$ROOT" llama)
mkdir -p "$ROOT/.engines-src"
if [ ! -d "$SRC" ]; then
  git clone --filter=blob:none https://github.com/ggml-org/llama.cpp "$SRC"
fi
# Existing source trees must also move to the requested revision on rebuild.
if [ -n "$(git -C "$SRC" status --porcelain --untracked-files=no)" ]; then
  echo "Refusing to rebuild from a modified third-party source tree: $SRC" >&2
  exit 1
fi
git -C "$SRC" fetch --depth 1 origin "$REF"
git -C "$SRC" checkout --detach FETCH_HEAD
git -C "$SRC" submodule update --init --recursive --depth 1
COMMIT=$(git -C "$SRC" rev-parse HEAD)

EXTRA=""
case "$TARGET" in
  # The deployment target is fixed, or the engine needs the build machine's macOS.
  darwin-arm64) EXTRA="-DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0 -DGGML_METAL_EMBED_LIBRARY=ON" ;;
  # Intel Macs have no usable Metal path for this model; CPU only, and no
  # -march=native so the binary runs on every machine in the fleet.
  darwin-x64) EXTRA="-DCMAKE_OSX_ARCHITECTURES=x86_64 -DCMAKE_OSX_DEPLOYMENT_TARGET=14.0 -DGGML_NATIVE=OFF -DGGML_METAL=OFF" ;;
  # Windows stays CPU too: the field laptops' GPUs predate Vulkan 1.2, which
  # is what llama.cpp's Vulkan backend requires (measured 2026-09-18 — the
  # Vulkan build refuses to start there), and a CUDA build would only serve
  # the RTX machines while adding hundreds of MB to every installer.
  win32-*) EXTRA="-DGGML_NATIVE=OFF" ;;
  linux-x64) EXTRA="-DGGML_NATIVE=OFF" ;;
  # ARM64 boards are not one machine: Orange Pi 5's RK3588, a Raspberry Pi 4,
  # an AWS Graviton all differ. -march=native would tune for the builder's
  # core only, and there is no runner-specific extension worth taking (the
  # RK3588 NPU/Mali path is not wired up — CPU inference, fleet-wide baseline
  # ISA), so the build matches the x64 leg: no native tuning at all.
  linux-arm64) EXTRA="-DGGML_NATIVE=OFF" ;;
esac

BUILD="$SRC/build-$TARGET"
# No embedded web UI. This app runs llama-server headless for speech
# recognition (src/main/qwen-asr.ts passes --no-webui) and never serves a page,
# so the UI is dead weight - and fetching it was the one build step that needs
# the network, which broke every desktop release and Linux package build:
# llama.cpp downloads the UI from a Hugging Face bucket under the version
# "b<LLAMA_BUILD_NUMBER>", that number is the commit count, and the shallow
# fetch above leaves exactly one commit, so it asked for "b1". There is no such
# UI, the script fell back to "latest", whose file list does not match what the
# pinned sources validate, and the build died with "UI: missing required
# asset(s)". With both options off there is no download and no npm run; the
# sources compile with an empty asset table. That also makes the pin
# irrelevant to the UI: SINGZ_LLAMA_REF may be a b<N> tag or a commit SHA and
# nothing here derives a UI version from it.
#
# A build tree that an earlier run provisioned (CI caches .engines-src) can
# still hold the downloaded dist/: the asset script embeds and validates
# whatever is there, so a tree left by a failed run would keep failing with the
# options off. Clear exactly what the UI step writes before configuring.
UI_BUILD="$BUILD/tools/ui"
rm -rf "$UI_BUILD/dist" "$UI_BUILD/ui-src" "$UI_BUILD/ui-gzip" \
  "$UI_BUILD/dist.tar.gz" "$UI_BUILD/dist.tar.gz.sha256" \
  "$UI_BUILD/.ui-stamp" "$UI_BUILD/.ui-embed.sha256"
# llama.cpp turns HTTPS on by default (LLAMA_OPENSSL, CMakeLists.txt:144) and
# links whatever OpenSSL it finds by absolute path — Homebrew's here. Useless
# for a server this app only ever reaches on 127.0.0.1, and fatal on a machine
# without that library: the assertion below caught exactly that binary.
# Turning the option off is what actually decides it. Ignoring the package
# manager's prefixes as well is belt and braces for everything else CMake
# might find there, and it is what the aligner's script does — but note the
# prefix list cannot be exhaustive (conda, nix and vcpkg are not in it), which
# is precisely why the option matters on win32, where no assertion runs.
IGNORE="/opt/homebrew;/usr/local;/opt/local"
# shellcheck disable=SC2086
cmake -S "$SRC" -B "$BUILD" -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_CURL=OFF \
  -DLLAMA_OPENSSL=OFF -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF \
  -DCMAKE_IGNORE_PREFIX_PATH="$IGNORE" -DCMAKE_IGNORE_PATH="$IGNORE" $EXTRA
cmake --build "$BUILD" --parallel "$JOBS" --config Release --target llama-server

BIN="$BUILD/bin/llama-server"
[ -f "$BIN" ] || BIN="$BUILD/bin/Release/llama-server.exe"

# BUILD_SHARED_LIBS=OFF above is the intention; this is the check. The sibling
# script shipped a machine-local engine while every flag looked right.
"$ROOT/scripts/assert-portable-binary.sh" "$TARGET" "$BIN" "$BUILD"
if [ "$(git -C "$SRC" rev-parse HEAD)" != "$COMMIT" ] ||
   [ -n "$(git -C "$SRC" status --porcelain --untracked-files=no)" ]; then
  echo "Third-party sources changed during the build; rerun it." >&2
  exit 1
fi
node "$ROOT/scripts/engine-artifact.cjs" publish "$ROOT" llama "$TARGET" "$REF" "$COMMIT" "$BIN" "$PRODUCER_HASH"
echo "vendored: $ROOT/vendor/$TARGET/llama-server$EXT"
