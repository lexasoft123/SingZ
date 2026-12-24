#!/bin/bash
# The core's host test suite: core_host_tests (every detector against
# synthesized audio, framing and stamps included), the libFLAC roundtrip, and
# the Beat This! postprocessor parity gate. Run by the Android canary on every
# mobile/** push and by hand after touching the core.
#   scripts/run-core-host-tests.sh
#
# A thin wrapper over the root CMakeLists.txt — the ONE definition
# of the host build, shared with build-analyze-host.sh, the vendor step and
# the Windows workflow (which runs these same two binaries through ctest on
# MSVC). The binaries are run directly rather than through ctest here so
# their full PASS listing stays in the canary's log, the way it always has.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
# Per-worktree builds retain matching relative paths for cross-tree cache hits.
BUILD="${SINGZ_CORE_BUILD_DIR:-$ROOT/build/native/host-tests}"
case "$BUILD" in
  "$ROOT"/*) ;;
  *) echo "Warning: external SINGZ_CORE_BUILD_DIR may prevent cross-worktree ccache hits: $BUILD" >&2 ;;
esac

cmake -S "$ROOT" -B "$BUILD"
# Four fixed edges is the measured ceiling for these ordinary CMake targets:
# never multiply by the machine's logical CPU count. The machine-wide lock
# prevents a sibling worktree from adding another compiler family beside it.
cmake --build "$BUILD" --target core_host_tests flac_roundtrip android_voice_monitor_tests --parallel 4

"$BUILD/core_host_tests"
# Run somewhere writable: the test writes and deletes two .flac files.
(cd "$BUILD" && ./flac_roundtrip)
(cd "$BUILD" && ctest -R '^android_voice_monitor_tests$' --output-on-failure)

# The Beat This! postprocessor against the shipped python runner's own answer.
# Stage 1 only here — the full replay needs a recording made with the models,
# which CI does not carry; the harness says so itself rather than printing a
# bare pass.
node "$ROOT/eval/mlgrid-parity.mjs"
