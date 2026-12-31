# Developing SingZ

[AGENTS.md](../AGENTS.md) is the canonical policy for agents, worktrees,
bootstrap, native build serialization, cache reuse, and commits. Both agents
consult applicable sections of [PROJECT-RULES.md](PROJECT-RULES.md) for
product/platform invariants. Load the runbooks below when the task needs them.
`CLAUDE.md` is only an `@AGENTS.md` entry point; the instructions below explain
the tooling.

Settings > Audio groups the native output device and microphone controls under
Audio route. Output choices persist a native UID; legacy browser sink IDs migrate
by an unambiguous device match; if no match is available, the saved browser ID
is retained for the next launch and the system default is used for this session
with a notice. The route status shows only telemetry reported by playback. The old
native-playback switch is ignored and no longer written; Web Audio fallback is
retained until ADR 0015 WP3.

## Setup

```bash
scripts/worktree-setup.sh --desktop-only  # installs deps + review hook, builds/verifies analyzer + capture addon
scripts/vendor-llama.sh        # llama-server, the lyrics recogniser — once per machine (needs cmake)
scripts/vendor-crispasr.sh     # crispasr, its word aligner — once per machine (needs cmake)
scripts/build-onnx-pack.sh     # splitter pack for win32-x64 / darwin-x64
npm run dev
```

The desktop capture *addon* is a stable Node-API module built explicitly for
the installed Electron version. The production app loads it only in the
**SingZ Audio** utility process. Main keeps the file allowlist and renderer IPC;
`audio-process.ts` forwards asynchronous controls to `audio-service.ts`, which
owns the existing playback/capture/relay service. Both helper entry and shared
main chunks are bundled under `out/main` and ship inside the app asar. Do not
copy only `out/main/index.js` when testing an overlay.

Build before driving the app. Automated runs set `SINGZ_MUTE=1` and
`SINGZ_NO_SYNC=1`; native cues and playback must remain muted too. The log's
`audio process ready` receipt names the helper PID and Electron main PID.
Confirm different PIDs and inspect the actual helper's addon mapping before
claiming isolation. Exercise repeated Chromium camera/helper launches during
playback, renderer reload, stop/unload, pending-prepare cancellation, and helper
crash. A successful mocked RPC test does not qualify hardware buffer sizes.

Renderer reload retains song/relay audio but releases private microphone
analysis. The replacement screen exposes top-bar Stop controls
for audio that remains active without a loaded song. Destroying the owning
webContents releases its native ownership; app quit tears down the helper. A helper crash or
control timeout fails closed and needs an app restart; status polls must not
spawn a replacement and replay stale commands. This implementation does not
keep audio alive across an Electron main restart; a separately supervised
system service would need a different lifecycle contract.

The helper performs the same artifact fingerprint, checksum, ABI and codec
validation as the former main-process loader. Do not point a worktree at a
neighbour's addon to bypass a source mismatch. The low-level `capture:verify`
probe below deliberately loads the addon directly as an ABI/native-contract
test; production process-isolation verification also needs the real app.

```bash
npm run capture:addon                    # current platform/architecture
npm run capture:addon -- darwin-arm64   # release inputs on macOS
npm run capture:addon -- darwin-x64
npm run capture:addon -- win32-x64      # on Windows
npm run capture:verify                  # load + compiled identity check
npm run dist                            # host package; builds/verifies addon
npm run dist -- --mac --x64             # cross-architecture package input
npm run dist -- --mac --universal       # builds arm64 + x64 capture inputs
npm run dist:mac:signed                 # the macOS build for other people: Developer ID signed + notarized
```

`npm run dist` on a Mac ends with an ad-hoc signature (`afterPack.cjs`) unless
it is handed credentials. **A macOS build that goes to a person is made with
`npm run dist:mac:signed`** (flags as for `dist`; default `--mac` plus the host
architecture): it pulls the credentials from the SOPS store, signs and
notarizes through a throwaway keychain, and fails unless `codesign`, `stapler`
and `spctl` confirm the result. It does not build the native engines — run
`scripts/vendor-llama.sh` and `scripts/vendor-crispasr.sh` for the target
first (and `scripts/vendor-analyze.sh` for a non-host architecture). See
[MACOS-SIGNING.md](MACOS-SIGNING.md).

The script downloads Electron headers into ignored `.engines-src/`, builds
with CMake under ignored `build/capture-<target>`, and publishes an immutable,
content-addressed runtime artifact under this checkout's ignored
`build/capture-runtime/<target>/<source-fingerprint>/<artifact-sha>/<generation>/`.
The artifact carries a source sidecar, raw SHA-256 sidecar and manifest. Mac
manifests also seal a signature-invariant canonical Mach-O digest: signatures
are removed on a private copy, only codesign-owned `__LINKEDIT` virtual size is
normalized, and meaningful thin/fat slices are hashed by CPU identity;
`current.json` selects that exact immutable generation. A corrupt generation is
never overwritten (especially important for a loaded Windows DLL): rebuilding
publishes a fresh path, validates its Mach-O/PE architecture, then moves the
selector. The builder fingerprints the source tree again after CMake and before
selector publication, aborting if an edit raced the build. Capture never
publishes into `vendor/`: that directory contains a local analyzer and validated
third-party artifacts, while `build/` holds this checkout's capture products.
The app independently fingerprints this checkout's native inputs and only
resolves the matching immutable path, so another worktree cannot redirect it.

Each build also prepares a coherent per-worktree packaging snapshot under
`build/capture-package/<target>/`. `electron-builder` copies that snapshot
outside the asar beside the engines, including its manifest and both sidecars.
The `dist.cjs` wrapper interprets builder platform/architecture flags, builds
every requested capture target, verifies every checksum/manifest, load-smokes
the host architecture inside Electron, then forwards the original flags. This
is why release workflows call `npm run dist -- ...`, not electron-builder
directly. Input/config/prepackaged overrides and ambiguous combined or valued
target flags are rejected because they could make electron-builder package a
different project, extraResources set or architecture than the addon wrapper
verified. Cross-architecture Mac builds are supported; cross-OS builds are
rejected until the project has a real toolchain (`--win` runs on Windows and
`--mac` on macOS). A local universal package also needs the pre-existing engines
(`singz-analyze`, and `llama-server`/`crispasr` for lyrics) for both Mac
architectures; the release workflow prepares those before
calling the wrapper. The wrapper lipos both capture slices first and gives each
temporary app the same addon and identity evidence; ad-hoc signing is deferred
until electron-builder has merged the final universal bundle. A plain
system-Node load is not the ABI gate.

macOS signing rewrites the nested addon's Mach-O signature bytes after the
package snapshot's SHA-256 was written. Development, environment overrides,
Windows and every pre-package snapshot therefore require exact raw SHA-256.
Only the default addon inside a packaged macOS app may differ: its sidecars
must still exactly match the validated manifest, `codesign --verify --strict`
must accept the transformed Mach-O, its canonical digest must equal the sealed
manifest digest, and the loaded addon's compiled Electron and source identity
must match the manifest. A new self-consistent ad-hoc signature is therefore
not evidence for changed code. The package E2E deliberately
removes and recreates the nested signature, reseals the app, proves the raw
bytes changed, and load-smokes that narrow path; it then changes a compiled
source-stamp byte, re-signs again, and proves canonical verification rejects it
before native code loads.

Package snapshots have one writer per checkout. This is the same repository
rule that requires parallel sessions to use separate worktrees; the publisher
does not add a stale lock. It validates a per-process staging directory, moves
the last good snapshot aside, and restores it if installation fails. Old
runtime generations are pruned only after a seven-day grace while retaining
the eight newest; `current.json` is never removed, macOS mappings reported by
`lsof` are skipped, and Windows skips all generations while `tasklist` reports
any loaded capture addon. Abandoned staging/backup directories are pruned
best-effort.

Any metadata, checksum, or `require()` failure happens before a native binding
is returned and may be retried after rebuilding. Only a successfully returned
binding whose compiled Electron/source identity is wrong is cached and requires
a restart. The loader reads the selected addon once, stages those exact bytes
under a cryptographically random process-private temporary `.node` path, and
hashes, code-signature/canonical-checks and `require()`s that one stable path.
A selector/source replacement after the read therefore cannot change executed
bytes, and every retry gets a new require-cache identity. Pre-load validation
or `require()` failure removes the private attempt; once native loading returns,
the path is retained (even if compiled identity is then refused) for the
process lifetime because Windows may keep the DLL mapped. Bounded stale cleanup
removes only old, strictly named, same-owner directories whose recorded PID is
confirmed dead; every live PID (including another worktree's SingZ) is preserved.
**Stale addon refuses to start.** Native playback is the only desktop path
(ADR 0015), so at startup (`src/main/addon-startup-gate.ts`, wired in
`src/main/index.ts` before any window or IPC) main checks the selected addon's
manifest against this checkout. A provenance mismatch ("older or different
checkout") or, in an unpackaged run, missing `current.json` metadata logs the
reason, shows one error box with `npm run capture:addon -- <platform>-<arch>`
and both fingerprints, and exits 1 before any window exists. With
`SINGZ_E2E_HIDDEN` set there is no dialog: the reason goes to stderr and the
exit code is 1. A packaged build treats the same failures as a corrupt install
(reinstall message). Only two causes gate: the fingerprint mismatch and a
manifest that is absent (ENOENT) or not JSON. Every other error, including I/O
errors during the source-fingerprint walk (retried once), a missing binary, ABI
and unsupported platform, is not gated and keeps the lazy-load behaviour. The
fingerprint is computed once and passed to the audio process (only the
unpackaged audio process honours it, and only a 40-hex value; main always
walks the tree itself). It is cached for main's lifetime, so a rebuild after
startup shows as a mismatch on audio-process respawn (conservative). `SINGZ_ALLOW_STALE_ADDON=1` opts out for tooling
that deliberately loads a stale addon; it is ignored when `app.isPackaged`.
Check: `node tests/e2e/mac/stale-addon-gate-e2e.cjs` (scratch manifest, needs
a built `out/`).

`SINGZ_CAPTURE_ADDON=/absolute/file.node` overrides the selected path
for diagnostics only; it does not bypass identity checks. The file must match
this checkout (in development) and carry its own matching
`singz-capture.manifest.json`, `.source-hash` and `.sha256` files beside the
override. On Windows,
Electron's `node.lib` still names `node.exe`, so the CMake target must retain its
delay-load hook and `/DELAYLOAD:node.exe`; a hard `node.exe` PE dependency loads
in Node but fails before module initialization in `electron.exe`.

### Waveform measurements

Desktop native waveform measurements are cached locally under `userData`. The
cache stores full-resolution, unnormalized peaks, the seek-bar envelope, RMS
and source duration/format metadata. It is advisory data, separate from
`project.json` and Drive sync; cache failures must preserve the normal native
measurement and legacy decode fallback paths.

A hit requires the current source-file identity, measurement algorithm/schema
version and every peak-policy parameter to match. Source identity includes
canonical path and high-resolution size, inode/device, mtime and ctime data;
replacing a stem or restoring its mtime must not reuse stale statistics. The
entry is checksummed, shape-validated and bounded before use. Bump the cache
version when measurement semantics change. Recheck source identity after
asynchronous work and discard superseded requests before publication.

Cache lookup stays after the IPC file allowlist and codec checks. Never let a
cache hit grant access to an unregistered path. Persist through atomic writes,
keep the disk budget bounded and prune only owned cache files. Reopening after
an app restart must use the persisted data, not merely a process-local memo.
This cache avoids repeated waveform scans; it does not cache the native
playback graph or change the streaming preference.

The small per-lane RMS96 envelope also lives in `project.json` for phone reuse.
`src/shared/waveform-envelope-cache.ts` owns its version, policy, 96-bucket shape
and 16-lane bound. Change the policy/version when envelope semantics change;
legacy unstamped records mean only the original v1 algorithm. Both writers prune
removed, stale and malformed lanes and resolve custom IDs through
`settings.custom[].file`, rather than deriving filenames from labels or IDs.

Mobile also keeps up to 64 validated RMS96 envelopes in the durable app-private
`singz.waveforms.rms96.v1` preference, bounded to 256 KiB and keyed by the actual
audio MD5. This survives process restarts for read-only picked folders and Drive
projects. Only a project explicitly owned by the phone may receive a
`project.json` waveform update; never write a same-named Documents shadow for an
external source. App-private writes are serialized and discard superseded loads.

A streamed prepare passes validated envelopes into the native session before
analysis starts, so a cache hit avoids opening a background analysis reader.
Desktop seeds come only from main's verified measurement cache, after path/codec
authorization; renderer-supplied seeds are refused. Mobile seeds require the
fresh MD5 of the materialized file, not merely the hash in the document. Folder
copies compare source and destination contents even when size and mtime match.
Mobile download currency and waveform identity share a bounded 128-entry process
memo. Its key includes canonical path, device/inode, size, and nanosecond mtime
and ctime; a restored mtime alone cannot preserve an entry. Hashes come from one
opened descriptor with stamps checked before/after the read and against the live
path. Authorization is rechecked after canonicalization and on the opened target.
Read errors, short reads and concurrent replacement fail closed. Old persisted
size/mtime-only MD5 records are not identity evidence. Opaque folder-provider
sources still receive a fresh content comparison; validated destinations reuse
the same identity instead of being hashed again for waveform seeding.

Catalog loading coalesces visual progress at 100 ms. Every diagnostic step and
awaited durable breadcrumb is still recorded; fast file callbacks must not pay
for a complete catalog render per step. Completion, cancellation and a newer
load discard pending visual updates before they can restore a stale spinner.

The playback log's presentation counter is a sampled, latency-adjusted frame
estimate. It does not detect PCM energy or establish the instant sound began;
status polling and bridge scheduling delay its observation. Report its sampling
scope and graph/route latency rather than calling it a first audible callback.

The native in-memory envelope map is bounded to 64 content-bound identities;
path-only identities never reuse measurements. Missing or rejected lanes still
measure progressively. Short custom lanes are padded with silence in the mixed
seek-bar timeline, while their stored envelope remains relative to their source.

Focused checks: desktop `lane-measure-cache`, `desktop-waveform-seed` and
`project-waveforms` Vitest suites; mobile `waveform-cache`, `waveform-store`, `waveform-writer`,
`waveform-mix` and `native-playback-b2` Jest suites; the Swift folder runner at
`mobile/__tests__/test-swift-folder-materialization.sh`; Android folder/schema
unit tests; and native playback/streaming feeder tests in all sanitizer presets.
The real addon smoke includes valid and mismatched seed controls. Rebuild and
install mobile binaries after bridge/core changes before claiming runtime reuse.

### Native compiler caches

`ccache` is optional and shared per user; build outputs remain worktree-local.
The root CMake build, including direct presets, finds it automatically through
`cmake/SingZCompilerCache.cmake`. An explicitly configured different launcher
is preserved. Use `-DSINGZ_COMPILER_CACHE=OFF` to disable this integration.

Host producers now keep CMake state under `build/native/analyze-host`,
`build/native/host-tests`, and `build/native/analyze-vendor-<target>`. Matching
relative source/build layouts are necessary for cross-worktree hits: an external
`SINGZ_CORE_BUILD_DIR` is still supported but warns that reuse may be lost.
Temporary build directories outside the checkout did not reliably share objects,
even with `base_dir` and `hash_dir=false`. Fastlane and `npm run ios` likewise
use local `build/native/ios-derived`, and iOS canary products/intermediates stay
under the checkout. For direct Xcode GUI builds, select a DerivedData location
inside this checkout to get the same path normalization; the GUI's global
path-specific default can reduce cross-worktree compiler hits.

The common `scripts/ccache-launcher.sh` / `.ps1` carry these settings with every
host/Android compile rather than changing machine configuration:

| Setting | Purpose |
|---|---|
| `CCACHE_BASEDIR=<checkout root>` | Normalize absolute inputs under this checkout |
| `CCACHE_NOHASHDIR=1` | Permit identical debug compilations in sibling checkouts |
| `CCACHE_COMPILERCHECK=content` | Survive compiler re-extraction/restamping |
| `CCACHE_SLOPPINESS=pch_defines,time_macros` plus caller options | Cache the PCH generators/consumers used by native dependencies |

PCH support also requires Clang's `-fno-pch-timestamp`; the React Native native
dependencies already provide it. The PCH opt-in relaxes time-macro/define
checking, so avoid build-time macros in cached native code. Reused debug objects
can refer to the first checkout's source paths; disable reuse when debugging
source-diverged trees. Compiler/ABI/SDK/flags/input differences still select
different cache entries.

Xcode's React Native wrappers read their own `ccache.conf`. Mobile postinstall
adds the same root/hash/compiler settings while preserving RN's PCH/module
options. It embeds the discovered ccache executable in the generated compiler
wrappers because Xcode may omit `CCACHE_BINARY` from compiler environments.
Objective-C and prefix/PCH invocations keep their module-cache path absolute and
hashed, preventing Clang from mixing absolute and relative references to one PCM.
That module/PCH identity remains local; ordinary C++ retains cross-worktree
normalization. Explicit `CCACHE_DIR` and `CCACHE_MAXSIZE` are baked into that generated
configuration so GUI builds use the requested store/cap too. Missing expected
RN configuration or malformed overrides fail rather than silently disabling reuse.
Ccache covers Clang compilation, not Swift or linking. Current prebuilt React
Native disables Swift explicit modules, so we do not force the incompatible
Swift compilation-cache mode; Xcode incremental state remains local and whole
native-archive reuse covers unchanged Swift builds.

### Android task, configuration, and bundle caches

`org.gradle.caching=true` enables shared eligible task outputs under Gradle User
Home, in addition to existing dependency/transformation caches.
`org.gradle.configuration-cache=true` enables checkout-local graph reuse with
strict incompatibility checking. Postinstall's `patch-gradle-cache.cjs` replaces
the pinned Skia/audio-api configuration-time external commands with tracked
`providers.exec` calls; unknown upstream shapes fail before partial patching.
Runtime selection depends on the cached native-library restore task, so a fresh
`npm ci` cannot run verification before its compatibility libraries exist.
The ORT SDK extraction task has explicit cacheable inputs/outputs and avoids
execution-time Project capture. Repeat the same task graph to observe
`Configuration cache entry reused`; removing only generated ORT output should
restore `:app:extractOrtSdk FROM-CACHE`.

Every Android CMake dependency uses one common env-carrying compiler launcher,
including direct Gradle builds. One Gradle worker serializes native tasks, while
Ninja's compile/link pool respects the existing process ceiling. Worktree-local
`.gradle`, `.cxx`, Java/Kotlin incremental files and APK/AAB outputs are never
shared by symlink. Both shipping ABIs retain distinct correct compiler objects.

Android release bundling now uses `bundle-android-incremental.cjs`, which
preserves Metro transforms instead of resetting them each time a bundle task
runs. `SINGZ_METRO_RESET_CACHE=1` requests the original reset explicitly. Arguments,
environment and failures still pass through to React Native's official CLI.
Metro uses its stable async-runtime module identifier rather than React Native's
checkout-absolute default, so identical transforms also share keys across worktrees;
dynamic imports still resolve the runtime from the consuming checkout.
iOS native-archive refresh likewise rebundles fresh JS/Hermes output without a
forced Metro reset.

### Dependency downloads and hosted caches

`node scripts/restore-audio-api-prebuilts.cjs ios|android` caches upstream ZIPs
across fresh worktrees and `npm ci`. The key binds URL/release tag, npm version,
and upstream download-script content; receipts verify the ZIP checksum on reuse.
Only complete, tested archives with safe paths/symlinks are installed, through
local staging. Upstream `__MACOSX` metadata is discarded. Extracted libraries
remain local, and an existing product-selected real directory is preserved.
Bootstrap and mobile CI call the same helper before pod/native integration.
Postinstall patches the pinned Android download task and iOS pod prepare command
to call it too; direct Gradle/CocoaPods builds cannot bypass the shared store.
Both patches reject unknown upstream shapes rather than silently falling back.
Use `SINGZ_AUDIO_API_CACHE` to override its per-user download store.

The shared `.github/actions/mobile-build-cache` action installs ccache and
restores compiler objects, audio-library downloads, Android Gradle dependencies
and task outputs, CocoaPods/React Native tarballs, and Metro transforms. Metro
uses `SINGZ_METRO_CACHE_DIR` so runner temporary-directory changes do not discard
its store. Full DerivedData and serialized configuration graphs stay job-local.

Mutable stores use immutable run/attempt keys, with compatible restore prefixes
separated by runner architecture, toolchain, dependencies, and source/recipe
generation. This lets reruns accumulate compiler and task outputs rather than
freeze an early partial snapshot. Pinned download stores retain exact keys and
are saved only after dependency setup and cache preflight succeed. The separate
`save-mobile-build-cache` action runs even after a later build/upload failure.
Signed archives are saved only when completed entries pass receipt, executable
checksum, and deep signature validation; leases and staging state are excluded.
Compiler objects are capped at 1200 MB; CI archives retain two entries / 1 GiB /
14 days.

GitHub caches are ref-scoped: a fresh tag can read default-branch caches, but
cannot read the preceding tag's cache. Main pushes therefore run iOS
`cache_warm`: readonly signing plus an App Store archive, with no upload or
submission. The iOS native canary also runs on main and pull requests; PR caches
remain isolated from trusted release jobs. Android's existing main canary and
scheduled release build seed its stores.

`scripts/ci-build-cache.cjs begin/report` checks active compiler configuration
without changing it, records counter deltas without resets, and uploads JSON
and Markdown evidence. Successful native builds must show cacheable compiler
hits/misses, verified iOS archive reuse, or cached/up-to-date Android native
tasks. Cold misses are valid; silent cache bypass fails the job. Android also
runs `scripts/ci-android-cache-smoke.cjs`: it deletes only checkout-local ORT
extraction output, then requires `FROM-CACHE` restoration and reuse of the exact
configuration graph. One additional graph run is allowed for React Native's
generated checksum to settle. All native producers retain the shared build lock.

Before archive fingerprinting, Fastlane runs React Native's installed dependency
selector phases in Release mode. This prevents Debug-to-Release framework
replacement during the archive from changing the key and suppressing publication.
The same preparation runs before a cache lookup in another worktree.

The iOS archive fingerprint excludes generated Android dependency build state
and Android/macOS-only audio downloads. iOS headers, frameworks, static libraries,
and shared native sources remain inputs, so Android work in a sibling checkout
does not prevent reuse of an otherwise identical iOS archive. Unused local Podspec
metadata left by an interrupted install is ignored only when the installed
Pods manifest proves that the Pod is absent; unknown manifests retain all inputs.

Local native archives default to eight entries / 4 GiB / 30 days. Override with
`SINGZ_IOS_NATIVE_CACHE_MAX_ENTRIES`, `SINGZ_IOS_NATIVE_CACHE_MAX_BYTES`, and
`SINGZ_IOS_NATIVE_CACHE_MAX_AGE_DAYS`; comma-separated 64-hex fingerprints in
`SINGZ_IOS_NATIVE_CACHE_PINNED` are protected. Pruning only recognizes owned
fingerprint directories with matching receipts. Reader leases protect a cache
hit while copying it locally; current/pinned/active entries can temporarily
exceed the limits. Existing caches are pruned only after a successful publication.

To test real cross-checkout compiler hits without touching shared cache counters:

```bash
SINGZ_TEST_COMPILER_CACHE=1 node scripts/with-native-build-lock.mjs --owner cache-probe -- node --test tests/tooling/compiler-cache.test.cjs
```

The probe builds tiny Debug and Release fixtures under an isolated cache, checks
second-checkout hits, and verifies a source edit misses. CI runs it explicitly;
ordinary tooling tests skip the native probes unless requested.

### Target-executed mobile codec proof

The full custom-track codec promise is not certified by inspecting FFmpeg's
configure string. Each mobile target executes the committed twelve-file corpus
through the packaged zcore descriptor decoder, then hashes the actual loaded
runtime, target binary, fixture bytes, selection receipt and exact normalized
case output. Canonical inputs and expectations live in
`tests/fixtures/codecs/{data,target-contract.json,target/}`. A normal app build
contains neither the proof runner nor its fixtures.

This is a serialized native gate. Before either command sequence, ensure no
other native build is running; while it runs, sample
`ps wuax | grep '[c]lang' | wc -l` and stop immediately above eight. Android's
single Gradle worker and iOS `-jobs 4` retain the shared ccache policy described
above.

For one Android ABI, stage the configuration-only pack only into the explicit
proof build, run just the proof instrumentation, and pull its target-written
evidence:

```bash
cd mobile/android
./gradlew --no-daemon --max-workers 1 \
  -Dorg.gradle.java.home=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home \
  -PreactNativeArchitectures=arm64-v8a -PsingzCodecTargetProof=true \
  -Pandroid.testInstrumentationRunnerArguments.class=com.singzplayer.CodecTargetProofInstrumentedTest \
  :app:connectedDebugAndroidTest
cd ../..
node mobile/scripts/pull-codec-target-proof-android.mjs \
  --serial emulator-5554 --target android-arm64-v8a \
  --output build/codec-proof/android-arm64-v8a.raw.json
node scripts/create-target-codec-proof-receipt.mjs \
  --target android-arm64-v8a \
  --evidence build/codec-proof/android-arm64-v8a.raw.json \
  --output build/codec-proof/android-arm64-v8a.receipt.json
```

The proof Gradle task itself exports `SINGZ_CODEC_TARGET_PROOF=1` and invokes
the selector/verifier with `--proof-staging --require-android-set <ABI>`. It
requires exactly one configured ABI and refuses any task graph containing a
Release task.

Use the actual serial and matching ABI; repeat per ABI. As with every emulator
driver, confirm the installed package is debuggable and its APK matches this
tree before interpreting the result. Never install that debug APK over the
user's same-application-id phone.

For iOS, first compose the three verified slice packs into real dynamic
framework XCFrameworks. Each `libav*` framework owns an
`@rpath/libav*.framework/libav*` install name and framework-form dependencies;
raw-dylib XCFrameworks are invalid here because CocoaPods cannot embed them in
SingZ's otherwise-static React Native/Fabric/SingzCore/ORT Pods graph. The
composer verifies the device and universal-simulator architectures, platform
load commands, install names, dependency closure, headers and modules before
publishing the immutable pack. Do not set `USE_FRAMEWORKS`: ONNX Runtime is a
static XCFramework and target-wide dynamic Pods are not a coherent graph.

Materialize the canonical proof sources/resources before the opt-in Pod
install, select the XCFramework only in proof-staging mode, then build one
exact simulator/device target:

```bash
SINGZ_CODEC_TARGET_PROOF=1 node scripts/compose-ffmpeg-ios-xcframeworks.mjs \
  --proof-staging
node mobile/scripts/prepare-codec-target-proof.mjs
SINGZ_CODEC_TARGET_PROOF=1 node mobile/scripts/select-ffmpeg-codec-runtime.mjs \
  --proof-staging --require-ios
cd mobile/ios
LANG=en_US.UTF-8 SINGZ_CODEC_TARGET_PROOF=1 pod install
xcodebuild -workspace SingZPlayer.xcworkspace -scheme SingZPlayer \
  -configuration Debug -destination 'id=<SIMULATOR-OR-DEVICE-UDID>' \
  -jobs 4 build
cd ../..
DEVICE_NAME='<exact Metro deviceName>' METRO_PORT=8081 \
  node mobile/tests/codec-target-ios.cjs \
  build/codec-proof/ios-arm64.raw.json
node scripts/create-target-codec-proof-receipt.mjs \
  --target ios-arm64 \
  --evidence build/codec-proof/ios-arm64.raw.json \
  --output build/codec-proof/ios-arm64.receipt.json
```

Use `ios-simulator-arm64` or `ios-simulator-x64` for simulator evidence. The
driver requires an exact `DEVICE_NAME` (or `SIM_UDID`) and refuses Metro's
first arbitrary target. Device installation/signing remains a separate step;
the receipt creator will reject evidence whose architecture/target disagree.

`--proof-staging` is accepted only with `SINGZ_CODEC_TARGET_PROOF=1` and writes
a selection receipt marked `target-proof-staging`; ordinary/release verification
must reject that receipt. Only the promoted format-2 receipt can satisfy the
pack/XCFramework `--require-full` gate. That promotion preserves the manifest
that was actually executed, avoiding a circular hash when the receipt is
attached to the final immutable pack.

**The extended codecs are opt-in, and an ordinary build is the base decoder.**
Every consumer of the packs — `mobile/scripts/select-ffmpeg-codec-runtime.mjs`
and its verifier (run by the Android `preBuild` tasks and the iOS Podfile),
the Android CMake, the `SingzCore` podspec and `scripts/build-capture-addon.cjs`
— reads `SINGZ_FFMPEG_CODECS`:

- `auto` (the default, and what CI runs with no pack at all): a target's pack
  is selected and linked only when it carries full target fixture evidence.
  Otherwise RNAudioAPI keeps its own compatibility `libav*`, zcore compiles
  without `SINGZ_ZCORE_FFMPEG`, and the native session reports the base
  `wav-flac-v1` capability, which both the desktop renderer and the phone
  facade already accept: WAV/FLAC lanes play natively and other custom-track
  codecs stay on the legacy engine. A configuration-only pack is never linked,
  so the capability a build claims is exactly what was decoded on that target.
  On Android the selection is all-or-nothing across the shipping ABI set — one
  APK carries one codec capability.
- `required`: the pre-existing fail-closed behaviour, for a release lane that
  must ship the full matrix; a missing or unproven pack stops the build.
- `off`: never select a pack, even a proven one.

The first selection on a fresh dependency moves RNAudioAPI's original bytes to
`node_modules/react-native-audio-api/.singz-compatibility-runtime/`, and a
later run that selects nothing restores them and drops the receipt, so
switching a machine between proven and base builds needs no network. A
dependency that was replaced before that copy existed (a proof-staging install
from before this rule) cannot be restored offline; the selector says so and
points at `scripts/worktree-setup.sh`, which restores verified prebuilts from
the shared download cache (fetching only on a cold/corrupt entry). The Gradle `-PsingzCodecTargetProof=true` harness and
`SINGZ_CODEC_TARGET_PROOF=1 pod install` are `required`-strict regardless of
the variable: the proof has to execute the staged pack it is proving.

A system `demucs` (pipx) is the easiest dev splitter — the app auto-prefers
it and no pack is needed. Otherwise build/install the pack for your platform:
`scripts/build-gpu-pack.sh` (Apple Silicon torch/MPS) or
`scripts/build-onnx-pack.sh darwin-x64|win32-x64` (~10 min cold each; both
embed the htdemucs_6s model and stamp `python/pack.json` with the format
version the app requires).

## Worktrees

Use one worktree per independent feature/session. Bounded agents implementing
one feature can share its checkout with disjoint file ownership; only the
coordinator stages and commits. Give each worker its own scratch/build paths.
Reuse an existing task worktree when suitable. For a new Codex feature:

```bash
git worktree add ../SingZ-feature -b codex/feature main
```

Run bootstrap inside the new checkout:

```bash
scripts/worktree-setup.sh                 # desktop + mobile; iOS Pods on macOS
scripts/worktree-setup.sh --desktop-only  # skip mobile deps and Pods
```

Bootstrap validates its mode and required tools before changing dependencies.
On macOS, full mobile setup requires CocoaPods; it fails with an actionable
message if `pod` is missing. Other hosts skip iOS downloads and integration.
It installs the
Git review hook, links machine-local OAuth/Android configuration when available,
and runs `npm ci` in the selected roots. Dependency directories, generated
sources, Pods, Gradle state and native build products remain checkout-local.
An app-local workspace setup command can invoke this same script; there is no
second bootstrap implementation and no assumption that creating a worktree
provisions it automatically.

Setup downloads Electron's binary, which `npm ci` leaves out since Electron 42
(`npm run dev` and `preview` fetch it too, via `install-electron`); macOS mobile
setup restores **all three** audio-api prebuilt directories before pod install,
compares `mobile/ios/SingzCore/core` against top-level `zcore`, and checks the
Pods manifest against `Podfile.lock`. It builds the host analyzer and verifies
the executable's embedded fingerprint before reporting readiness. Output names
what was actually provisioned; optional lyrics engines, splitter packs, and the
capture addon need their own producers when used.

After completing native tests, the capture producer can reuse that checkout's
configured CMake build with `SINGZ_CAPTURE_BUILD_DIR=build/native/<name>`.
The directory must be a real local directory under `build/`, with a regular cache
naming this exact checkout; escapes and shared links are rejected. The producer
applies its own configuration and verifies
immutable output identity. Finish CTest first because addon configuration changes
the enabled targets in the reused build. This avoids recompiling the same core
under ARM64 emulation without sharing build state across checkouts.


`vendor/` is a real local directory, never a whole-directory shared symlink.
The analyzer is always local. Bootstrap copies only llama/CrispASR artifacts
whose receipt matches the current producer scripts, requested revision, target,
and binary checksum; missing or stale receipts remove old shared links.
Validated binaries and receipts are copied locally so a later main-checkout
rebuild cannot change this worktree's engine revision. Unknown artifacts and
splitter packs are not shared without a validator.
Engine producers detach shared destinations before publishing local output.
Receipts bind raw binary bytes. Old receiptless caches rebuild once; signed
published engines may differ from their pre-signing receipts. Release recovery
with `reuse_lyrics_from` requires a matching receipt and fails explicitly when
it cannot validate one, rather than silently rebuilding or blessing new bytes.
Clear that input to build from the pinned sources in that case.
Capture publishes immutable generations to local `build/capture-runtime/` and
packaging snapshots to `build/capture-package/`; bootstrap builds the
host addon (skip with `SINGZ_SETUP_SKIP_ADDON=1`; rebuild with `npm run capture:addon`).
On macOS it also adds Homebrew/nvm/fnm paths when node/npm/cmake are missing from PATH.

### Persistent Box audio diagnostics

The developer console can read `await window.singz.box.diagnostics()`. With the
persistent audio host, `value.audio.diagnostics` includes the song history,
physical routing endpoints, output timestamp servo, and diagnostic capture
receipt. Endpoint `audioDiagnostics` reports selected rate, base period and phase
error, input/output block RMS, an approximate high-band RMS, actual resampler path
counts and coefficient-table construction counts. Histories also report their
published frame end, requested frame range, read-minus-write distance, and
unpublished/expired/racing/absent sample lookups. Counters are decimal strings;
coefficient-table construction counts are process-global, not per endpoint.

Energy snapshots marked unavailable have no published block yet or collided with
a telemetry publication; they are not measured silence. High-band RMS uses a block-local two-pole Butterworth
high-pass at 8 kHz, excluding the first 16 frames, so compare the same material and
block profile rather than treating it as a brick-wall spectral measurement. The
routing safety limiter is a memoryless hard clipper; `minimumSampleGain` describes
its latest block, not a persistent release envelope.

For an explicitly requested local diagnostic recording, use an explicit input UID
and zero-based physical channel:

```js
await window.singz.box.captureTap({ seconds: 10, input: { uid: 'DEVICE_UID', channel: 0 } })
```

The persistent host records at most 30 seconds of stereo output immediately
before ALSA and the original selected physical capture channel. Both callback
writers copy into preallocated bounded storage; an ordinary worker writes
lossless float WAVs afterwards. The result names the files under the private
`audio-diagnostics/capture-*` directory in the app data directory, with frame
counts, first timestamps and discontinuity counts. The two files have independent
first timestamps; do not assume their first samples are simultaneous. Destinations
are generated by the host, existing files are never overwritten, and PCM never
crosses the renderer or Box control RPC. Recording is a mutation; telemetry and
capture-status polling remain observation-only in the protected-host recorder.
The Box response omits estimated-servo fields when hardware-certified timing
bypasses that estimator.

Portable, hardware-free regression commands (after desktop bootstrap):

```sh
node scripts/with-native-build-lock.mjs --owner box-diagnostics -- cmake -S . -B build/native/box-diagnostics -DSINGZ_BOX_LOOPZ_ROUTING=ON -DCMAKE_BUILD_TYPE=Release
node scripts/with-native-build-lock.mjs --owner box-diagnostics -- cmake --build build/native/box-diagnostics --parallel 4
ctest --test-dir build/native/box-diagnostics --output-on-failure -R 'audio_uptime|diagnostic_capture|audio_.*accumulation|box_estimated_output_timeline'
build/native/box-diagnostics/audio_accumulation_probe 48
build/native/box-diagnostics/audio_history_accumulation_probe 48 50
build/native/box-diagnostics/audio_energy_benchmark 48000
```

The first long probe advances every timestamp-servo callback and tagged-ring
publication, rendering analytic tone checkpoints. The second advances every real
stereo `AudioHistory` sample publication, including atomic frame tags and the
clock/rate estimator, for the full simulated duration, and measures real stereo
resampler checkpoints. Both are silent; their ordinary CTest smoke runs use short
durations. These checks do not certify a physical USB device or its timestamp
trace.

### Native build lock (removed)

The shared native build lock was removed so builds in different worktrees never
wait on each other; `scripts/with-native-build-lock.mjs` remains only as a
pass-through. Each build keeps its own compile-edge limit (four for ordinary
core/engine producers; capture and codec producers are stricter).

### Review in Claude Code and Codex

Bootstrap runs `node scripts/install-git-hooks.cjs`, which installs
`core.hooksPath=.githooks` and refuses to overwrite an unrelated configuration
or existing active Git hooks. Installation can also be run separately without
installing application dependencies. The relative hook path resolves inside
the active worktree; every participating checkout must contain the hooks.

Before committing, stage the intended files and delegate an independent staged
diff review using `.claude/agents/code-reviewer.md` in that same checkout. On a
safe verdict the reviewer writes the staged tree hash to the worktree's
`singz-reviewed` marker under its Git directory. The Git pre-commit and
prepare-commit-msg hooks compare that marker against the actual commit index, including alternate indexes used by
partial commits. Changed staging requires another review. Continuations are
checked too; `--no-verify` does not skip the prepare-commit-msg guard. Claude's tool hook
adds earlier feedback, but Git provides the common gate for both clients.
These are workflow guards, not a security boundary; bypassing them requires
explicit user authorization under AGENTS.md.

Dependency-free tooling regressions run with `npm run test:tooling`; `npm test`
also runs them before Vitest, so the checks do not depend on remembering a
separate command. Fixtures exercise sibling worktrees, different temp roots,
review markers, corrupt/stale engine receipts, and bootstrap failure modes.

It used to link the whole directory, and that is how a sibling worktree's
core reached the main checkout during the v0.19.0 cut: `vendor-analyze.sh`
run in a worktree wrote *through* the symlink into main's slot, and the
desktop spawned that branch's binary — live-input adapter included — for
hours, with `audio-devices-e2e.cjs` exercising the very path it had changed.
Nothing shipped wrong; it was found by hand, days later, because the other
session mentioned the rebuild in passing. When this was written, nine
worktrees on the machine held nine different states of the native core behind
one shared binary that matched none of them.

The safety net for what the mirror cannot reach — a packaged app, an
`$SINGZ_ANALYZE` override, a hand-copied file — is
[Which core am I running?](#which-core-am-i-running) below.

The two configuration links remain symlinks, while engine snapshots are real
files. A historical committed `vendor` symlink once merged into main and
clobbered the real `vendor/` on checkout —
`.gitignore`'s old `vendor/` pattern only matched the directory form, and
worktrees branched before that fix still carry the old pattern. (A mirrored
`vendor/` is matched by both spellings, so it is if anything safer than the
link it replaced.) The script therefore also
registers its link names in the shared `.git/info/exclude` (covers every
worktree, any checkout vintage) and aborts if a provisioned path is not
ignored.

`pod install` in a worktree used to rewrite the tracked
`mobile/ios/Podfile.lock` every time — hermes-engine's evaluated podspec
bakes an absolute `HERMES_CLI_PATH` into the file the spec checksum is taken
over, so every checkout fingerprinted an unchanged hermes differently. The
Podfile's `singz_relativize_hermes_cli_path` rewrites it to a
`$(PODS_ROOT)`-relative form, and two checkouts now produce a byte-identical
podspec and the same checksum. **A lockfile that still comes back modified
is news** — read the diff rather than reverting it, and never `git restore`
one that Xcode has a `Pods/Manifest.lock` for: that desyncs the pair and the
next build fails at "[CP] Check Pods Manifest.lock" (re-sync with
`cp Pods/Manifest.lock Podfile.lock`). Note that a Debug simulator build
never exercises `HERMES_CLI_PATH` — react-native-xcode.sh exits before it —
so validating a change to that path needs `FORCE_BUNDLING=1` or Release.

## Which core am I running?

`scripts/analyze-source-hash.sh` is the one definition of "which sources a
`singz-analyze` was built from": a fingerprint over every file under
`zcore`, `zdsp`, `third_party/native`, `tools/native` and `cmake`, plus the
root `CMakeLists.txt`, `vendor-analyze.sh` and the hash script itself.
`vendor-analyze.sh` writes it to a `.source-hash` sidecar **and compiles it
into the binary** (`-DSINGZ_SOURCE_HASH`, a generated TU in the build tree),
so the executable answers for itself:

```bash
vendor/darwin-arm64/singz-analyze build-info
```
```json
{"version":1,"sourceHash":"c4dccf49…","pitchDetectVersion":2,"keyDetectVersion":2,"beatDetectVersion":23}
```

At the first `resolveAnalyze()` of a session, `src/main/analyze-provenance.ts`
asks the binary that question, recomputes the tree's own answer, and logs the
comparison. **It only ever logs — it never refuses to run.** A dev machine
legitimately runs a binary built moments ago, and a splitter that stopped
working because a stamp file was missing would be a worse bug than the one
being caught.

| what it finds | level |
|---|---|
| binary's sources == this tree | info — one line naming the hash and the three detector stamps |
| binary's sources != this tree | **error** — names both hashes and says to run `vendor-analyze.sh` |
| binary and its `.source-hash` disagree | **error** — one of the two files is lying about the other |
| nothing states a source | warn — an unstamped build; rebuild to make it answerable |
| no source tree to compare against | info — records what ran, warns about nothing |

That last row is the **packaged app**, and it is deliberate. There is no
checkout in an installed SingZ to hash, and the binary and the app came out
of one CI checkout anyway, so there is nothing that could disagree. What the
packaged app owes is the *record*: on a user's machine the log is the only
evidence there will ever be of which core ran, which is the same reason
`sync-log.jsonl` is replayed at launch. The sidecar ships with the binary
(electron-builder's `singz-analyze*` filter already matches it), so even a
build predating `build-info` names itself in the log.

This exists because the detector stamps cannot cover it. `kPitchDetectVersion`
against the renderer's `PITCH_DETECT_VERSION` catches a binary from before a
stamp bump; it cannot catch a **same-version binary built from different
code**, which is precisely what a parallel worktree produces. Note also that
`.claude/agents/e2e-verifier.md` item 9 has `audio-devices-e2e.cjs` forking
on whether the vendored binary supports native capture — so which binary is
present decides which half of that driver runs, and provenance is a testing
question, not only a correctness one.

## Diagnostic log wording

Log confirmed outcomes, not inferred work. A native envelope read can return a
seed, an in-memory result or newly scanned data: call it “envelopes ready” unless
the producer actually reports a scan. A seed offered by JS is a cache candidate,
not proof that native accepted it. Cache summaries name the layer and count hits,
misses or pending lanes independently. Never invent a zero-duration lookup.

Every duration names its scope: a full waveform request can include disk lookup,
native measurement, cache writes and pruning; mobile file preparation can include
download/cache validation, copying and content hashing. Cancellation is a normal
outcome, failures retain their operation and reason, and an already completed
cleanup must not announce another successful release. Routine graph logs retain
counts and resource totals without repeating the entire topology.

Use the existing persistent Log pipeline. Desktop renderer warnings/errors and
renderer crashes/load failures are captured there as well; a closing log viewer
cannot fail the operation being logged. Copy/Share exports use full ISO UTC
timestamps so archived launches and midnight remain distinguishable, while the
on-screen clock remains compact.

## Test suites

| command | covers |
|---|---|
| `npm test` | tooling tests, then vitest: the desktop unit suites **and** `tests/roundtrip/` — the real `gdriveSync` writing to a fake Drive and the real phone code reading it back out of the same store |
| `npm run typecheck` | node + web configs, plus `tsconfig.tests.json` over `tests/shared/` (the harness both roots import — vitest transpiles without typechecking, so nothing else checks it) |
| `scripts/ci/linux-package.sh` (`installed-test` stage) | Box package launch, audio host, CEC, retained recovery, smoke, customer journey, lyrics, catalog metadata and microphone persistence drivers; Linux-only drivers retain their platform guards |
| `node tests/e2e/capture-artifact-rebuild.cjs` | corrupts the ignored current capture artifact, proves the builder detects/repairs it, and restores the original bytes if repair fails |
| `cd mobile && npx jest` | the phone's Drive protocol, offline fallbacks, ✓ rule and log |
| `cd mobile/android && ./gradlew :app:testDebugUnitTest` | Kotlin's half of the shared cache-currency table |
| `mobile/scripts/test-swift-currency.sh` | Swift's half — swiftc only, no simulator, no Pods |
| `mobile/scripts/test-swift-project-paths.sh` | Swift's half of `tests/shared/project-name-cases.json` — how a phone-added song's folder is named (no leading dot: iOS lists the library without hidden folders) and which project paths are refused; Kotlin runs it in `ProjectPathsTest`, vitest against the reference writer and the desktop's own `safeName` |
| `bash mobile/scripts/test-native-playback-bridge-schema.sh` | the iOS bridge's request/result validators — one `clang++` call over the real `.mm` sources, no Xcode, no Pods, no simulator; run by the iOS native canary |
| `bash mobile/scripts/test-voice-monitor-session-policy.sh` | the iOS voice monitor's route mapping, lease lifetime, session configuration and route-change teardown with fake audio hardware |
| `bash zdsp/run-sanitizer-gates.sh` | the native gate, three presets (strict, asan/ubsan, tsan): the playback session and its two injected-failure runs, the bridge-contract test against `tests/shared/`, the graph and analysis suites, the realtime-source policies. What each preset runs is the `filter.include.name` regex in `CMakePresets.json` — a new `add_test` is NOT picked up until it is added there and to the build preset's `targets`, which is why `playback_cue_plan_tests` still runs only under the unfiltered Windows job |

After a desktop-only bootstrap, generate the mobile shared modules imported by
the desktop tests before running the full suite, using the same steps as CI:

```sh
node mobile/scripts/sync-graph-document.js
node mobile/scripts/build-training.mjs
npm test
```

These generators use the root build dependencies and write ignored outputs in
this worktree; installing the mobile app dependencies is not required.

The iOS "Hear my voice" drivers (ADR 0020) are not part of any of these; they
need a simulator or a phone. `mobile/tests/voice-monitor-ios-sim.cjs` needs a
simulator you booted yourself (`SIM_UDID`) and Metro from this worktree on a free
port (`METRO_PORT`); it drives the hidden, speaker-refused and legacy-song rows
and never opens a capture (a simulator has no input).
`mobile/tests/voice-monitor-ios-device.cjs` needs one dedicated test iPhone
(`IOS_DEVICE`), **a wired headset plugged in** (without one it stops at its
precondition with exit 11, visibly, and never passes), and a Debug build
installed under its own bundle id (`IOS_BUNDLE_ID`, built with
`PRODUCT_BUNDLE_IDENTIFIER=<id>`; it refuses SingZ's own id, so the installed
app is never replaced), with Metro from this worktree on `METRO_PORT` reachable
from the phone, and the phone unlocked and awake for the whole run. A fresh install needs a person to tap Allow on the Local Network
prompt, then on the microphone prompt (both exit 12; run again after each). The
runs are silent: song master 0, monitor at its minimum, and the voice peak is read
before gain. The hooks they use (`__test.voiceMonitor`) exist in Debug bundles
only; the shipping flags stay off. Exit codes: 10 phone locked, 11 no wired
headset, 12 waiting for Allow.

The three-language agreement fixtures under `tests/shared/` are read by more
than one of these at once — `native-playback-bridge-manifest.json` by jest,
vitest and ctest; `native-playback-agreement-cases.json` and
`playback-cue-cases.json` by vitest and ctest; `currency-cases.json` by
vitest, Kotlin and Swift. Editing one means running every runner that reads
it, not the nearest one. What each pins is
[docs/NATIVE-PLAYBACK-BRIDGE.md](NATIVE-PLAYBACK-BRIDGE.md).

### Mutation-checking a native test (the stale-object trap)

A new test in `tests/native/` is not finished until the code it covers has
been broken and the test seen going red. The trap on this machine is that the
rebuild can silently not happen: Apple's `make` compares whole-second mtimes,
so `touch`ing the source is **not** enough when the object file was written in
the same second — which is exactly what happens when you restore the original
immediately after a mutation run and rebuild straight away. The binary keeps
the mutation, the suite fails, and the obvious reading ("my restore was
wrong") is the wrong one. It cost a confusing red during the Phase 4 lane-peaks
work, on a source that `git diff` said was clean.

Delete the object instead of relying on the timestamp:

```bash
rm -f build/phase4-tests/CMakeFiles/singz_native_playback_session.dir/native/playback/native_playback_session.cpp.o
```

The same hazard runs the other way — a mutation that never reached the binary
reports a **pass** — so when a mutation comes back green, delete the object and
run it again before believing it. `shasum` the test binary either side, or use
the `build/p4-gate-inner.sh` freshness assertions (`test <binary> -nt
<source>`), which exist for this.

**A green mutation means "look again", and twice out of three times the answer
was not the code.** All three were found in one session:

1. The rebuild did not happen (above). The same thing bites at the END of a
   mutation loop: if the final restore-and-rebuild is not checked for a
   non-zero exit, a build that fails leaves the LAST MUTATION'S binary in
   place, and the "restored" run reports that mutation's failure as though the
   original code were broken. Check the exit status of every build in the
   loop, including the restore.
2. **The mutation landed somewhere else.** A text anchor that matches several
   functions edits the first one. `if (generation == 0 || generation !=
   impl_->generation || ...)` appears in `stop`, `unload` and `lanePeaks`, so a
   patch aimed at one silently mutated another — and reported a pass for a
   function it never touched. Anchor on something unique to the target (a
   neighbouring line from that body), and `grep -c` the pattern first.
3. **The test masked its own subject.** A stale-generation sweep probed
   `stop(g)` first, and `stop` advances the cancellation epoch to `g` before
   anything else reads it — so every later probe was refused by the epoch
   rather than by the generation check under test, and deleting that check
   changed nothing. When a mutation of a compound guard survives, check
   whether an earlier line of the test already satisfies one of the other
   terms.

`tests/shared/` is one fake Drive (`serveRequest` as a pure function, with an
http adapter for the desktop/emulator and a `fetch` adapter for jest), one
reference `FolderAccess` over a temp dir, and fixtures whose md5s come from
hashing real bytes. Two divergent fakes is how a format change on one side
broke no test on the other; the round-trip is what makes each side meet the
other's actual output.

Cases worth keeping green because they were all real: a name that is a syntax
error in Drive's `q` language, a library that does not fit in one page, a run
that dies mid-upload, bytes changed on Drive behind the app's back, a stem
deleted on Drive, a re-split dropping a lane, and a library that has not
arrived yet (which must never be read as "delete everything on Drive").

## E2E testing pattern

The app is verified by driving the real Electron binary with
`playwright-core`'s `_electron` API. Keep drivers out of the repo (temp dir);
the skeleton:

```js
const { _electron } = require('playwright-core')
const app = await _electron.launch({
  executablePath: '<repo>/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
  args: ['<repo>'],                          // package.json loads out/main/index.js
  env: { ...process.env, /* hooks below */ }
})
const win = await app.firstWindow()
await win.setInputFiles('input[type=file]', song)   // same path as drag-drop
```

Rules learned the hard way:

- `npm run build` before driving — drivers run `out/`, not `src/`.
- Launch development builds from the package root. `app.getAppPath()` anchors
  asset reads there; launching `out/main/index.js` directly points it at
  `out/main`, so native microphone pitch cannot find `assets/pitch/crepe-tiny.bin`.
- A hidden document deliberately suspends the Settings microphone preview.
  Live meter checks use a visible, non-activating window (see
  `tests/e2e/mac/capture-visibility.cjs`) and wait for `document.hidden === false`.
- `npm run build` and `npm run dev` never install dependencies, so after a pull that moved
  `package-lock.json` (a new `@singz/ui` pin, most often) run `npm ci` first.
  Both refuse to start on a `node_modules` that is not the lockfile's
  (`scripts/check-installed-deps.cjs`: every installed `package.json` must
  carry the version the lockfile records, and npm's install record must agree
  on the source where it describes those same files);
  `SINGZ_ALLOW_STALE_DEPS=1` builds anyway, for a package put there by hand at
  another version on purpose (a locally built kit, tried before its tag).
- Desktop driver, development and packaged launches all use `appData/SingZ`
  for userData and Chromium sessionData. Set `SINGZ_USERDATA_DIR` for each
  driver's isolated profile; shared models and packs have separate overrides.
  Every E2E driver that launches the app does, through
  `scratchProfileEnv()` in `tests/shared/scratch-profile.cjs` (a temp profile
  removed on exit; `projectsRoot` seeds settings.json for library drivers), or
  its own `SINGZ_USERDATA_DIR`; `tests/unit/e2e-scratch-profile.test.ts` fails a
  launcher that does neither. Without it a driver runs in the real SingZ profile.
  Bootstrap migrates a distinct lowercase `appData/singz` only if `SingZ`
  is absent; if both exist it warns without merging, and if rename fails it
  keeps using the legacy directory. Case-insensitive aliases are left untouched.
- After clicking something that triggers an async re-render, wait for the
  *new* state (e.g. `.variant:has-text(...)`, or a button's label returning to
  idle) — stale rows accept clicks while disabled and the click silently dies.
- Look at every screenshot you take; several real layout bugs were only
  visible there.
- Automated runs are silent: `SINGZ_MUTE=1` on desktop, a zeroed
  `__test.engine.master.gain` on the iOS Simulator, music-stream volume 0
  on the Android emulator (`adb shell cmd media_session volume --stream 3
  --set 0` **followed by twenty `input keyevent 25`** — on an API-36 AVD
  the first command exits within a second and silently applies nothing, so
  the keyevents are what actually mute it; measured in isolation, the
  keyevents alone take streamVolume 2 -> 0 and the documented command alone
  leaves it at 2). Muting changes nothing measurable — analysers, sinkId moves,
  fake-mic pitch and click scheduling all behave as audible. Sound on only
  when a human is checking (end-user testing/demos).

### Environment hooks (test/dev only)

| Variable | Effect |
|---|---|
| `SINGZ_NO_SYSTEM_ENGINES=1` | ignore system demucs — simulate a clean OS |
| `SINGZ_NO_SYNC=1` | no automatic Drive push at all (launch, debounce, sweep) — **every driver on a signed-in machine wants this**, or a test run rewrites the real library's catalog |
| `SINGZ_NO_LAUNCH_SYNC=1` | the older, narrower opt-out: skips only the launch reconcile |
| `SINGZ_SYNC_DEBOUNCE_MS` | shrink the 4 s coalescing window so a driver need not wait for it |
| `SINGZ_GDRIVE_CONFIG` | JSON OAuth config — point the app at a fake Drive (`tests/shared/fake-drive-http.ts`) |
| `SINGZ_USERDATA_DIR` | isolate userData and sessionData (drivers sharing the default SingZ profile crash each other); bypass profile migration |
| `SINGZ_E2E_PRIVATE_DISPLAY=1` | confirms the Box package identity driver's screenshot runs on a private virtual display; it briefly shows the otherwise hidden test window for capture |
| `SINGZ_BOX_E2E_DRIVERLESS=1` | lets Linux Box playback drivers check advancing native producer frames when no output presentation clock exists; physical-output qualification still requires the audible clock |
| `SINGZ_MODELS_DIR` | relocate the shared model cache |
| `SINGZ_PACK_DIR` | relocate the GPU pack install dir |
| `SINGZ_GPU_PACK_URL` | pack download URL (point at a local http server) |
| `SINGZ_FAKE_MIC=1` | Chromium fake audio input for mic-matching tests |
| `SINGZ_MUTE=1` | mute the audio device (Chromium mute-audio) — every automated driver sets it; leave unset only for a human listening |
| `SINGZ_DEMUCS` | override the splitter engine command |
| `SINGZ_LLAMA_SERVER` | override the llama-server binary Qwen3-ASR runs through |
| `SINGZ_CRISPASR` | override the crispasr binary the Qwen word aligner runs through |
| `SINGZ_LANG` | Any locale in `src/shared/i18n/rules.ts` (`LOCALE_VALUES`), or `system`: the UI language for this run, over the saved choice. Unset, a `SINGZ_E2E_HIDDEN=1` run is English — drivers find controls by their English text, and the Windows field laptop is a Russian-locale machine. A pick from the title-bar flag during the run still wins |
| `SINGZ_QWEN_OFFER=1` | let the once-only Qwen3-ASR launch offer appear in a hidden (`SINGZ_E2E_HIDDEN=1`) driver run, which otherwise suppresses it — for the driver that tests the offer |

Full clean-OS check (as CI can't do): package with
`npm run dist -- --mac --arm64 --dir`, then drive
`dist/mac-arm64/SingZ.app/Contents/MacOS/SingZ` with
`SINGZ_NO_SYSTEM_ENGINES=1` + fresh `SINGZ_MODELS_DIR`/`SINGZ_PACK_DIR` —
the setup wizard must appear, download the pack for real, and a split must
produce six stems (guitar/piano lanes hide on songs without them).

### The lyrics engine (Qwen3-ASR)

Qwen3-ASR is the app's only lyrics engine; whisper is gone — binary, model,
vendor script and env vars alike. Every path that listens to a song goes
through it: transcribing a song LRCLIB has nothing for, Check & align, and the
lyrics editor's align-draft. Two engines and one model tile sit behind it —
Qwen3-ASR 1.7B through llama.cpp's `llama-server` (`scripts/vendor-llama.sh`)
for the words, and Qwen3-ForcedAligner 0.6B through CrispASR
(`scripts/vendor-crispasr.sh`) for their times. llama.cpp carries only the
ASR model, which is why the aligner is a second runtime rather than another
flag. Both binaries ship inside the app (`SINGZ_LLAMA_SERVER` /
`SINGZ_CRISPASR` override them), so a missing one is a broken build, and the
app says so: every Transcribe and Check & align answers "The lyrics engine is
missing from this build" (`needsEngine`).

The Precise tier is a different thing and did not change: MMS CTC forced
alignment through the splitter pack (`align-mms.ts`) — it never was whisper. A
transcription uses it too. Qwen hears the words, and Precise times them when
it is installed (the timing the app treats as reference); Qwen's own aligner
takes over when it is not, or when Precise places under a quarter of the
words.

Why Qwen, measured over the whole 23-song catalog on 2026-09-17 against
whisper large-v3-turbo with the app's own flags:

| | with lyrics | no lyrics | invented phrases |
|---|---|---|---|
| whisper turbo | WER 0.211 | WER 0.278 | 55 |
| Qwen3-ASR 1.7B | WER 0.162 | WER 0.167 | 0 |

The gap is widest exactly where transcription lives: whisper decided a song's
language from its first 30 s, so an organ or drum intro sent three catalog
songs into the wrong language entirely (0%, 50% and 67% of their words heard;
one came back as Russian «Продолжение следует…»). Qwen heard 88-99% of the
same three.

And it is the FASTER engine where speed matters most: on the Windows field
laptop (4-core Haswell) Qwen took 0.82x the song's length against whisper's
1.91x — no GPU is involved on either engine there, because llama.cpp's Vulkan
backend needs Vulkan 1.2 and that machine's GPUs top out at 1.1 (Kepler) or
have no Windows Vulkan at all (Haswell).

Check & align works like this: the recogniser is asked about each sung chunk,
the answer says which lyric words belong to which chunk (the existing
`globalAnchors` matcher), and the aligner then times each chunk's own words.
Measured over the 19 catalog songs whose Precise timing is stored, against
the whisper tier it replaced:

| | Qwen ASR + Qwen aligner | whisper tier |
|---|---|---|
| systematic offset | −0.04 s | +0.17 s late |
| median error | 0.08 s | 0.19 s |
| within 0.10 s | 55% | 30% |
| within 0.50 s | 80% | 86% |
| phrase onsets within 0.15 s | 65% | 45% |

Better on 17 of the 19, and behind in the far tail on two: a recording every
engine mishears, and one whose verses repeat so closely that a word can be
matched to the wrong repetition — the price of a recogniser that reports no
times of its own. Lines the recogniser could not hear are dropped from the
anchors and carried by the lyrics' own phrasing, which is the app's existing
rule and what keeps those two songs from being timed against the wrong bars.

**The model is one tile.** `qwen-asr` in the model manager ("Speech model ·
lyrics", 3,511 MB) is three files: `Qwen3-ASR-1.7B-Q8_0.gguf` (2,165 MB), its
audio encoder `mmproj-Qwen3-ASR-1.7B-Q8_0.gguf` (356 MB) and
`qwen3-forced-aligner-0.6b-q8_0.gguf` (990 MB). The recogniser hears words
but tells no time, so a singer holding only one of the two could use neither —
and the separate aligner tile this replaced invited exactly that. A download
keeps any part that already arrived, so a multi-GB install that dies on its
last file does not refetch the first two on retry; only Reinstall refetches
everything. Q8_0 is what ggml-org publishes, and over the catalog it scored
identically to bf16.

**Who is asked, and when.** A machine that has a whisper model (`ggml-*.bin`
in the shared models folder) and no complete Qwen gets ONE offer at launch:
the model manager opens with the Qwen tile highlighted and a line saying why,
and nothing downloads until Get. It never lands on top of a required download
— a launch that needs the splitter asks about that alone, and the offer waits
for the next one. It is recorded as seen the moment it is shown
(`qwenOfferDismissed` in settings.json) and never repeats. Everyone else is
asked the ordinary way: the consent card on the first Transcribe or Check &
align, quoting what is still missing of the three parts.

**The whisper model goes, but only once Qwen can replace it.** Every
`ggml-*.bin` (and its `.part`) in the models folder is deleted once all three
Qwen parts are on disk — at startup and after any Qwen install, whichever way
it arrived (model manager or consent card). Never before: until then a singer
who postponed the download has lost nothing. The pattern is safe because
nothing else there is named that way any more (demucs.cpp's ggml model was
already swept as obsolete), and it deliberately catches sizes the old
downloader never fetched — a 3 GB large-v3 left behind by an old
model-override run was found on a dev machine.

**What Qwen heard is cached per song**, as `heard-words.json` in the song's
cache dir (it replaced `whisper-words.json`). A re-align — switching the
lyrics variant, aligning an edited draft — skips the listen and goes straight
to the aligner, and the Precise tier uses its words as the text check that CTC
scores cannot give on singing. It is keyed to the vocals file's size and mtime
(2 ms tolerance, as in the sync ledger), because separating backing vocals
REWRITES that file: a listen to the old combined vocal would check new lyrics
against a voice that is no longer in it.

**Stored lyrics still say `source: 'whisper'`** for anything transcribed on
the device — the label means "transcribed here", lyrics.json, Drive and the
phones all read it, and renaming it would strand installed phones (see
`docs/PROJECT-RULES.md`). `engine: 'qwen3-asr-1.7b'` beside it says which recogniser it
was, and `AlignMethod` keeps `'whisper'` only so older lyrics.json files read.

**The release build must ship both engines, and says so without taking the
splitter down.** `build.yml` vendors them LAST in the engine step and a
failure there stays non-fatal (an `::error::` annotation), because that step
also builds the splitter packs and the in-app pack URL is
`releases/latest/download` — a job dying there would publish a release with
no pack and 404 the splitter for the whole fleet, on every app version. The
job's final step, "Lyrics engines shipped", runs after the packs are attached
and fails the run if `llama-server` or `crispasr` is missing for any target.

Four things are worth knowing before touching this code:

- **It hears words but tells no time.** Nothing it transcribes lands until an
  aligner has timed it — Precise when installed, Qwen's own otherwise — since
  provisional chunk timing is not karaoke. That is also why the recogniser and
  its aligner are one download: there is no whisper left to fall back to.
- **Everything goes through `vocal-chunks`.** llama.cpp returns an EMPTY
  transcription past ~2 minutes of audio in one call
  (ggml-org/llama.cpp#21847), and silence is where every recogniser invents
  things. 30 s pieces beat 60 s ones (WER 0.167 vs 0.202): a long piece let
  the model skip a whole verse when a song switched language mid-piece.
- **The model's own language label is unreliable** in this GGUF — German
  singing comes back labelled "English" with correct German text — so only
  "None" (no singing) is trusted, and the song's majority answer decides.
- **A forced language loops on a chunk with nobody singing** ("oh, oh, oh…"),
  so a looping answer is discarded for the unforced one.

## Releasing

Everything in steps 1-3 is committed and pushed **before** the tag exists. What
checks them is uneven: step 1 is checked only by the iOS workflow, and only
`MARKETING_VERSION`; steps 2 and 3 warn on
main and are *enforced* only by the Android publish job, which runs after the
tag — and skipping step 2 does both, degrading the GitHub release silently
while also redding that job. A missing piece is a red release to clean up, not
a push that was stopped.

1. Bump the version. `package.json` is the source everything else derives from
   (artifact names, android/app/build.gradle, the desktop) — except iOS, which
   is written by hand in
   `mobile/ios/SingZPlayer.xcodeproj/project.pbxproj`, and takes **two
   different numbers**:
   - `MARKETING_VERSION` = the release **semver**: `package.json`'s version for
     an ordinary release, and its `major.minor.patch` prefix when package.json
     carries a prerelease string — `v0.19.1-mic1`…`mic5` all shipped `0.19.1`.
     It becomes `CFBundleShortVersionString`, which Apple documents as up to
     three period-separated integers, so the hyphenated string never goes here.
   - `CURRENT_PROJECT_VERSION` = a build counter (CFBundleVersion), bumped by
     one for **every build handed out**, not once per release — it is committed
     in batches, so 0.18.0 is on record at 8, 14 and 26; v0.19.0 shipped at 27
     and the five mic testers at 28-32. Never set it to the semver: that reads
     far *lower* than the counter already installed.

   Nothing checks `CURRENT_PROJECT_VERSION`; the iOS workflow checks
   `MARKETING_VERSION` (exact for a plain `package.json`, the prefix for a
   prerelease one, which only `validate` and `cache_warm` accept). iOS refuses
   an install it reads as a downgrade, and treats an install of a version it
   already has as nothing to do — so a forgotten bump ships an `.ipa` that
   silently will not replace the copy on the phone. Successive builds of *one*
   release are told apart by the counter alone, which is why it moves per build
   and not per version.
2. Write `docs/release-notes/v<version>.md` and commit it with the bump. First
   line is the release title, the rest (after a blank line) the body — both
   `build.yml` and `android.yml` read it at release-create time, so whichever
   wins the race publishes the release already titled and noted. **A missing
   file does not fail the build**: it falls back to
   `gh release create "$TAG" "${PRE[@]}" --title "$TAG" --notes ""` — still a
   prerelease if the tag is hyphenated, but public, untitled and unnoted, to be
   repaired by hand with `gh release edit`.
   Notes are user-facing — see docs/PROJECT-RULES.md § Releasing for what belongs in them.
3. Regenerate the store text and commit it:

   ```bash
   node scripts/store-notes.cjs
   ```

   It extracts the `<!-- store:LOCALE -->` blocks from that release-notes file
   into Play's per-versionCode changelogs
   (`mobile/android/fastlane/metadata/android/<locale>/changelogs/<code>.txt`,
   version folded the way gradle folds it: 0.19.0 -> 1900), enforcing Play's
   500-character cap per language. It summarises nothing — a missing or
   over-length block is an error naming the file to fix. The android canary
   only *warns* when these are stale (`--check`) — but the step-2 commit
   triggers it by itself, since `docs/release-notes/**` and this script are in
   that workflow's push paths, so the warning lands while there is still time
   to act on it. On a tag the `publish` job runs `fastlane android closed`,
   whose `sync_changelog` runs this script for real **before** the upload — so
   a missing notes file or a missing/over-long block turns that job red and
   nothing reaches Play.
4. `git tag vX.Y.Z && git push origin vX.Y.Z`.
   **Hyphenated tags (`v0.14.1-test1`) become prereleases** in both workflows:
   never "latest", so neither the updater nor the in-app pack URL ever picks
   one up — only the person handed the link installs it. That is how a single
   tester gets a build, and the tag may sit on a feature branch (bump
   `package.json` to the full prerelease string). Such a build needs no new
   in-app highlights: `src/shared/release-content.json` stays at the last
   released version, which `scripts/check-release-highlights.cjs` accepts for a
   hyphenated `package.json` as long as it is not newer than the build, and the
   desktop shows no What's New for a version carrying a suffix. It also needs no
   `<!-- store:LOCALE -->` blocks (the Play `publish` job skips hyphenated tags),
   so `--check` in step 3 only warns.
5. CI (`.github/workflows/build.yml`) builds mac arm64+x64 dmg, win x64 NSIS,
   compiles the lyrics engines (llama-server, crispasr) and all three
   splitter packs, Developer ID-signs and
   notarizes the mac bundles (falling back to `scripts/afterPack.cjs`'s ad-hoc
   signature only where the Apple secrets are absent, as in a fork), and
   attaches everything to the GitHub Release via `gh` (nullglob per-platform
   file lists; create/update race-safe).
   `.github/workflows/android.yml` builds on the same tag and attaches both
   `SingZ-<tag>-android.apk` (the family fleet's sideload) and
   `SingZ-<tag>-android.aab` (the bundle uploaded to the Play Console by hand).

Engine builds are cached on the vendor scripts' content hash (editing a script
forces a clean rebuild); source trees have their own cache. Keep releases
public: the in-app pack URLs are
`releases/latest/download/gpu-splitter-<platform>-<arch>.tar.gz`.

### Splitter packs

There is no bundled splitter — every platform downloads its pack on first
run. `scripts/build-gpu-pack.sh` builds the Apple Silicon torch/MPS pack;
`scripts/build-onnx-pack.sh <target>` builds the demucs-onnx packs
(win32-x64 with onnxruntime-directml, darwin-x64 with CPU onnxruntime,
linux-x64 and linux-arm64 with the same CPU pipeline — each on a matching
host; see docs/LINUX-ARM64.md).
Pack tarballs must contain no symlinks in the model cache (Windows tar
can't extract them without admin rights) — the script materializes and
asserts this, then re-verifies the cache resolves fully offline.

The torch pack's python deps are pinned (torch/demucs/sphn/numpy — no
torchaudio: unused by demucs 4.1, and its IO needs torchcodec since 2.9).
The build ends with a smoke split of a generated mp3 under
`PATH=/usr/bin:/bin` + `HF_HUB_OFFLINE=1`, so CI fails rather than ship a
pack that cannot split on a machine without homebrew or network.

### Signing status

**mac is Developer ID-signed and notarized in CI** — that is done, not a
to-do, and [docs/MACOS-SIGNING.md](MACOS-SIGNING.md) is the whole story:
what each secret is, how it is verified, and the two traps that bit.

**v0.19.1 is the first signed, notarized release** — everything up to and
including v0.19.0 shipped ad-hoc signed, which is why README tells anyone on
an older download to approve it once in System Settings. The secrets landed
on 2026-08-29, after v0.19.0 was tagged.

Worth watching on that first tag rather than assuming: every run that has
proved signing so far was a `workflow_dispatch`, and the attach step is gated
on a tag ref — so a signed dmg has been *built* many times and never yet
*attached* to a release.

A local build always runs the afterPack ad-hoc sign. On a Mac that has a
Developer ID certificate installed, electron-builder's auto-discovery then
finds the real identity and re-signs over it (the ordering saves us:
`emitAfterPack` runs before `doSignAfterPack`). The hook deliberately does
not infer identity availability from individual `CSC_*` variables: a password
alone does not name a certificate and must not leave the repacked app with an
invalid stale signature.

The wasted pass is harmless, and the result is a Developer ID-signed but
**un-notarized** app — notarization needs the API-key secrets.

**Do NOT follow the old advice this section used to give.** It said to remove
an `identity: null` from electron-builder.yml (there is no such key any more)
and to set `CSC_LINK`/`CSC_KEY_PASSWORD` — and setting `CSC_LINK` is
specifically the thing that breaks: electron-builder 26.15.3 hands the `.p12`
password to `security set-key-partition-list -k`, which wants the *keychain*
password, and the macOS leg dies as a bare `security process failed 1`. CI
imports the certificate itself and passes `CSC_KEYCHAIN`/`CSC_NAME` instead.
Notarization here is App Store Connect **API-key** auth
(`APPLE_API_KEY`/`APPLE_API_KEY_ID`/`APPLE_API_ISSUER` + `APPLE_TEAM_ID`),
not the `APPLE_ID`/app-specific-password trio.

**Windows is still genuinely unsigned.** Options if that changes: Azure
Trusted Signing (`win.azureSignOptions`) or SignPath's OSS tier.

## Localization

The desktop speaks English, Russian, Simplified and Traditional Chinese, Hindi, Japanese, Korean, Thai, Indonesian, Vietnamese, Filipino, Malay, Turkish, Latin American Spanish and Brazilian Portuguese. The title bar's
flag (the kit's `LanguageSwitcher`, `compact`) picks one, or `System`, which
follows the machine's preferred languages (`app.getPreferredSystemLanguages()`;
Traditional Chinese is deliberately not handed Simplified). The choice lives in
`settings.json` as `language`; switching is live — nothing remounts, a playing
song keeps playing.

Latin American Spanish (`es-419`) includes Peruvian `es-PE` system tags. Brazilian Portuguese uses `pt-BR`. Store metadata maps `es-419` to Apple's `es-MX` (the Spanish storefront locale used in Peru); both stores use `pt-BR` for Brazil. These regional variants share one dictionary per language.

- **Every user-visible string goes through `t('ns.key')`** (or `tn` for a
  count, `<T k=…/>` for `**bold**`) from `src/renderer/src/i18n.tsx` /
  `src/shared/i18n`. Log lines, ids, persisted values and anything compared in
  code stay English. Whole sentences with `{placeholders}` — never glue
  translated fragments, Russian and Chinese order words differently.
- **English is the source**: `src/shared/i18n/en/<namespace>.ts`, one file per
  area (app, player, lyrics, training, settings, library, main, common).
  `ru/` and `zh-CN/` mirror it, typed `Translation<typeof en>`, so a key added
  in English without its translations fails `npm run typecheck`, and
  `tests/unit/i18n.test.ts` checks every key, every placeholder, the `**`
  markers and Russian's `_few`/`_many` plural forms.
- **Nothing frozen at module load**: a string in a module-level constant is
  English forever. Make it a function (`playbackOutputUnconfirmedCopy()`).
- **Main translates what it originates** (dialog titles, errors a toast shows)
  with the same module; `src/main/locale.ts` resolves and applies the locale.
  Errors the renderer or `sync-scheduler.ts` pattern-match stay English.
- **Stem names** come from the kit's `STEM_META` in English; show them with
  `laneLabel(track)` / `stemLabel(id)` (model.ts). Music-theory names are data
  too (`intervalName` is stored and compared) — display them through
  `src/shared/music-labels.ts`.
- **Bundles**: the renderer entry carries English only (it is every
  fallback); `loadLocale()` fetches Russian/Chinese on demand. Big dialogs keep
  their strings in a lazy namespace of their own (`en/voice.ts` for the Voice
  strip, `en/torrent.ts` for the song-download dialog): typed into `en`,
  registered by `components/voice-strings.ts` / `torrent-strings.ts`, one file
  per language, and gated by their own test (`voice-strip.test.ts`,
  `torrent-i18n.test.ts`) because `i18n.test.ts` walks only the eager
  dictionary. Only what is on screen before the dialog opens (a button) goes in
  the eager `app` / `library` files. The phone
  bundles src/shared's training code, which therefore imports
  `i18n/training` (core + English training strings), never the index.
- Suites that read component SOURCE use `tests/unit/i18n-source.ts`
  (`readSourceWithEnglish`), which writes each key's English beside its call.
- New strings: write the English, then translate — a Sonnet/Haiku agent given
  the English namespace file and the glossary does it well; keep terms
  consistent with the existing `ru/` and `zh-CN/` files.

### The phone

The phone speaks the same languages but has **no picker**: it follows
the system, and the singer changes it per app in the OS — iOS Settings ›
SingZ › Language, Android 13+ Settings › Apps › SingZ › Language.

- The OS offers that row because the native projects declare the languages:
  iOS `CFBundleLocalizations` + `knownRegions` + `ios/SingZPlayer/<lang>.lproj/
  InfoPlist.strings` (which also localizes the microphone prompt); Android
  `res/xml/locales_config.xml` + `android:localeConfig`. Add a language in
  all of them and in `mobile/src/i18n`.
- `mobile/src/i18n` reads the choice (iOS: the app's `AppleLanguages`, via
  SettingsManager; Android: the configuration locale via I18nManager), applies
  it before the first render and again on every return to the foreground —
  Android applies a per-app change to the RUNNING process (measured: same
  pid, switched within seconds), iOS relaunches the app.
- Phone strings are `t('phone.<area>.<name>')` over `mobile/src/i18n/en/*.ts`,
  typed and tested like the desktop's (`mobile/__tests__/i18n.test.ts`).
- The RuTracker screen is the exception: its `torrent.phone.*` dictionaries
  (`mobile/src/i18n/<lang>/torrent.ts`) and the desktop's `torrent.*` ones are
  registered only by `mobile/src/ui/TorrentStrings.ts` and read with its `tt()`,
  never from `i18n/index`, so store builds (which swap the feature out) carry
  none of that text. `mobile/__tests__/torrent-i18n.test.ts` checks them.
- The lookup runs on **gen/training-lib's copy of the core** — that bundle
  carries one for the shared training code, and a second copy in the app
  would be a second locale. `build-training.mjs` exports it; the phone also
  registers the desktop's training and `common` (key/interval names)
  dictionaries into it.
- Android notification text (Now playing, the split service) lives in
  `res/values*/strings.xml`. Errors the split service persists to its job file
  and JS matches by prefix stay English.
- Test a switch: iOS `xcrun simctl spawn <udid> defaults write io.s-dev.singz
  AppleLanguages -array ru` then relaunch; Android `adb shell cmd locale
  set-app-locales com.lexasoft.singz --locales ru` (live). Jest always runs
  English.
- **Device drivers assume an English app.** Log phrases stay English, but
  some drivers also check screen copy (`split-refused-android.cjs`'s
  `/never started/`, `song-sheet-beat.cjs`'s Beat row). A simulator or
  emulator set to another language fails them for no reason in the code —
  pin the app first: `defaults write io.s-dev.singz AppleLanguages -array en`
  (sim) or `cmd locale set-app-locales <pkg> --locales en` (Android).
- **Skia text has no CJK fallback on Android.** Anything `SkiaLyrics.tsx` draws
  through the lyrics' face renders Chinese as boxes, so its own copy stays
  Latin in zh-CN (the count-in `{sec} s`).

## Renderer performance rules

Field laptops (QHD+ panel + weak iGPU) taught these; keep them:

- Every rAF loop must be **change-gated** (write DOM/canvas only when the
  value actually changed) and **skip work under `body.modal-open`** — any
  pixel change behind a modal re-rasters the whole blurred backdrop.
- A compositor-only animation can cost more than a change-gated mask. For Box
  lyrics, keep word updates on the current row and measure CPU and presented
  frames on the TV before promoting glyphs or multiplying moving clip layers.
  Zero Paint events alone is not a performance acceptance check.
- No infinite CSS animation without a `body.modal-open … animation-play-state:
  paused` rule (see the shimmer/pulse block in styles.css).
- Windows gets solid surfaces — modal scrim, drop overlay, transport, the
  training head and dock — with no backdrop-filter, unless main judged the
  GPU Chromium composites on strong enough for glass (`body.glass`,
  `src/main/glass.ts`). Every blur needs its `body.win:not(.glass)` twin;
  `tests/unit/windows-no-blur.test.ts` enforces it.
- Fast meter delivery follows actual surface and document visibility; mounted but
  hidden controls retain only slow state reads. Box hosts push on existing analysis
  notifications at up to 30 Hz, with one unacknowledged update and one coalesced
  maximum per client. Old host epochs retain fast reads, issued ahead of the next
  display frame. The kit can paint on receipt when its 30 fps pixel budget allows.
  Trace rows identify `delivery: read | push`; for push, `requestMs` is the mapped
  host read start and clock uncertainty is inherited from read calibration.
  `hostSendNs` is stamped when the coalesced push leaves its bounded queue. Diagnostic stats must not drain
  peaks held for the visible meter, and stalled meter queries must leave the
  transport control queue available.
- The pitch strip repaints only when position/view/size/transpose/melody/mic
  trail change; idle karaoke must stay at ~0% GPU.

## Ideas parked for later

- Native configurable input/output DSP graph, analyzer taps and desktop
  plug-in hosting: see [DSP-GRAPH-PLAN.md](DSP-GRAPH-PLAN.md). The current
  shared `AudioInput` core is its capture/analyzer foundation, not its future
  direct-monitoring callback.
- demucs-mlx as the Apple Silicon pack: ~2.6× faster than torch/MPS and much
  smaller; would also make an htdemucs_ft quality tier cheap.
- htdemucs_ft quality mode (4-stem only upstream; ~4× slower, measured 38 s vs
  11 s per song on M-series).
- RMVPE as an optional premium melody tracker (evaluated: best-in-class
  recall; pYIN port ties it for free, so shelved — infer script exists).
- DirectML adapter targeting for Optimus laptops (proven manually via Windows
  per-app Graphics preference; needs a device_id ladder in the pack shim).
- A–B loop for phrase practice; export karaoke mix to file.
- A smaller lyrics download: a Q5_K_M quantization of Qwen3-ASR measured the
  same as the shipped Q8_0 to within noise at 1.83 GB, but nobody publishes
  one — it would mean attaching our own to a pinned release, the way
  `mms-fa.onnx` is (Q4_K_M is not a candidate: it collapses when the
  language is not known).

## Shared audio engine (zCore)

The reusable C++ audio foundation is maintained in the independent **zCore**
project. SingZ pins it as a Git submodule at `third_party/zcore`. The parent
repository records the exact zCore commit as a mode-160000 gitlink; the build
verifier checks the index pin, the initialized child repository, matching
`HEAD`, and a clean child worktree. Builds use only the checked-out submodule
and never fetch a floating branch.

Make shared DSP/device/media changes in zCore, run its standalone tests, and
publish the reviewed commit. Then update the SingZ gitlink explicitly to the
full zCore commit SHA:

```sh
git -C third_party/zcore fetch origin
git -C third_party/zcore checkout --detach <full-commit-sha>
git add third_party/zcore
python3 scripts/verify-zcore-submodule.py --root . --path third_party/zcore
node mobile/scripts/sync-singzcore.js
node mobile/scripts/sync-singz-dsp-runtime.js
```

If a fresh checkout has no child repository yet, initialize it with
`git submodule update --init -- third_party/zcore`. The parent-side verifier is
offline and read-only; it reports that command when the child is unavailable.
Treat the submodule as a dependency: do not patch its files directly. Product
playback/session composition, detector/ML adapters and UI remain in SingZ.
LoopZ consumes the same zCore project with media/analysis components disabled.
Its dependency pin can advance independently after integration checks.
