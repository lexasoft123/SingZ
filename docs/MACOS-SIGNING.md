# Signing and notarizing the macOS desktop build

Up to and including **v0.19.0**, every published mac `.dmg` was **ad-hoc
signed** (`scripts/afterPack.cjs`): enough to turn the unrecoverable "app is
damaged" quarantine dialog into the ordinary "unidentified developer"
right-click-to-open flow, but every download needed that workaround. A
**Developer ID Application** certificate plus Apple notarization removes it
entirely — Gatekeeper checks the notarization ticket instead of complaining.

CI does that now and is verified (see below). **v0.19.1 is the first signed,
notarized release**. `afterPack.cjs` ad-hoc repairs every final bundle first;
that remains the final signature for forks and machines with no certificate,
while electron-builder's later Developer ID pass replaces it in release CI.

One thing about that first tag is worth watching rather than assuming: the
proving runs were `workflow_dispatch`es, and `build.yml`'s attach step is
gated on a tag ref — so no signed dmg has ever actually been *attached* to a
release. Check that the v0.19.1 tag build attaches one.

This is a *third* Apple certificate type, distinct from the two the iOS
pipeline uses (see [IOS-RELEASE.md](IOS-RELEASE.md)):

| Certificate | Signs | Used for |
| --- | --- | --- |
| iPhone Developer | iOS dev builds | the sis-motors.ru sideload (already set up) |
| Apple Distribution | iOS App Store builds | TestFlight / App Store |
| **Developer ID Application** | **macOS apps** | **this — direct distribution outside the Mac App Store** |

## One-time setup

1. **Make a Developer ID Application certificate.** Xcode → Settings →
   Accounts → your team → Manage Certificates → **+** → **Developer ID
   Application**. (Or the portal: Certificates, Identifiers & Profiles →
   Certificates → **+** → Developer ID Application, from a CSR made in
   Keychain Access → Certificate Assistant → Request a Certificate.) No
   provisioning profile is needed for this one — Developer ID apps aren't
   sandboxed or profile-scoped the way iOS builds are.

2. **Reuse the App Store Connect API key.** Notarization authenticates the
   same way TestFlight uploads do — an App Store Connect API key avoids both
   an Apple ID password and a 2FA prompt in CI, and never expires. If you
   already made one for [IOS-RELEASE.md](IOS-RELEASE.md) step 3, it works
   here unchanged; nothing else to generate.

## Export and set the secrets

```bash
# Keychain Access → find "Developer ID Application: …" → right-click →
# Export → .p12 → set a password → save as developer-id.p12
base64 -i developer-id.p12 | pbcopy   # -> APPLE_DEVELOPER_ID_CERTIFICATE_BASE64

gh secret set APPLE_DEVELOPER_ID_CERTIFICATE_BASE64 < <(base64 -i developer-id.p12)
gh secret set APPLE_DEVELOPER_ID_CERTIFICATE_PASSWORD --body "<the .p12 export password>"
```

The notarization credentials are the **same three secrets**
`IOS-RELEASE.md` already has you set — `APP_STORE_CONNECT_API_KEY_ID`,
`APP_STORE_CONNECT_API_ISSUER_ID`, `APP_STORE_CONNECT_API_KEY_BASE64`. Set
them once; both pipelines read them.

## Why CI imports the certificate itself instead of setting `CSC_LINK`

`CSC_LINK` is the documented way to hand electron-builder a `.p12`, and it is
**broken in the version this repo pins** (26.15.3). Do not "simplify"
`build.yml` back to it.

`app-builder-lib`'s `createKeychain` builds the temp keychain with
`randomBytes(32).toString("base64")` as its password, and then `importCerts`
runs, for each certificate:

```
security import <cert> -k <keychain> -T /usr/bin/codesign -P <p12 password>
security set-key-partition-list -S apple-tool:,apple: -s -k <p12 password> <keychain>
```

The `import -P` is right. The `set-key-partition-list -k` is not: that flag
takes the **keychain** password, and it is being given the `.p12` one. The
two agree only if you happen to have used the same string for both.

Measured here with a *throwaway self-signed cert*, so it is the mechanism and
not one bad certificate — `-k <p12 password>` fails with `SecKeychainUnlock:
The user name or passphrase you entered is not correct`, `-k <keychain
password>` succeeds. What you see is the build dying as a bare `security
process failed 1`, after the engine builds and before anything is packaged,
with nothing pointing at a password mix-up. Worse, electron-builder echoes
the failing command — **including the `.p12` password** — into the log.

`CSC_KEYCHAIN` is only consulted when `CSC_LINK` is unset: `macPackager.js`
calls `createKeychain` solely when `getCscLink()` is non-null. So the
workaround is not to set `CSC_LINK` at all, and instead create the keychain,
import into it, and set the partition list with the keychain's *own*
password — which is what `build.yml`'s signing step does.

Locally the same shape applies: build with `CSC_KEYCHAIN` pointing at a
keychain you prepared, `CSC_NAME` set to the identity **bare** (no
`Developer ID Application: ` prefix — that form is rejected), and `CSC_LINK`
unset.

The `.p12` export password that `security import` wants is kept in the SOPS
store as `mac_p12_password`, and `scripts/with-apple-secrets.sh` exports it as
**`SINGZ_MAC_P12_PASSWORD`**. `scripts/dist-mac-signed.sh` (below) is what
consumes it; every iOS lane runs fine without it.

It is deliberately **not** called `CSC_KEY_PASSWORD`, even though that is the
name electron-builder would recognise: exporting the password under that name
(with `CSC_LINK`) is what re-enters the keychain-password bug above, and a
password in a name electron-builder reads would reach every build that merely
runs under the wrapper. (An earlier revision of this section said
`scripts/afterPack.cjs` also keys its ad-hoc fallback on `CSC_*`; it does not —
it ad-hoc signs every final bundle first, and electron-builder's Developer ID
pass, when it finds an identity, replaces that.)

## Local signed + notarized builds: `npm run dist:mac:signed`

Any macOS build that is handed to a person is made this way — **never
ad-hoc**. An ad-hoc dmg is the "app is damaged"/"unidentified developer"
build this page exists to get rid of.

```bash
npm run dist:mac:signed                    # --mac plus the host architecture
npm run dist:mac:signed -- --mac --arm64   # or any flags `npm run dist` takes
```

It does not build the native engines on macOS (`dist.cjs` builds them only for
Linux targets): run `scripts/vendor-llama.sh <target>` and
`scripts/vendor-crispasr.sh <target>` first, or the app ships without the
lyrics engines — and `scripts/vendor-analyze.sh <target>` for an architecture
other than the host's (`worktree-setup.sh` builds the host one).

The `.p12` is the Developer ID export from "Export and set the secrets" above,
kept next to the SOPS store as `.keys/singz-mac-sign.p12` (gitignored), with its
export password stored as `mac_p12_password`.

One command, no environment to prepare. `scripts/dist-mac-signed.sh`:

1. runs itself under `scripts/with-apple-secrets.sh` (skipped when the four
   credentials are already in the environment, as in CI-like shells), and
   finds the Developer ID `.p12` the way that script finds the store —
   `.keys/singz-mac-sign.p12` in this checkout, else the one beside the main
   checkout's git common dir (`SINGZ_MAC_P12` overrides);
2. refuses unless **every** input is present — the `.p12`, its password, the
   App Store Connect key id / issuer / `.p8` — so the notarization variables
   are set all together or the build never starts. It cannot degrade to
   ad-hoc, and a store without `mac_p12_password` is reported, not skipped;
3. imports the `.p12` into a **throwaway keychain** (the keychain's own
   password for `set-key-partition-list`, as `build.yml` does), puts it first
   on the user search list, takes the `Developer ID Application` identity
   from it (any other identity type, or another team's, is refused), and
   exports `CSC_KEYCHAIN`, the bare `CSC_NAME`, and `APPLE_API_KEY` (a path
   to the `.p8`) / `APPLE_API_KEY_ID` / `APPLE_API_ISSUER` / `APPLE_TEAM_ID`.
   `CSC_LINK`, `CSC_KEY_PASSWORD` and `CSC_IDENTITY_AUTO_DISCOVERY` are
   **unset**, whatever the caller exported — see the section above for why;
4. runs `npm run dist -- <flags>` (not `exec`, so the rest still runs);
5. verifies every `dist/mac*/…app` that **this run** produced, the way a
   downloader's Gatekeeper sees it, and exits non-zero if any check fails:
   `codesign --verify --deep --strict`, a `Developer ID Application`
   authority with the hardened-runtime flag, `xcrun stapler validate`, and
   `spctl -a -t exec -vv` reporting `source=Notarized Developer ID`. No app
   produced by this run is itself a failure — an older `dist/` app never
   passes in its place;
6. **always** — success, failed build, failed check, Ctrl-C — restores the
   keychain search list and deletes the throwaway keychain.

Why the private keychain rather than whatever the login keychain holds: the
login keychain on a dev Mac may carry only `Apple Distribution` identities
(the iOS pipeline's), electron-builder's auto-discovery picks one, and the
build dies with `errSecInternalComponent`.

The script prints no secret. `security import` has no way to take the `.p12`
password except as an argument, so it is visible to the same user's `ps` for
the instant that command runs — the same as in CI. The dmg is neither signed
nor stapled, which is expected (see the end of this page); the app inside is.

Do not install the result anywhere you were not asked to, and do not copy it
to another machine unless asked: it is a real, notarized release candidate.

## What actually signs and notarizes it

`electron-builder.yml`'s `mac` block carries `hardenedRuntime: true`,
`entitlements: build/entitlements.mac.plist`, `entitlementsInherit:
build/entitlements.mac.inherit.plist` and `notarize: true` as flat `mac:`
siblings — **not** nested under a `sign:` key. This repo pins
`electron-builder@^26.15.3`, and in that version `mac.sign` is a slot for a
custom sign *function* (`CustomMacSign | string | null`), not a config
object; the newer nested shape some docs show is a v27+ schema. Getting this
wrong doesn't fail loudly — with no identity present, `sign()` returns
before ever touching a misconfigured `sign:` value, so a broken nested
config still looks fine on every machine without Apple secrets. It only
throws (`customSign is not a function`) the moment a real Developer ID
identity is actually found, i.e. exactly when this is meant to start
working — worth remembering if `electron-builder` is ever bumped to v27+,
since the flat and nested shapes are not interchangeable within one version.

None of this does anything without credentials in the environment —
`notarize: true` specifically logs a warning and skips rather than failing
when unset, which is what keeps `npm run dist` on a machine with no Apple
secrets (a fork, a fresh checkout on a Mac with no Developer ID certificate,
CI before the one-time setup above) building an ad-hoc signed dmg exactly as
before.

`.github/workflows/build.yml`'s "macOS signing + notarization secrets" step
imports the certificate into a keychain it creates itself, then exports
`CSC_KEYCHAIN` and `CSC_NAME` — plus `APPLE_API_KEY`, `APPLE_API_KEY_ID`,
`APPLE_API_ISSUER` and `APPLE_TEAM_ID` for notarization. It writes
**`CSC_LINK` and `CSC_KEY_PASSWORD` nowhere at all**, for the reason the
section above gives; if you find a description of this step that says
otherwise, that description is stale, not the step.

Each write is guarded on the value it needs being present (`APPLE_TEAM_ID` is
a literal rather than a secret, guarded on the certificate). The guard is
**not** about empty-versus-unset — every reader of these falsy-tests them, so
for this set the two are the same thing. It is about never leaving a
**half-set** environment, which app-builder-lib turns into an
`InvalidConfigurationError` when one of `APPLE_API_KEY`/`_ID`/`_ISSUER` is
present and another is not. A fork, or a rotated-away secret, therefore lands
on the ad-hoc fallback rather than a failed leg.

Two details of that step are load-bearing, and both were got wrong first:

- **`APPLE_API_KEY` is a filesystem PATH to the `.p8`, not the key's
  contents.** app-builder-lib passes it through untouched to
  `@electron/notarize`, whose typings read "File system path to the `.p8`
  private key" and which splices it into `xcrun notarytool --key <value>`.
  So the step base64-**decodes** the secret to `$RUNNER_TEMP/AuthKey.p8`
  (mode 600, wiped with the runner) and exports that path. Some
  electron-builder documentation shows a base64 body for this variable; for
  the pinned version, the code is what counts.
- **The "only if non-empty" helper must be `if/then`, not `[ -n … ] && …`.**
  GitHub runs the step as `bash -e`. The AND-list is exempt from errexit
  inside a function body, but the *function* then returns 1 for an empty
  value, and the call site is a plain simple command — so errexit kills the
  step. Measured with no secrets set — the case the step exists to tolerate,
  a fork or a secret rotated away — the `&&` form exits 1 immediately, taking
  the whole macOS leg down after the engine builds and before packaging, never
  printing the warning it was supposed to print.

The step is scoped to the macOS leg by an `if: runner.os == 'macOS'` on the
step itself, not by an `if:` on an env block, and that scoping is worth
keeping for two reasons. The literal one: it runs `security` commands that
exist only on macOS. The one that outlives this implementation: `CSC_*` is a
**shared namespace**, and electron-builder reads `CSC_LINK`/`CSC_KEY_PASSWORD`
for a **Windows** Authenticode certificate on the same matrix's other leg.
The variables this step writes today (`CSC_KEYCHAIN`, `CSC_NAME`) are read
only on macOS — by app-builder-lib's mac packager and signer, and `CSC_NAME`
also by `afterPack.cjs`'s darwin-gated hook — so nothing it writes could
reach `signtool`, and its body is bash, which that leg does not default to.
But anyone who later reaches for a `CSC_` variable in a shared step is one
keystroke from handing the Windows build an Apple `.p12`.

## The entitlements file

`build/entitlements.mac.plist` / `entitlements.mac.inherit.plist` grant three
keys, all of them Hardened Runtime keys: `com.apple.security.cs.allow-jit`
and `com.apple.security.cs.allow-unsigned-executable-memory` — what V8/Node
need to keep running under Hardened Runtime — and
`com.apple.security.device.audio-input`, the microphone.

**`com.apple.security.device.audio-input` is a Hardened Runtime entitlement,
and without it the signed app never asks for the microphone.** Apple's
Hardened Runtime page lists it under *Resource Access*, beside camera,
location and Apple events — the same key doubles as an App Sandbox key,
which is how an earlier revision of this section came to say it was *only*
that and to instruct the reader not to add it. The consequence was the
field report against the signed v0.19.1–v0.20.1 builds: "no permission
request, and the app gets no mic". A hardened process that lacks the key is
refused by TCC before any prompt is shown — `askForMediaAccess` resolves
`false` while `getMediaAccessStatus` stays `not-determined` (a real refusal
by the singer moves it to `denied`; that difference is what the `mic` line
in the app log now records), and CoreAudio input delivers silence to the
spawned `singz-analyze live-input`. `NSMicrophoneUsageDescription` is still
required — it is the text of the prompt — but it does not stand in for the
entitlement. The earlier claim that the mic "was checked against exactly
this before wiring hardened runtime in" was true of a build that could not
show the problem: every local build on the dev Mac is ad-hoc signed
(`codesign -dv` reports `flags=0x2(adhoc)` and no `runtime`), and an ad-hoc
signature is never held to this key. Only a Developer ID build carries the
`runtime` flag, and CI is the only thing that makes one.

The key is in **both** files on purpose. electron-builder hands
`entitlements.mac.plist` to the main executable alone and the inherit file
to every other Mach-O `@electron/osx-sign` finds under `Contents/` — the
helper apps, the frameworks, and the vendored engines under
`Resources/engines/` (`singz-analyze`, the lyrics engines `llama-server` and
`crispasr`, `singz-capture.node`), each signed with the `runtime` flag. The training microphone is opened by a
child process (`singz-analyze live-input`, spawned by
`src/main/audio-input.ts`), the pitch strip's `getUserMedia` by Chromium's
audio service, and the Settings meter by the addon loaded into main. Which
signature TCC holds to the entitlement — the process opening the device or
the app responsible for it — has not been measured here; with the key on
every signature it does not matter.

To check a signed build rather than trust this page:

```bash
codesign -dv --entitlements - --xml /Applications/SingZ.app 2>&1 | grep -E 'flags=|audio-input'
codesign -d --entitlements - --xml /Applications/SingZ.app/Contents/Resources/engines/singz-analyze | grep audio-input
```

The first line should show `flags=0x10000(runtime)` and the key; the second
should show the key on the child too. On a singer's machine the evidence is
the app log's `mic` line (a refusal with the status still `not-determined`)
and, if they can run it, `log show --predicate 'subsystem == "com.apple.TCC"'
--last 10m` around a mic attempt, where tccd names the missing entitlement
outright.

Two things this deliberately does *not* carry, and why adding them by reflex
would be wrong:

- **No App Sandbox entitlements** (`com.apple.security.app-sandbox` and its
  exceptions). Those apply to the `mas` (Mac App Store) target; this is
  `dmg` (direct distribution). Copying an App Sandbox guide's entitlements
  file here would sandbox an app that was never built for the sandbox.
- **No `disable-library-validation`.** The desktop now packages and loads the
  native Node-API module `Contents/Resources/engines/singz-capture.node`.
  electron-builder must sign that nested Mach-O with the same Developer ID
  team as the containing app; Hardened Runtime's library validation then
  allows the packaged Electron process to load it without weakening the app's
  entitlements. The addon is an explicit `extraResources` input even though
  `npmRebuild: false` and there is no `binding.gyp`, so neither setting is
  evidence that the desktop is native-code-free.

## Signing has run twice; the native addon adds a release load gate

Superseding the "first real run is unverified" note that stood here: it is
verified for the signing/notarization pipeline and the then-vendored
subprocesses, on both a local build and on CI.

**Locally** (2026-08-29): a `--mac --arm64` build signed, notarized and
stapled. Verified the way a downloader experiences it rather than by trusting
the log — `codesign --verify --deep --strict` passes, `xcrun stapler validate`
passes, and `spctl -a -t exec -vv` reports `accepted` /
`source=Notarized Developer ID` both on the app and on the app inside a
quarantined, mounted dmg.

**On CI**, run 33243835099: `1 identity imported`, then
`notarization successful` twice — once per architecture — producing signed,
notarized `SingZ-<version>-mac-x64.dmg` and `-mac-arm64.dmg`.

Those two proving runs predate `singz-capture.node`, so they do not prove its
Hardened Runtime load. Release acceptance now also requires launching a real
Developer ID-signed, notarized SingZ build and opening Settings → Audio until
the **Microphone** picker lists the native input devices with their channel
counts. That picker is populated only by the packaged addon's `inputDevices`
export through the real app process, so success
proves the same-team nested signature passes library validation; the separate
Chromium microphone picker and a signature-only check do not. The existing
capture package checks remain complementary:
`capture-addon-signed-mac.cjs` verifies signed-Mach-O identity and tamper
rejection in the ad-hoc CI package, while `capture-addon-smoke.cjs` verifies
the exports and device-inventory result shapes. Neither should be described
as a Developer ID load unless it ran through the notarized packaged app.

The subprocess risk this section used to flag did **not** materialize.
`electron-builder` deep-signs the whole bundle including the vendored
executables under `extraResources` — on every proving run those were
`whisper-cli` (the lyrics engine then) and `singz-analyze` — and Apple's
notary service accepted them without complaint. Whisper has since been
replaced by `llama-server` and `crispasr`, signed the same way; no tagged
release had carried them when this was written, so their first notarized
release is the one to watch. The capture addon joins that signed bundle now,
but unlike a spawned executable it must also pass the real-app load gate
above. A notary rejection names the failing
path under `engines/` ("not signed with a valid Developer ID certificate" /
"missing a secure timestamp"), and electron-builder logs that output to the
job log either way — still the first place to look.

What DID bite on the way there is recorded above: the `CSC_LINK` keychain-
password bug, and a dangling absolute symlink in the bundle when packaging
from a git worktree (`vendor/darwin-<arch>/whisper-cli` was a link to the main
checkout, and `codesign --strict` rejects it — see the note in `docs/PROJECT-RULES.md`).
The trap outlived whisper: it applies to whichever third-party engines a
worktree links from main, today `llama-server` and `crispasr`, and what
defuses it is `scripts/afterPack.cjs` copying every linked engine into the
bundle before signing (`materializeLinkedEngines`).

The dmg itself is neither signed nor stapled, and that is expected:
electron-builder notarizes and staples the `.app`, then builds the dmg around
it. `spctl` on the dmg says `rejected / source=no usable signature` while the
app inside is `accepted` — which is what a downloader's Gatekeeper actually
evaluates, confirmed by the quarantined-mount test above. `dmg.sign` is
`false` by default for a reason electron-builder states outright: signing it
"will lead to unwanted errors in combination with notarization requirements".


## Native GPUI package

`scripts/package-gpui-macos.py` emits an app, an adjacent `.dmg`, and an
app manifest. Run it with Python 3.11 or newer and the required `--runtime-dir`,
`--engines-dir`, `--font-license-dir`, and `--output` arguments. The runtime
must already be built; this script does not build or download dependencies.
Stage the release `singz-gpui-torrent` and `torrent-notices/` with
`scripts/build-gpui-torrent.py --output-dir "$runtime"`. Build the site helper
from `native/torrent/gpui/site` with CMake Release and `SINGZ_SITE_TEST_HOOKS=OFF`,
then install it as `$runtime/singz-gpui-site`. The native release workflow runs
both builds. A package intentionally built without downloads uses
`--without-song-downloads` and a runtime with neither helper nor the notices.
The WebKit helper requires macOS 14 or later. The bundle records the highest
minimum macOS version required by any of its Mach-O files, and the packager
refuses a file that needs more than macOS 14. `build-gpui-native.py` and the two
engine scripts set that deployment target; rebuild an older helper or engine.

For local Developer ID packaging, use the wrapper's unlocked keychain with one
provisioned Developer ID Application identity. Run from the checkout root
with a fresh output path and the two native inference engines staged in
`vendor/native-engines`.

```sh
mkdir -p dist
scripts/with-apple-secrets.sh /usr/bin/env -u SINGZ_MAC_P12 -u SINGZ_MAC_P12_PASSWORD \
  python3.13 scripts/package-gpui-macos.py --require-developer-id \
  --runtime-dir experiments/gpui-player/target/release \
  --engines-dir vendor/native-engines --font-license-dir experiments/gpui-player/assets \
  --output 'dist/SingZ Preview.app'
```

This command uses the pre-provisioned identity and the wrapper's private API
key file. It passes only the file path and public identifiers to
`notarytool`. Keep shell tracing off. The two environment removals prevent
the packager's separate CI p12 import path from putting a passphrase in a
child command line. Missing signing or notary credentials fail the command.
Use `--ad-hoc-sign` outside the wrapper for a local ad hoc DMG.

The packager signs nested code before the outer bundle. Developer ID
signatures use hardened runtime and secure timestamps. The torrent and
site helpers also use hardened runtime in local ad hoc builds. Their signing
identifiers end in `.torrent` and `.site` and both have empty entitlements.
The audio helper and app retain their microphone entitlement.
The app is notarized and stapled before constructing the image. The image
is then signed, notarized and stapled. The manifest hashes the final stapled
app bytes and reports `optionalFeatures.songDownloads`.

For the Gatekeeper release gate, quarantine a copy of the completed dmg,
mount it, and run the following with the mounted application path:

```sh
spctl -a -vv -t open --context context:primary-signature <mounted-app-path>
```

Also verify the app with `codesign --verify --deep --strict <mounted-app-path>`.
Validate the staples with `xcrun stapler validate` on both the DMG and the
mounted app. Inspect each downloads helper with `codesign -dv --verbose=4`,
`codesign -d --xml --entitlements -` and `otool -L` to confirm its identifier,
hardened runtime, empty entitlements and system-only dependencies.
