# Shipping SingZ on iOS

TestFlight and the App Store both take the same `.ipa`, exported with
`export_method: app-store` and built once per run by
[`mobile/ios/fastlane/Fastfile`](../mobile/ios/fastlane/Fastfile). That IPA is
**not** the sis-motors.ru sideload build — that one is ad-hoc-signed and
installs over `itms-services://`; this one is App Store-signed and is only
ever valid inside App Store Connect. Two different certificate types, two
different pipelines; invoke the user-global `ship-ios-ipa` skill by name for
the other one.

## Local signing: dedicated SingZ keychain

Always use `~/Library/Keychains/singz-ios-signing.keychain-db` for local iOS
signing, including physical-device Metro debug builds. Its independent
password is the `singz_keychain_password` entry in the shared SOPS store
`.keys/secrets.enc.yaml` beside the main checkout. Do not use or request the
Mac login-keychain password. Do not substitute `MATCH_PASSWORD` (the signing
repo) or `mac_p12_password` (a certificate export).

Run signing commands through `scripts/with-apple-secrets.sh`. It writes the
keychain password into a mode-600 temporary file referenced by
`SINGZ_SIGNING_KEYCHAIN_PASSWORD_FILE`, exports the dedicated path as
`SINGZ_SIGNING_KEYCHAIN_PATH`, and deletes the temporary file on exit. The
password value is not exported into Xcode's script-phase environment.
Fastlane runs `scripts/prepare-ios-keychain.py` before importing assets,
reads that file into the match action's `keychain_password` option, and
imports into the dedicated keychain. After import, Fastlane explicitly runs the helper with `--authorize` to
configure the dedicated signing-key partition list for Apple tools and codesign;
this does not rely on match detecting partition-list support correctly. The preparation helper puts the dedicated
keychain first in the search list, retaining every other entry and their order
without changing the default keychain;
local archives also pin codesign to the dedicated keychain.

Physical-device screenshot and navigation checks must stay silent. Pause
playback, set the transient backend master gain to zero, and mute Training
cues before exercising screens. Repeat this after reloads or loading a song,
which can restore its saved gain. Do not change the singer's saved volume or
Training preferences for QA. Verify audio headroom offline; audible device
playback requires an explicit request.

For a physical-device Metro session:

```bash
scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios debug_signing'
# Start Metro from mobile/ (default port 8081), then build Debug with:
# CODE_SIGN_STYLE=Manual
# PROVISIONING_PROFILE_SPECIFIER="match Development io.s-dev.singz"
# CODE_SIGN_IDENTITY="Apple Development" DEVELOPMENT_TEAM=USJ7H3X44X
# OTHER_CODE_SIGN_FLAGS="--keychain $HOME/Library/Keychains/singz-ios-signing.keychain-db"
```

Before a direct Xcode build, run the preparation helper through the secrets
wrapper if the dedicated keychain is locked. Always select the dedicated
keychain explicitly for direct codesign/Xcode commands. The development
profile is only for Metro debugging; OTA shipping remains ad-hoc and must
include every enabled registered device. GitHub Actions retains its separate
temporary keychain and generated password.

If `singz_keychain_password` is absent or cannot be decrypted, report that
specific prerequisite instead of falling back to the login keychain or a GUI
prompt. Generate and save a new password only when creating a new keychain;
never silently rotate an existing keychain's stored password.

## What the API cannot do

Apple's own docs say it outright: *"Don't use this API to create new apps;
instead, create new apps on the App Store Connect website."* The app record —
the bundle ID's entry in App Store Connect, with its own numeric Apple ID —
is a one-time, by-hand step, the same wall Android's Play Console has for the
very first bundle (see [ANDROID-RELEASE.md](ANDROID-RELEASE.md)). Everything
after that — builds, TestFlight distribution, submitting for review, the
store listing text — is scriptable and lives in CI.

The other wall is *why* App Review said no. The API shows that a submission
was rejected, but not the reviewer's message or the guideline they cited. See
[When App Review says no](#when-app-review-says-no).

## One-time setup (do this once, by hand, in App Store Connect)

The bundle ID is `io.s-dev.singz` — **not** `com.lexasoft.singz`, which
Android and the desktop app both still use. iOS ended up on a different one
because `com.lexasoft.singz` was already registered as an explicit App ID
under a different, since-expired-membership Apple ID (discovered the hard
way: App Store Connect's "New App" bundle ID dropdown simply didn't list it,
and manually registering it explicitly failed with "An App ID with
Identifier … is not available" — bundle IDs are unique across *all* Apple
Developer accounts, not just one team). `io.s-dev.singz` is free and
registered fresh under this team.

1. **Register the App ID.** Certificates, Identifiers & Profiles →
   Identifiers → **+** → App IDs → **Continue** → type **App** → **Continue**.
   Description: anything ("SingZ"). Bundle ID: **Explicit** (not
   Wildcard — a wildcard ID can't be selected for an App Store provisioning
   profile or App Store Connect's app-creation dropdown), `io.s-dev.singz`.
   **Capabilities: leave everything unchecked** — nothing in the app is
   gated behind a portal capability (no `.entitlements` file exists in
   `mobile/ios/`, no `SystemCapabilities` block in the `.pbxproj`; mic,
   background audio and document browsing are all plain `Info.plist`
   declarations). **Continue** → **Register**.

2. **Create the app record.** App Store Connect → Apps → **+** → New App.
   Platform iOS, name "SingZ" (or whatever is free — the *listing* name
   lives in `mobile/ios/fastlane/metadata/*/name.txt` and can differ),
   primary language, bundle ID `io.s-dev.singz` (now selectable in the
   dropdown from step 1), SKU (anything stable, e.g. `singz-ios`).

3. **Generate an App Store Connect API key.** Users and Access → Integrations
   → App Store Connect API → Team Keys → **+**. Role: **App Manager** (enough
   to upload builds, manage TestFlight and submit for review; Admin also
   works). This gives you three values, and the `.p8` file downloads **once**
   — losing it means generating a new key, not re-downloading the old one:
   - **Issuer ID** (shown on the same page, one per team)
   - **Key ID** (shown next to the key you just made)
   - The `.p8` file itself (`AuthKey_<KeyID>.p8`)

   This key is *also* what macOS desktop notarization uses — see
   [MACOS-SIGNING.md](MACOS-SIGNING.md). One key, two consumers; no need to
   make a second one.

4. **Mint the certificate and profile with `match`.** No Keychain Access
   export, no CSR, no `.p12` juggling — `match` creates the Apple
   Distribution certificate and the App Store provisioning profile, encrypts
   them, and commits them to a private repo
   (`lexasoft123/singz-ios-certs`, already created; the URL lives in
   `mobile/ios/fastlane/Matchfile`).

   The credentials live in a **SOPS-encrypted store** rather than loose
   files — see [The local secret store](#the-local-secret-store) below for
   how it was made and how to read it. With that in place:

   ```bash
   cd mobile/ios && bundle install
   cd - && scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios certs'
   ```

   This mints **one** Apple Distribution certificate and **two** profiles
   from it — App Store and Ad Hoc — and pushes all three encrypted to the
   certs repo. One certificate for both on purpose: Apple caps Distribution
   certificates per team, so match reuses rather than minting a second.

   It is the **only** command that may create signing assets, and it never
   runs in CI — the lane refuses outright when `$CI` is set, and is absent
   from the workflow's lane choices. A CI job that mints a certificate on
   every run is the documented way a team hits that cap and then cannot ship
   until somebody revokes one by hand. CI runs `match` readonly: it fetches
   what this command created and nothing else.

   Re-run it when a certificate expires (yearly), when a new machine needs
   the identity, or after registering a device (below) — on a new machine it
   is the same one command with the same `MATCH_PASSWORD`, which is the
   whole point of match over hand-exported `.p12` files.

## Ad-hoc builds for the install page

`https://sis-motors.ru/singz/` serves an IPA over `itms-services://` (see the
`ship-ios-ipa` skill). That build used to be **development**-signed, because
this Mac had no Distribution certificate; it does now, so ad-hoc — the
mechanism actually intended for this — is available.

Ad-hoc installs only on UDIDs registered with the team, so a new phone is two
commands:

```bash
scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios add_device udid:<UDID> name:"<whose phone>"'
scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios certs'
```

The second is not optional: registering a device does **not** retroactively
change existing profiles. `certs` passes `force_for_new_devices: true` for
the ad-hoc type so the re-run actually regenerates the profile instead of
handing back the stale one — and a profile that silently covers no devices
looks identical to a good one until an install fails on the phone. Check it:

```bash
security cms -D -i ~/Library/Developer/Xcode/UserData/Provisioning\ Profiles/<uuid>.mobileprovision \
  | plutil -extract ProvisionedDevices json -o - -
```

For a phone plugged into this Mac, its UDID is
`xcrun devicectl list devices --json-output /tmp/d.json` then the
`hardwareProperties.udid` field — **not** the Identifier column that command
prints, which is a CoreDevice UUID and is not what provisioning uses.

Build one with `fastlane ios adhoc` (needs `SINGZ_IOS_BUILD_NUMBER` set —
there is no CI run number locally):

```bash
SINGZ_IOS_BUILD_NUMBER=<n> scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios adhoc'
```

## Build-time signing traps (each of these cost a build)

The lanes override signing on the **xcodebuild command line** (`xcargs`)
rather than writing it into `project.pbxproj`. The project stays on
automatic *development* signing, which is what Xcode and the sideload build
want; the lanes need manual signing against a match profile. Overriding
means neither has to win, and a failed CI job never leaves half a run number
written into the project.

Three things about that, all measured here rather than reasoned about:

- **`build_app` has no `build_number` option.** Passing one fails the lane
  before compiling anything ("Could not find option 'build_number'"). The
  build number is stamped temporarily into the app project only;
  `Info.plist`'s `CFBundleVersion` uses `$(CURRENT_PROJECT_VERSION)`,
  so it flows through. (`increment_build_number` is the other route, and it
  rewrites `project.pbxproj`; this lane restores the original after the archive.)
- **xcodebuild command-line overrides cannot express conditional settings.**
  `CODE_SIGN_IDENTITY[sdk=iphoneos*]=Apple Distribution` is split on the
  first `=`, so the name becomes `CODE_SIGN_IDENTITY[sdk` and the value
  `iphoneos*]=Apple Distribution` — which surfaces as the genuinely
  baffling "No certificate for team 'USJ7H3X44X' matching
  `'iphoneos*]=Apple Distribution'` found". Only the plain form works.
- **Without `CODE_SIGN_STYLE=Manual` the archive hunts for a *development*
  profile** and fails with "No profiles for 'io.s-dev.singz' were found …
  Automatic signing is disabled and unable to generate a profile". Note it
  says *App Development*: the project's own
  `CODE_SIGN_IDENTITY[sdk=iphoneos*]` is `iPhone Developer`, so a perfectly
  good distribution profile sitting right there is not what it asked for.

Also: **`pod install`, never `bundle exec pod install`.** From `mobile/ios`
bundler resolves the fastlane-only `Gemfile` this pipeline added and dies
with "can't find executable pod for gem cocoapods".
`scripts/worktree-setup.sh` is the repo's one definition of how pods get
installed and it uses the bare command with a UTF-8 `LANG`; CI does the same.

**An `npm ci` in an existing worktree breaks the iOS build, and the error
names neither npm nor the cause.** react-native-audio-api's prebuilt static
libs (`libogg.a`, `libopus.a`, `libvorbis*.a`, plus the ffmpeg xcframeworks)
are **not in its npm tarball** — its podspec's `prepare_command` fetches them
via `scripts/download-prebuilt-binaries.sh`, which CocoaPods runs when it
first integrates the pod and skips for one it has already integrated. So
`npm ci` deletes them and neither a re-run of `npm ci` nor a subsequent
`pod install` puts them back; the archive fails with "Build input files
cannot be found: …/external/iphoneos/libogg.a" and five siblings. Restore
them directly:

```bash
(cd mobile/node_modules/react-native-audio-api && ./scripts/download-prebuilt-binaries.sh ios)
node mobile/scripts/patch-audio-api.js          # npm ci reset the patched sources too
(cd mobile/ios && LANG=en_US.UTF-8 pod install) # MUST come after the download
```

**The order of those three matters and getting it wrong fails at the
linker, not at the download.** The same tarball carries the ffmpeg
xcframeworks (`external/ffmpeg_ios/libav*.xcframework`), and the podspec
declares them as `vendored_frameworks`. CocoaPods records vendored
frameworks that exist *at pod-install time*, so a `pod install` that ran
while `ffmpeg_ios/` was absent produces a Pods project that never links
them — and the build then compiles cleanly all the way through and dies in
`ld` with a wall of undefined `_av_*` symbols (`av_frame_alloc`,
`av_dict_set`, `avcodec_*`) referenced from `libRNAudioAPI.a`, which reads
like a broken audio-api release rather than a stale project file. Download
first, `pod install` second.

`patch-audio-api.js` is idempotent and reports "already applied" when there
is nothing to do. CI is unaffected by any of this: it installs into an empty
tree, so CocoaPods integrates the pod for the first time, the
`prepare_command` fetches the binaries, and the ordering resolves itself.

## App Privacy, export compliance, and the other console-only answers

fastlane cannot set these. They are one-time, but a submission is refused
until they are done — and the refusal arrives at the very last API call,
after the binary and metadata have already gone up.

**App Privacy → "Data Not Collected".** The first question ends the form.
The reasoning, so it is not re-derived (and can be defended if queried):

- There are no analytics, crash-reporting, ads or attribution SDKs in the
  dependency tree at all.
- Five outbound hosts, none of them ours: Google's OAuth and Drive endpoints
  (the user reaching their *own* account — data flows onto the phone),
  `lrclib.net` for a lyrics lookup, and `github.com` for the model download.
  There is no SingZ server, so there is nowhere to collect anything to.
- The microphone is analysed in memory and never recorded —
  `mobile/src/training/mic.ts` has no write, upload or fetch path.
- Apple's own rule is the decisive one: data processed only on the device
  and not sent off it is **not** collected.

`docs/PLAY-LISTING.md` § Data safety reaches the same answer on Google's
form; keep the two consistent.

**Saving is not publishing.** App Privacy has a separate **Publish** button,
and until it is pressed Apple treats the answers as absent —
"You must have published answers to your app's data usages", raised at
submission time. This cost one full release run.

**Export compliance is declared in the binary, not the console.**
`ITSAppUsesNonExemptEncryption = false` is in `mobile/ios/SingZPlayer/Info.plist`.
The app implements no encryption: CommonCrypto/CryptoKit appear only for
SHA-256 and MD5 *hashing* (audio-route identity, cache currency), and all
networking is the OS's own HTTPS. Without that key App Store Connect asks on
every upload, and — worse — answering it through the API mid-submission makes
Apple **reprocess the build**, which breaks the submission that is already in
flight.

**Also console-only:** category (Music), the age-rating questionnaire (all
"None" — SingZ lands at 4+), pricing and availability. `copyright.txt` in the
metadata tree covers the copyright string, which is otherwise a
"missing required attribute 'copyright'" failure at submit time.

## The local secret store

`.keys/secrets.enc.yaml`, encrypted with [SOPS](https://github.com/getsops/sops)
to the age key at `~/.config/sops/age/keys.txt`. It holds the API key id, the
issuer id, the `.p8` body, the match passphrase, the App Review contact
(`review_*`) the dedicated signing-keychain password (`singz_keychain_password`),
and the Developer ID `.p12` export password
(`mac_p12_password`, for a local signed macOS build — nothing reads it
automatically; CI signs from its own repo secret. See
[MACOS-SIGNING.md](MACOS-SIGNING.md)), and optionally an Apple ID login
(`apple_id` and `apple_id_password`, used only by `review_messages`; see
[When App Review says no](#when-app-review-says-no)). Rules are in `.sops.yaml`
at the repo root; only values are encrypted, so `git diff` and a glance still
show the structure.

`scripts/with-apple-secrets.sh <command>` decrypts it, exports
`APP_STORE_CONNECT_API_KEY_ID`, `APP_STORE_CONNECT_API_ISSUER_ID` and
`MATCH_PASSWORD` — plus `SINGZ_REVIEW_*`, `SINGZ_MAC_P12_PASSWORD` and
`SINGZ_APPLE_ID` when the store carries them — writes the `.p8` to a mode-600 temp file pointed at
by `SINGZ_ASC_KEY_PATH` (and any Apple ID password to a second one, pointed at by `SINGZ_APPLE_ID_PASSWORD_FILE`), runs the command, and deletes the temp files on the
way out, so no secret reaches a shell history, a process argument list, or a
file that outlives the command. The wrapper also exports `SINGZ_SIGNING_KEYCHAIN_PATH` and a mode-600 password-file path,
`SINGZ_SIGNING_KEYCHAIN_PASSWORD_FILE`, for the dedicated local signing keychain.
The script's own header is the list of
record; keep it and this sentence in step.

Read a value by hand with `sops -d .keys/secrets.enc.yaml`. Edit or rotate
one with `sops .keys/secrets.enc.yaml`. Add a second machine or person by
putting their age public key in `.sops.yaml` and running
`sops updatekeys .keys/secrets.enc.yaml` — no re-entry of the secrets.

Two things about it that are deliberate:

- **The ciphertext is NOT committed.** `.keys/` is in `.gitignore` *and*
  `.git/info/exclude` (the latter covers every worktree immediately, which
  the tracked file cannot until it is merged). SOPS output is safe to commit
  in principle, but this repo is public and Apple hands out a `.p8` exactly
  once. Encrypted *and* untracked.
- **`SOPS_AGE_KEY_FILE` is set explicitly** by the helper. Measured here:
  sops does not fall back to the default age key path on its own — it
  reports only the `SOPS_AGE_*`/SSH locations and fails to decrypt.

## Set the CI secrets

Local runs need no secrets — the Fastfile reads `.keys/AuthKey_<KeyID>.p8`
directly, and git auth comes from your existing `gh` login (run
`gh auth setup-git` once if a `git push` to the certs repo ever prompts).
CI has neither, so it gets five secrets:

```bash
gh secret set APP_STORE_CONNECT_API_KEY_ID --body "<KeyID>"
gh secret set APP_STORE_CONNECT_API_ISSUER_ID --body "<IssuerID>"
gh secret set APP_STORE_CONNECT_API_KEY_BASE64 < <(base64 -i .keys/AuthKey_<KeyID>.p8)
gh secret set MATCH_PASSWORD --body '<your match passphrase>'

# Read access to the private certs repo. A fine-grained PAT scoped to
# lexasoft123/singz-ios-certs with Contents: Read-only is enough — match is
# readonly in CI and never pushes.
echo -n "lexasoft123:<PAT>" | base64 | gh secret set MATCH_GIT_BASIC_AUTHORIZATION
```

The `release` and `submit` lanes need the App Review contact — and so, once
`TESTFLIGHT_GROUPS` is set, does **every `v*` tag**, because the widened
`beta` path sends Apple a Beta App Review contact too. That check runs before
the archive, so a missing or rotated `SINGZ_REVIEW_*` secret fails the tag
run at the top rather than an hour in. The contact is a real
person's name, phone and email and so is NOT in the tracked metadata tree —
locally it comes from the SOPS store via `scripts/with-apple-secrets.sh`, and
CI gets it as four more secrets:

```bash
gh secret set SINGZ_REVIEW_FIRST_NAME --body "<first>"
gh secret set SINGZ_REVIEW_LAST_NAME  --body "<last>"
gh secret set SINGZ_REVIEW_PHONE      --body "<phone>"
gh secret set SINGZ_REVIEW_EMAIL      --body "<email>"
```

That is nine secrets instead of the seven the hand-managed approach needed,
and — the reason this matters more than the count — **the profile name is
never written down anywhere**. `match` exports it into
`sigh_io.s-dev.singz_appstore_profile-name`, which the `archive` lane reads,
so regenerating or renaming the profile cannot leave CI pointed at a name
that no longer exists.

A provisioning profile expires yearly and a certificate expires after (by
default) one year too — when either does, `fastlane ios validate` starts
failing with a clear "profile has expired" / "certificate has expired"
message from Apple; regenerate that one thing and re-export it, no need to
touch the others.

## What CI does with them

`.github/workflows/ios.yml`:

- **A `v*` tag** builds, uploads to **TestFlight**, and — when the
  `TESTFLIGHT_GROUPS` repo variable names a group — sends the build to
  **Beta App Review** for that group, so the people on the public TestFlight
  link actually receive what the release notes just promised them.
  The `ship` lane then submits the same processed build for **App Store
  review**, even if no external group is configured. The version releases
  automatically as soon as Apple approves it.

  `TESTFLIGHT_GROUPS` is a **variable, not a secret** (a group name is not
  sensitive, and an unset secret is indistinguishable from an empty one at
  the point of use). It is comma-separated, and each name must already exist
  in App Store Connect — today it is `External Testers`, the group whose
  public link is the one README.md hands out. With it unset the job uploads
  for internal testers only and says so in the log; widen that build later
  with the `beta_external` lane rather than re-tagging.

  The cost of widening is that the job now **waits for Apple's processing**
  (15–60 min, nothing in CI can shorten it). It has to: Apple cannot
  distribute a build that is still processing. Before this the tag job
  finished in ~8 min and left the widening to somebody remembering.

- **Manual dispatch** lets you choose:
  - `validate` — checks the App Store Connect key and the two `match`
    secrets, the version match, and actually fetches the certs. Ships
    nothing. It does **not** touch the four `SINGZ_REVIEW_*` secrets: only
    the submitting lanes read those, so a green `validate` does not prove a
    submission will not stop on a missing contact.
  - `ship` — what the tag runs: TestFlight upload, processing, App Store review.
  - `beta` — TestFlight only, without App Store submission.
  - `beta_external` — widen an **already-uploaded** build to the external
    group without rebuilding. Pass its number in the `build` input.
  - `submit` — send an **already-uploaded** build to App Store review. This
    is the one to use after a tag has built the binary: it produces no
    second binary. Pass the tag build's number in the `build` input — a
    dispatch draws its own `run_number`, which is *not* the tag run's.
  - `release` — archives a fresh binary **and** submits it. Against a tag
    that has already been built this leaves two build numbers for one
    version; prefer `submit` there.
  - `metadata` — pushes the store listing text only, no binary.

  `ship`, `submit` and `release` submit with `automatic_release: true`.
  Submitting through these lanes authorizes publication after Apple approval. If review
  submission fails after upload, retry `submit` with the existing build
  number rather than rebuilding. Beta App Review is separate from App
  Store review and only controls external testing.

  The lanes are `beta`/`release` rather than the more obvious
  `testflight`/`appstore` because those two are the names of fastlane
  *actions* — a lane shadowing an action is something fastlane warns about
  by name, and it leaves which one a bare invocation resolves to up to
  context. `certs` is deliberately not among the choices: CI must never mint
  a certificate (see step 4).

Every lane starts by checking `MARKETING_VERSION` in
`mobile/ios/SingZPlayer.xcodeproj/project.pbxproj` against the root
`package.json` version and refuses to build on a mismatch — for a test
pre-release (`0.27.0-test1`) it compares against the `major.minor.patch` prefix,
and only `validate` and `cache_warm` accept one; every lane that ships refuses
it. That field is still hand-bumped (see the root `docs/PROJECT-RULES.md`), CI
only refuses to ship a stale one.

The **build number** (`CURRENT_PROJECT_VERSION`) is *not* hand-bumped for
this path — the workflow passes `github.run_number`. That counter is
**per-workflow, not repo-wide**: it starts at 1 for any newly added
workflow, and ios.yml's first runs were numbered 1, 2, 3 while this repo had
hundreds of Action runs across the other five workflows. (Earlier revisions
of this page, of `docs/PROJECT-RULES.md` and of the Fastfile all claimed it never went
backwards "across the whole repo's Action history". It was wrong in all
three.)

**So bumping `MARKETING_VERSION` is not optional before the first CI upload
of a version that was ever hand-uploaded.** Apple scopes build-number
ordering to one `CFBundleShortVersionString`, and 0.19.0 reached build 33
through hand-driven local uploads — so the first CI `beta` against 0.19.0
would have offered build 4 and Apple would have refused it. A fresh version
train accepts a low build number happily, which is why the fix is a version
bump rather than a build-number override. Past that one seam no build number
is typed by hand here.

## Store listing text

Lives in `mobile/ios/fastlane/metadata/<locale>/` (`en-US`, `ru` — Apple's
locale codes, not always Android's: Russian is `ru` here, `ru-RU` under
`mobile/android/fastlane/metadata/android/`).
`scripts/store-notes.cjs` writes `release_notes.txt` in every locale it
finds a directory for, from the same `<!-- store:LOCALE -->` blocks in
`docs/release-notes/v<version>.md` that already feed Android's Play
changelog — one block, both stores, so write it assuming either audience
reads it (a wording that's only true on one platform, e.g. naming an
OS-specific capture path, is wrong on the other one's listing).

When a release is genuinely not the same release on both phones, add
`<!-- store:LOCALE:ios -->`, which REPLACES the shared block for the App
Store and TestFlight and changes nothing on Play. Reach for it only then:
the shared block is the default precisely so one claim cannot drift into two
wordings. 0.19.1 is the case that forced it — an Android capture rewrite and
a minSdk raised to Android 9, neither true of iPhone, and the shared text was
on its way into `upload_to_app_store(submit_for_review: true)` saying "SingZ
needs Android 9 now". Naming another mobile platform is review guideline
2.3.10, and that was the iPhone app's first submission. `external_changelog`
feeds TestFlight's "what to test" from the same file, so the override covers
both. The `:ios` blocks are stripped from the GitHub Release body by the
workflows; only the shared ones appear there.

`name.txt`, `subtitle.txt`, `description.txt`, `keywords.txt`,
`privacy_url.txt` and `support_url.txt` are static-ish and edited by hand —
run the `metadata` lane after changing any of them.

**Screenshots go up through `scripts/push-ios-screenshots.rb`, not fastlane.**
`deliver` uploads every staged file into *every* locale — 5 images became 10
per locale, measured twice, and `overwrite_screenshots: true` does not prevent
it — so the `metadata` lane passes `skip_screenshots: true` and the script owns
them instead. It deletes each locale's sets and re-uploads in filename order,
which is why they are named `01-`…`06-`: sorted filename order IS the order on
the storefront, and the first is what App Store search results show.

```bash
scripts/with-apple-secrets.sh bash -c \
  'cd mobile/ios && bundle exec ruby ../../scripts/push-ios-screenshots.rb ../../docs/ios-assets'
```

It must run under `bundle exec` from `mobile/ios` (that is where spaceship
resolves) and needs the API-key env the wrapper provides. Images live once in
`docs/ios-assets/`, beside `docs/play-assets/`; 1320x2868 registers as the
iPhone 6.9" slot, which is the only size App Store Connect now requires.
The first image, `01-poster.png`, is rendered rather than captured:
`scripts/make-ios-poster.sh` inlines `raw/hero-lyrics.png` (a Pro Max simulator
capture of this tree's Debug build, status bar overridden, LogBox silenced) into
`poster.tmpl.html` with headless Chrome. The rest are captures used as they are.

## When App Review says no

Two lanes, split by the credential each one needs:

```bash
scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios review_status'
scripts/with-apple-secrets.sh bash -c 'cd mobile/ios && bundle exec fastlane ios review_messages'
```

**`review_status`** runs on the API key, is read-only, and works anywhere
`beta` does. It lists every App Store version with its build and state, the
review submissions (a rejection shows up as `UNRESOLVED_ISSUES` with a
`REJECTED` item), and the newest TestFlight builds with their Beta App Review
state (`builds:<n>` sets how many, default 10). Check this first. "Rejected"
can mean the App Store *or* Beta App Review, and the two queues are
independent: 0.19.0 (33) was rejected for the store while the same build
passed Beta App Review.

**`review_messages`** prints the reviewer's messages and the guidelines they
cited. The public API has neither. Measured 2026-09-15: an API key gets 404
"resource does not exist" from both `/v1/resolutionCenterThreads` and
`/v1/reviewRejections`, and spaceship's own source says the same. spaceship
instead calls App Store Connect's internal `iris` endpoints, the ones the
website uses, and those need an Apple ID web session. The Apple ID and its
password come from the secret store (`apple_id`, `apple_id_password`; add
them with `sops .keys/secrets.enc.yaml`). The wrapper exports the Apple ID as
`SINGZ_APPLE_ID` rather than fastlane's `FASTLANE_USER`, because fastlane
actions read that as a default and every lane runs under the wrapper. The
password never becomes an environment variable at all: it is written to a
mode-600 file in the wrapper's temp directory (`SINGZ_APPLE_ID_PASSWORD_FILE`),
like the `.p8`. Every command the wrapper runs inherits its environment,
xcodebuild's script phases included, and Xcode writes that environment into
its build logs. Without the keys, fastlane asks
in the terminal instead (`apple_id:` names another account, and then the stored
password is not sent). It must be the real Apple ID password: app-specific
passwords do not open a web session. Even with the password stored, a 2FA code
is still asked for whenever the cached session under `~/.fastlane/spaceship/`
has expired, so the lane refuses to run on CI. It merges two thread lists:
the ones owned by a review submission, and the app's own list, which also carries binary and metadata rejections
that no submission owns. `json:<path>` (resolved against the repo root) keeps
the raw HTML bodies and reason objects.

`iris` is undocumented. If Apple renames a field, the lane prints the raw
reason object rather than nothing. A thread listing or a thread's messages
that fail to load are reported, and the lane goes on with the rest.

**A rejection keeps its submission open, and that blocks every new one.**
Apple allows one open review submission per platform, and `UNRESOLVED_ISSUES`
counts as open. deliver refuses to create another while one is
`WAITING_FOR_REVIEW`, `IN_REVIEW` or `UNRESOLVED_ISSUES`
(`deliver/lib/deliver/submit_for_review.rb:33` in fastlane 2.240.0). It only
finds out at the very end: after it has rewritten the editable version's text
and build and, in `release`, after an archive and up to an hour of Apple's
processing, leaving a second binary at Apple and nothing submitted. So
`submit` and `release` now ask first and refuse in seconds, naming the open
submission, before anything is built, uploaded or changed. Fix the problem,
then resubmit or cancel the open submission in App Store Connect
(Distribution ▸ App Review). Only after that can `submit build:<n>` (or
`release`, when the fix needs a new binary) send a new one.

### Incremental local archives

Native source mirrors preserve identical files and their timestamps; obsolete files
are still removed. Recreating unchanged headers invalidates every dependent object,
so the shipping preflight must not delete and recreate these mirrors.

The archive lane stamps `CURRENT_PROJECT_VERSION` into the app project for the
archive and restores the original file after success or failure. It never passes
a changing release number as a workspace-wide setting: those overrides enter
every CocoaPod's script environment and invalidate dependency tasks. JS bundling,
signing, and IPA export still run on each release.

JS-only shipping uses an immutable native archive under
`~/Library/Caches/SingZ/ios-native-archives/<native-input-hash>/SingZ.xcarchive`.
This cache survives output cleanup, worktrees, and separate checkouts. Override
its location with `SINGZ_IOS_NATIVE_CACHE`. Native sources, generated pod inputs,
installed dependency code, lockfiles, models, icons, Xcode/SDK versions, and project settings determine
the key; checkout paths and app build numbers are normalized. Native, dependency, or toolchain
changes select a new key and perform a full archive.

Each cache hit copies the archive into this checkout’s `build-ios/`, regenerates
the production Metro/Hermes bundle and its assets, stamps the requested build
number, signs, and exports using the current match profile. The shared snapshot
stays unchanged, so concurrent checkouts never overwrite each other's JS bundle.
Snapshots are published by directory rename after a complete native archive;
signature and executable hash verification reject a damaged snapshot. Missing or
invalid caches fall back to the normal native archive. Tests:
`node --test mobile/scripts/tests/{incremental-native-mirror,ios-native-inputs}.test.cjs`
and `ruby mobile/ios/fastlane/tests/app-build-number-test.rb`. Cached JS exports
retain Metro’s content-keyed transforms; they do not force a cache reset.

### TestFlight during an open App Store review

Release tags still upload to TestFlight and distribute to the configured external
tester groups while another version is awaiting App Store review. The `ship` lane
reports that store submission is deferred and leaves the existing review unchanged.
After that review closes, dispatch `submit` on the release tag with the uploaded
build number to submit the same binary without rebuilding. Manual `beta` dispatches
are always TestFlight-only. Explicit `submit` and `release` still refuse an open
App Store submission.

## Internal download feature

Torrent downloads are an internal iOS build feature. The Xcode build flag
`SINGZ_ENABLE_TORRENTS` is `1` in **Debug** and **AdHoc**, and `0` in the
ordinary **Release** configuration used by App Store and TestFlight lanes.
The `adhoc` lane selects AdHoc automatically; store lanes always select Release.
Use the ad-hoc lane for internal IPAs, rather than re-exporting a store archive.

CocoaPods links `SingzTorrent` and its static libtorrent closure only for Debug
and AdHoc. Metro resolves the optional feature to a dependency-free disabled
module for store builds, omitting its screens, provider scripts, and request
implementation. A direct import bypassing that boundary fails bundling. Normal
`npm start` development bundles keep the feature; standalone optimized internal
bundles need `CONFIGURATION=AdHoc SINGZ_ENABLE_TORRENTS=1`.

Archive cache keys include the configuration. Both rebuilt and reused archives,
and the exported IPA, are checked by `mobile/scripts/verify-torrent-build.cjs`:
store output must have flag `0` and no native module, provider/UI strings, or
feature resources; internal output must contain its native module and UI.
The verifier checks ASCII and UTF-16 strings in Hermes bundles. Run it manually:

```bash
node mobile/scripts/verify-torrent-build.cjs path/to/SingZ.ipa 0 # store
node mobile/scripts/verify-torrent-build.cjs path/to/SingZ.ipa 1 # ad-hoc
```
