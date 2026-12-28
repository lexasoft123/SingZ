# SingZ Box app updates: interface addendum

Date: 2026-12-17. Status: pinned for implementation. Scope: signed **app** updates with automatic rollback (option (c), step 1 of the decision record of 2026-12-15). System (A/B) updates are out of scope; only `kind` stays extensible.

Three workers build against this file. Where it says "pinned", do not change it without a new revision of this file. Where it says "measure", the number is a target to confirm.

| Worker | Repository | Owns |
| --- | --- | --- |
| M0 artifact | SingZ (public) | Image recipe, manifest tool, CI jobs, sections A and G |
| M1 updater | singz-box (private host repo) | `singz-box-updater`, units, launcher changes, sections B, C, D (host side), E |
| M2 app | SingZ (public) | Contract level 2 client, reports, idle policy, S23-S25 UI, sections D (app side), F |

Terms: **host** is the Debian system on the Box. **App** is the Electron UI container. **Audio host** is the second container from the same image. **Updater** is the new root service on the host. **Level** always means an integer that only grows. **Appliance user** is the one unprivileged host account that runs the containers; this file writes its name as `<USER>` and its uid as `<UID>` (the host repository holds the values; the image's internal user must have the same uid).

## 0. Decisions in one table

| # | Topic | Pinned |
| --- | --- | --- |
| 1 | Signature | minisign, Ed25519, prehashed mode, over the exact manifest file bytes |
| 2 | Keys on the Box | Up to 4 public keys in `/etc/singz-box/update-keys/`; any one may verify |
| 3 | Channels | `stable` (default), `test` (host opt-in), `dev` (local files only, never from the network) |
| 4 | Artifact | One `oci-archive` tar, zstd, at most 1.9 GiB, plus manifest and signature as release assets |
| 5 | Image selection | New file `/data/singz-updater/image.env`, read after `runtime.env`. The updater never rewrites `runtime.env` |
| 6 | Socket | `/run/singz-box-platform/control.sock`; directory from tmpfiles, socket from a systemd socket unit |
| 7 | Contract | Level 1 is today's wire format, frozen. Level 2 adds a `contract` field; the updater answers in the level the request states |
| 8 | Health | App reports `ready` and then `alive`; updater decides. 120 s to ready, 60 s stable |
| 9 | Recovery owner | During a trial: the updater only. Flag file `/run/singz-box-platform/trial` silences the crash-loop safety net |
| 10 | Staging | Host starts it by itself. `podman load` never starts while the app holds a busy lease |
| 11 | Install | `auto` by default: app asks after 30 min idle and a 60 s TV countdown. `confirm` is a setting |
| 12 | Trials | One automatic trial per version; a second only when the first was inconclusive |

## A. Release artifacts

### A.1 Assets

Assets are attached to the SingZ GitHub release of tag `v<version>`.

| Asset name | Content | Limit |
| --- | --- | --- |
| `singz-box-app-<version>-orangepi5plus-arm64.tar.zst` | Image archive | 1.9 GiB hard, 1.0 GiB target |
| `singz-box-app.json` | Manifest. Same name in every release (the version-free pointer) | 16 KiB |
| `singz-box-app.json.minisig` | Detached minisign signature of the manifest | 1 KiB |
| `singz-box-app-<version>-packages.txt` | `dpkg-query -W` inventory. Informational, not signed, not read by the Box | 1 MiB |

Rules:

- GitHub limits one release asset to 2 GiB (confirm in M0). The archive is never split. A build above 1.9 GiB fails in CI.
- Upload order is archive, then signature, then manifest. The manifest is the last asset, so its presence means the release is complete.
- Assets are immutable. CI never uses `--clobber` for these names. A wrong artifact is fixed by a new version.
- The Box job never creates the release. `build.yml` creates it with the notes; the Box publish job waits for it (poll every 30 s, up to 60 min) and fails if it does not appear.

### A.2 Archive format

| Property | Pinned value |
| --- | --- |
| Producer | `podman save --format oci-archive` of one image, one tag `localhost/singz-box:<version>` |
| Compression | zstd, level 19, window at most 2^27. Decoder runs `zstd -dc --long=27` |
| Platform | `linux/arm64` only |
| Identity | The image ID: SHA-256 of the image config blob, `sha256:<64 hex>`. Layer and manifest digests are not used |
| Load | The root updater opens the archive and runs `zstd -dc --long=27`; its output is the standard input of `podman load`, which runs as the appliance user. The appliance user never reads `staging/`. Podman copies a piped archive to a temporary file first: `TMPDIR` is `/data/singz-updater-load/` (C.1). The updater then checks that the image ID exists and tags it itself |

M0 must prove that the image ID survives save, zstd and load on Debian 13's Podman. If it does not, this row changes before M1 starts.

### A.3 Manifest schema 1

UTF-8 JSON object, no BOM, at most 16 KiB. The updater ignores unknown keys at schema 1 (additive changes stay possible). A breaking change raises `schema`; the updater refuses a schema it does not know.

| Field | Type and limit | Meaning |
| --- | --- | --- |
| `schema` | integer, `1` | Manifest schema |
| `kind` | string, `"app"` | Reserved: `"system"`. Unknown kinds are refused |
| `version` | string, see A.5 | Equals the app's own version (`app.getVersion()`) and the normalized Debian version (A.5) |
| `channel` | `"stable"` \| `"test"` \| `"dev"` | `stable` only when `version` has no suffix; `test` only with a `-test` suffix |
| `target.arch` | string, `"arm64"` | Reserved: `"amd64"` (rehearsal) |
| `target.board` | string, `^[a-z0-9-]{1,32}$`, `"orangepi5plus"` | Must equal the host's `SINGZ_UPDATE_BOARD` |
| `image.name` | string, `localhost/singz-box:<version>` | Tag the updater applies after load |
| `image.id` | `sha256:` + 64 lowercase hex | Image ID (A.2) |
| `image.sizeBytes` | integer, 1 to 4 GiB | Uncompressed image size, for the disk precheck |
| `archive.name` | string, the A.1 archive name, at most 128 chars, `^[A-Za-z0-9._-]+$` | The updater builds the URL itself; the manifest carries no URL |
| `archive.format` | string, `"oci-archive+zstd"` | |
| `archive.sizeBytes` | integer, 1 to 2040109465 (1.9 GiB) | Exact file size |
| `archive.sha256` | 64 lowercase hex | Over the compressed file |
| `requires.hostLevel` | integer, 1 to 9999 | Lowest host level this image runs on (G.4) |
| `app.contractMin` | integer, 1 to 9999 | Lowest socket contract level the app can parse |
| `app.contractMax` | integer, `>= contractMin` | Level the app sends |
| `app.stateSchema` | integer, 1 to 9999 | Level of the app's persisted state (E.6) |
| `source.commit` | 40 lowercase hex | SingZ commit the image was built from |
| `source.debName` | string, at most 128 chars | `SingZ-Box-<version>-linux-arm64.deb`. A dev-only fault fixture retains the actual source installer name and hash |
| `source.debSha256` | 64 lowercase hex | Of the Box `.deb` installed in the image |
| `createdAt` | string, RFC 3339 UTC, seconds, `Z` suffix | Manifest creation time. Informational; no expiry is enforced |

All fields are required. Example:

```json
{
  "schema": 1,
  "kind": "app",
  "version": "0.27.0",
  "channel": "stable",
  "target": { "arch": "arm64", "board": "orangepi5plus" },
  "image": { "name": "localhost/singz-box:0.27.0", "id": "sha256:<64 hex>", "sizeBytes": 1900000000 },
  "archive": { "name": "singz-box-app-0.27.0-orangepi5plus-arm64.tar.zst", "format": "oci-archive+zstd", "sizeBytes": 700000000, "sha256": "<64 hex>" },
  "requires": { "hostLevel": 1 },
  "app": { "contractMin": 1, "contractMax": 2, "stateSchema": 1 },
  "source": { "commit": "<40 hex>", "debName": "SingZ-Box-0.27.0-linux-arm64.deb", "debSha256": "<64 hex>" },
  "createdAt": "2026-12-20T10:00:00Z"
}
```

### A.4 Signature

| Property | Pinned value |
| --- | --- |
| Tool and format | minisign signature file, as written by `minisign -S` |
| Mode | Prehashed (algorithm bytes `ED`). The updater refuses the legacy mode (`Ed`) |
| Signed bytes | The exact bytes of `singz-box-app.json` as published. No canonical form, no re-serialisation. The updater verifies the bytes it downloaded, then parses those same bytes |
| Trusted comment | Exactly `singz-box-update schema=1 kind=app version=<version>`. The updater compares it with the parsed manifest and refuses a mismatch |
| Verifier on the Box | `/usr/bin/minisign -V` from the Debian `minisign` package (confirm it is in trixie arm64 during M1; otherwise vendor a pinned static build in singz-box) |

The archive is not signed directly. It is bound by `archive.sizeBytes`, `archive.sha256` and `image.id` in the signed manifest. The updater checks size while downloading, the hash before load and the image ID after load.

### A.5 Versions and anti-downgrade

Grammar (pinned): `^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(-test[1-9][0-9]{0,3})?$`. The tag is `v` + version.

The Debian control field uses `X.Y.Z` for stable versions and `X.Y.Z~testN` for
test versions. The image build normalizes `~testN` to `-testN` and rejects other
Debian version forms. The normalized value must match the installer filename,
the app's `package.json` at the source commit, the image version label, and the
tag without `v` on tag builds.

| Rule | Pinned |
| --- | --- |
| Order | Compare major, minor, patch as integers. With equal triples, no suffix is newer than any `-testN`; `-testN` compares by N. So `0.27.0-test1 < 0.27.0-test2 < 0.27.0 < 0.27.1-test1` |
| Update | Accepted only when manifest version is strictly newer than the running version |
| Same version, other image ID | Refused (`version-conflict`) |
| Rollback | Only to the locally kept previous version. Never a download |
| Channel `stable` | Accepts only `channel: "stable"` |
| Channel `test` | Accepts `stable` and `test`; takes the newest by the order above |
| Channel `dev` | Never from the network. Only `singz-box-updater stage-file --dir <dir> --pubkey <file>` (or `adopt`) with `SINGZ_UPDATE_ALLOW_DEV=1`. `dev` relaxes two rules: the signature is checked against `--pubkey` instead of `update-keys/`, and the version only has to differ from the running one (not be newer). Everything else holds, including `ready` reporting the manifest version |
| Leaving `test` | A Box on `0.27.0-test2` set back to `stable` stays there until `0.27.0` or newer is stable. It never downgrades |
| Version of any other shape | Refused (`manifest-invalid`) |

Consequence for release naming: a test build must be named for the **next** version. `v0.26.7-test2` published after `v0.26.7` is older than `0.26.7` by this order and is never offered to a Box on `0.26.7`. See I.2.

### A.6 Discovery

`<base>` is `https://github.com/<owner>/<repo>` by default (host setting `SINGZ_UPDATE_BASE_URL`; a mirror with the same paths is allowed because the signature, not the transport, gives authenticity). HTTPS only; redirects only to HTTPS.

| Channel | Steps |
| --- | --- |
| `stable` | 1. GET `<base>/releases/latest/download/singz-box-app.json`. 2. Parse `version` (untrusted so far). 3. GET `<base>/releases/download/v<version>/singz-box-app.json.minisig`. 4. Verify. 5. Archive from `<base>/releases/download/v<version>/<archive.name>` |
| `test` | 1. GET `https://api.github.com/repos/<owner>/<repo>/releases?per_page=30`, anonymous, response at most 4 MiB. 2. Keep entries that are not drafts, whose tag matches `v` + the A.5 grammar, and that have an asset named `singz-box-app.json`. 3. Take the newest by A.5. 4. Continue as `stable` from step 3 with that tag |

- A 404 on the pointer means "no Box update yet" (`lastCheck.result = "none"`), not an error. The release becomes "latest" before the Box assets exist, and a desktop-only release may never get them.
- The release list is used only to find a tag. Nothing in it is trusted. Other prereleases in the same repository (for example dependency mirrors) are filtered out by the tag grammar.
- Check period: every 6 h with up to 30 min random delay, plus 2 min after boot, plus on `update-check`. Anonymous API limit is 60 requests per hour per address; this uses 4 per day.

## B. Keys on the host

| Item | Pinned |
| --- | --- |
| Directory | `/etc/singz-box/update-keys/`, `root:root`, mode 0755, on the root filesystem (outside `/data` and outside any image) |
| Files | `<KEYID>.pub`, `root:root`, 0644. `<KEYID>` is the 16 uppercase hex key ID that minisign prints. Content is an unmodified minisign public key file (two lines) |
| Count | 1 to 4 files. Zero files or more than 4: updates are `unavailable`, reason `no-keys` |
| Roles | From day one: the CI release key and the offline rotation key. Both are equal for verification |
| Trial order | Every `*.pub` in byte order of the file name, until one verifies. No match: `signature-invalid` |
| Retired keys | `/etc/singz-box/update-keys/retired/<KEYID>.pub`. Never loaded. Kept for audit |
| Retiring a key | Host maintenance only: move the file to `retired/` and restart the updater. A manifest cannot add or retire keys |
| Test keys | Never placed in `update-keys/`. CI and tests generate a throwaway pair per run (G.6). The local commands `stage-file` and `adopt` take `--pubkey <file>` from the root operator; that key is used for that one call only and only when `SINGZ_UPDATE_ALLOW_DEV=1` |
| Private halves | CI key: secret `BOX_UPDATE_SIGNING_KEY` (and `BOX_UPDATE_SIGNING_PASSWORD`) in the protected GitHub environment `box-release`. Rotation key: offline, never in CI |

Rotation procedure (documented, not automated): sign the next release by hand with the rotation key; install a new CI public key and retire the old one on the Box by host maintenance; create a new offline rotation key and install its public half the same way.

## C. Host state layout

### C.1 Persistent, on `/data`

`/data` is bind-mounted read-write into both containers. `/data` itself and `/data/singz-updater` must be `root:root` and writable only by root. The containers run as `<UID>` and cannot read or change the updater's private state.

The updater checks that every directory strictly between `/data` and either profile leaf (`SINGZ_USERDATA_DIR` or `SINGZ_BOX_AUDIO_DATA_DIR`) is `root:root` and writable only by root. Provisioning uses mode 0755 for these directories, checks that they are executable by others, and keeps the profile leaves appliance-owned. It also creates in advance the directories the app would create under `/data/box` or `/data/cache`.

If the updater's directory checks fail, it starts and reports `unavailable` with root reason `unsafe-state-dir`. While unsafe, every command except `snapshot` is refused with `invalid-state`. The updater installer and `adopt` refuse and identify the offending path.

| Path | Mode | Content |
| --- | --- | --- |
| `/data/singz-updater/` | `root:root` 0700 | Everything below |
| `state.json`, `state.json.prev` | 0600 | Updater state (C.3) and the copy before the last write |
| `image.env` | 0600 | One line: `SINGZ_RUNTIME_IMAGE=localhost/singz-box:<version>`. The only image selector the updater writes |
| `trial.json` | 0600 | Exists exactly while a switch or trial is unresolved (E.3). Authoritative trial marker |
| `staging/<version>/` | 0700 | `singz-box-app.json`, `singz-box-app.json.minisig`, `archive.part`, then the archive under its final name |
| `archives/<version>/` | 0700 | Verified manifest, signature and archive of the current and the previous version. Used to reload an image if Podman storage is damaged |
| `snapshots/<from>-to-<to>/` | 0700 | App state copy taken before installing `<to>` (E.6). One kept |
| `log/updater.jsonl` | 0600 | One JSON object per line, rotated at 1 MiB, 5 files. The journal gets the same lines |
| `lock` | 0600 | `flock` held by the one updater process |
| `/data/singz-updater-load/` (sibling, not below) | `<USER>:<USER>` 0700 | `TMPDIR` of `podman load`. Holds one uncompressed archive (up to `image.sizeBytes`) during a load. Emptied by the updater before and after every load and at start |

### C.2 Volatile, on `/run`

| Path | Owner, mode | Created by | Content |
| --- | --- | --- | --- |
| `/run/singz-box-platform/` | `root:<USER>` 0750 | `tmpfiles.d` at boot. Never removed while the system runs | Mounted into the app container |
| `/run/singz-box-platform/control.sock` | `root:<USER>` 0660 | `singz-box-platform.socket` (systemd) | Section D |
| `/run/singz-box-platform/trial` | `root:root` 0644, regular file | Updater | Present while the updater owns recovery (E.4). Content: the trial version and a newline |
| `/run/singz-box-platform/last-ready.json` | `root:root` 0600 | Updater | Last `ready` report: instance, version, boot-time milliseconds |

### C.3 `state.json` schema 1

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | integer `1` | |
| `current` | version record | Running version |
| `previous` | version record or `null` | Rollback target |
| `staged` | version record or `null` | Loaded and verified, not installed |
| `available` | `{version, archiveSizeBytes, imageSizeBytes}` or `null` | Newest accepted manifest not yet staged |
| `phase` | `"idle"` \| `"checking"` \| `"downloading"` \| `"verifying"` \| `"loading"` \| `"staged"` \| `"error"` | Staging pipeline only. Switch and trial live in `trial.json` |
| `failed` | array, at most 16, of `{version, imageId, reason, at, attempts, inconclusive}` | Versions that must not be tried automatically again |
| `lastCheck` | `{at, result, code?}` or `null` | `result`: `"update"` \| `"none"` \| `"error"` |
| `lastRollback` | `{failedVersion, restoredVersion, reason, at, automatic, stateRestored, acknowledged}` or `null` | Feeds S25 |
| `lastError` | `{code, at, version?}`, `{code, at, version, preSwitch: true}`, or `null` | Last staging error or pre-stop failure (C.3e). `preSwitch` stays in `state.json` and is never on the wire |
| `installPolicy` | `"auto"` \| `"confirm"` | Default `"auto"` |
| `postponedUntil` | integer ms or `null` | Set by `update-postpone` |

Version record: `{version, imageId, imageName, hostLevel, contractMin, contractMax, stateSchema, installedAt, confirmedAt}`. Times are integers, milliseconds since the Unix epoch.

### C.3a Adoption (bootstrap), pinned

| Rule | Pinned |
| --- | --- |
| Before adoption | No `state.json` and no `image.env`: `runtime.env` selects the image as today. The updater answers with `update.state = "unavailable"`, `reason` "not adopted", and stages nothing |
| Command | `singz-box-updater adopt --dir <dir> [--pubkey <file>]`, run by an operator as root. `<dir>` holds a manifest, signature and archive |
| Checks | The same as staging (signature, target, size, hash, load, image ID), except the version order. `app.contractMax` must be at least 2. All `io.singz.box.*` labels must be present; an image without them cannot be adopted |
| Effect | Stops both units, writes `state.json` (`current` from the manifest, `previous: null`), writes `image.env`, keeps the archive in `archives/`, starts both units. No trial |
| Today's hand-built image | Never adopted, never a `previous`, never removed by the updater. It stays in the image store until the owner removes it by hand |
| Consequence | Every version record is level 2 or higher. `previous` is `null` until the first update is confirmed. The level 1 answer of D.3 exists only for an old image started by hand |

### C.3b `trial.json` schema 1

| Field | Type | Meaning |
| --- | --- | --- |
| `schema` | integer `1` | |
| `version`, `imageId`, `imageName` | strings | Version on trial |
| `fromVersion`, `fromImageId`, `fromImageName` | strings | Version to restore |
| `phase` | `"switching"` \| `"trial"` \| `"rolling-back"` | `switching` covers E.2 steps 1 to 6 |
| `source` | `"auto"` \| `"user"` | Who asked |
| `bootId` | string | `/proc/sys/kernel/random/boot_id` at step 1 |
| `snapshot` | boolean | `true` once step 4 finished |
| `snapshotDir` | string | Directory name under `snapshots/` |
| `startedAt` | integer ms | Wall clock at step 1 (display only) |
| `readyByBoottimeMs` | integer or `null` | `CLOCK_BOOTTIME` deadline, set at step 7 |
| `readyAtBoottimeMs`, `stableByBoottimeMs` | integer or `null` | Set when `ready` is accepted |
| `instance` | string or `null` | App instance that sent the accepted `ready` |
| `restartsAtStart` | integer | `NRestarts` of `singz-runtime` at step 7. Before `ready`, fast fail when `NRestarts >= restartsAtStart + 3` |
| `restartsAtReady` | integer or `null` | `null` until `ready` is accepted, then `NRestarts` of `singz-runtime` as the stable-window baseline |
| `audioInvocation` | string or `null` | Invocation ID of `singz-box-audio` after step 6 |
| `reason` | string or `null` | Rollback reason once `phase` is `rolling-back` |

### C.3c Internal state to wire `update.state`

First matching row wins.

| Internal condition | Wire `state` | Notes |
| --- | --- | --- |
| Not adopted, no usable keys, or unsafe state directory | `unavailable` | Root `reason` says which; `capabilities.updates` is `false` |
| `trial.json` phase `switching` | `installing` | Seen only by the old app in its last seconds |
| `trial.json` phase `trial` | `trial` | From step 7 on, also before `ready`. The new app is never locked by its own trial. `trial.ready` tells the two halves apart |
| `trial.json` phase `rolling-back` | `rollback` | |
| `phase` `checking` | `checking` | |
| `phase` `downloading`, `verifying`, `loading` | `staging` | `progress.step` is `download`, `verify`, `load` |
| `phase` `staged` | `staged` | With `blocked` if the staged version is marked failed |
| `phase` `error` | `error` | Until the next check starts |
| `phase` `idle`, `available` set | `available` | With `blocked` if it will not be staged |
| `phase` `idle` | `idle` | |

### C.3d State after a rollback

| Item | Automatic rollback (trial failed) | Manual rollback |
| --- | --- | --- |
| `current` | Unchanged (the version that ran before) | The old `previous` |
| `previous` | Unchanged | `null` |
| `staged` | The failed version stays staged; its image and archive are kept | The version left behind becomes `staged` |
| `failed` | Entry added | Entry added, reason `manual` |
| Wire state | `staged` with `blocked.reason = "failed-version"` and the `rollback` block | Same |
| `update-retry` | Clears the mark. State is `staged` again and the normal install rules apply; a retried version gets a full new trial | Same |
| Cleanup | A failed staged version is removed when a newer version is staged, or after 30 days | Same |

### C.3e Contract rulings (2026-12-23)

- A newer version that a check finds but that will not be staged (host-level, contract-level) is not a staging error: wire state `available`, `version` = that version, `blocked` {version, reason}, `lastCheck.result` "update", and no `error`. `error` with host-level or contract-level is set only when a staging attempt itself discovers the mismatch.
- A command refusal (not-idle, app-not-ready, invalid-request and the like) reports its code only in the command response `code`. The refusal does not set `update.error`.
- The `error` text in a command refusal is diagnostic English from the host; the app shows its own text for `code`.
- If an accepted install or manual rollback fails before either unit stops (disk precheck, state copy too large, kept image missing, or a store error), the updater sets `update.error` to `{code, at, version}`. The state returns to `staged` for install. For manual rollback it returns to the previous state, `staged` if a version is staged and otherwise `idle` or `available`. The app does not send another automatic install for that version until a newer successful check or an owner action. The app hides the error while the state is `installing`, `trial` or `rollback`.
- The `rollback` wire state carries no `version`.
- After an automatic or manual rollback the wire state is `staged` with `version`, `blocked.reason` "failed-version" and the `rollback` block (as C.3d).
- The updater's contract fixtures are canonical; the app keeps byte-identical copies in tests/fixtures/box-platform and a check that they parse.

### C.4 Atomic write rule

Applies to `state.json`, `image.env`, `trial.json`:

1. Write `<name>.tmp.<pid>` in the same directory, mode 0600.
2. `fsync` the file. For `state.json`, first hard-link the current file to `state.json.prev` (replace).
3. `rename` over the target. `fsync` the directory.

Read rule: if `state.json` is missing or invalid, use `state.json.prev`. If both are invalid, rebuild a minimal state from `image.env` (current only, no previous, phase idle), keep the bad bytes as `state.json.corrupt-<ms>`, and delete no image. Leftover `*.tmp.*` files are removed at start.

### C.5 Disk budgets

| Budget | Pinned |
| --- | --- |
| Precheck before staging | `free(/data) - (archive.sizeBytes + 2 x image.sizeBytes + 1 GiB) >= 10 GiB`, else `low-disk`. The terms are the download, Podman's temporary copy, the loaded image and a margin |
| Pre-stop disk check | `free(/data) >= state bytes + 1 MiB`, else a pre-stop failure with `update.error.code` set to `low-disk` (C.3e) |
| While staging | At most archive + 2 x image + 1 GiB of new data (about 9 GiB at the hard limits; replaces the earlier "2 x artifact + 1 GiB") |
| Steady state | At most 16 GiB under updater control: current and previous image with their archives, one snapshot, plus at most one staged version (failed or waiting) |
| Snapshot | At most 512 MiB. A larger state copy fails the accepted install before either unit stops, with `update.error.code` set to `snapshot-too-large` (C.3e) |
| Pruning | After a version is confirmed: remove staging leftovers, then images, archives and snapshots that are neither current nor previous. Only images recorded in `state.json` are ever removed. Removal failure (image in use) is logged and retried at the next check |
| Failed staging | Its `staging/<version>/` is deleted. A loaded but unverified image is removed |

Note: today's hand-built image (about 7.6 GB) is outside this budget and outside updater control (C.3a).

## D. Socket protocol

### D.1 Socket, units, mounts

| Item | Pinned |
| --- | --- |
| Path | `/run/singz-box-platform/control.sock` (Unix stream) |
| Directory | `tmpfiles.d` line `d /run/singz-box-platform 0750 root <USER> -`. It outlives every updater restart, so the app's bind mount never points at a replaced directory |
| Socket owner | `singz-box-platform.socket`: `ListenStream=` the path, `SocketUser=root`, `SocketGroup=<USER>`, `SocketMode=0660`, `Accept=no`, `RemoveOnStop=no`. Activates `singz-box-updater.service`. Requests queue in the backlog while the updater restarts |
| Updater unit | `singz-box-updater.service`, root, `Type=notify`, `Restart=always`, enabled at boot (it must resolve trials even with no client) |
| Peer check | `SO_PEERCRED`: uid 0 or `<UID>`. Others: close without an answer |
| App environment | `SINGZ_BOX_PLATFORM_SOCKET=/run/singz-box-platform/control.sock` in `/etc/singz-box/runtime.env` |
| `run-runtime.sh` | When the variable is set: require the exact path above (else exit 2), require the directory to exist, add `-e SINGZ_BOX_PLATFORM_SOCKET` and `-v /run/singz-box-platform:/run/singz-box-platform`. Mount the directory, never the socket file |
| `run-box-audio.sh` | Unchanged. The audio host gets neither the variable nor the mount |
| Image selector | Drop-in `99-updater.conf` for `singz-box-audio`, `singz-runtime`, `singz-display` and `singz-vnc`: `[Unit] After=singz-box-updater.service`, `Wants=singz-box-updater.service`; `[Service] EnvironmentFile=-/data/singz-updater/image.env`. It is the last environment file, so it overrides `runtime.env` and older drop-ins. If the file is missing, `runtime.env` decides as today |

### D.2 Framing (unchanged from today)

- One connection, one request, one response. Each is one line of UTF-8 JSON ending in `\n`.
- Request at most 16 KiB. Response at most 64 KiB.
- The app's timeout is 1 to 3 s. The updater answers within 500 ms. No request waits for work: commands start work and return the snapshot; progress is read by polling `snapshot`.
- The updater closes the connection after the response.

### D.3 Contract levels

| Rule | Pinned |
| --- | --- |
| Level 1 | Today's format, frozen byte for byte in shape. A request without `contract` is level 1 |
| Level 2 | This file. Requests carry `"contract": 2` |
| Answer level | `min(request level, updater maximum)`. The updater supports every level from 1 to its maximum, forever |
| App side | The app sends its `contractMax`. It must accept an answer at any level from its `contractMin` to its `contractMax`. An answer outside that range is `invalid-response` and the platform shows as unavailable |
| Install gate | The updater refuses a manifest when `app.contractMin` is above its maximum, or `app.contractMax < 2` (such an app cannot report `ready`) |
| After rollback | The older app keeps working because the updater answers in the level that app sends. No stored "current level" exists |

Level 1 answers (to an app with the strict `exactKeys` parser):

- Envelope keys are exactly `ok` plus `snapshot` or `error`. No `contract`, no `code`.
- Snapshot keys are exactly `available`, `capabilities`, `connectivity`, `network`, `update`, optional `reason`.
- Fixed content: `available: true`; all four capabilities `false`; `connectivity: {"interfaces": [], "internet": "unknown"}`; `network: {"state": "unavailable"}`; `update: {"state": "idle", "currentVersion": "<current>"}`.
- Every level 1 command gets `{"ok": false, "error": "Updates need a newer app version."}`. A level 1 app is read-only.

### D.4 Level 2 requests

```json
{"contract":2,"type":"snapshot"}
{"contract":2,"type":"command","command":{"type":"update-install","requestId":"<text>","version":"0.27.0","source":"auto","idleMs":1800000}}
{"contract":2,"type":"report","report":{"event":"ready","instance":"<uuid>","version":"0.27.0","surface":"catalog","audio":true}}
```

`report` is its own request type. It never passes through the app's command lock (which freezes commands while `installing` or `rollback`).

Level 2 responses:

```json
{"ok":true,"contract":2,"snapshot":{}}
{"ok":false,"contract":2,"code":"not-idle","error":"<English text, at most 512 chars>","snapshot":{}}
```

`snapshot` is always present on success and optional on failure. `error` is for logs; the app shows its own text for `code`.

### D.5 Level 2 snapshot

Root keys are unchanged: `available`, `capabilities`, `connectivity`, `network`, `update`, optional `reason`. `capabilities.updates` is `true` when keys and state are usable. `wifi`, `reboot`, `reset` stay `false`. `network.state` is `"unavailable"`. The updater sends `connectivity: {"interfaces": [], "internet": "unknown"}` at level 2 as at level 1; the app keeps filling `interfaces` itself.

`update` block (exact keys; all times are epoch milliseconds; strings non-empty, no control characters):

| Key | Required | Type | Meaning |
| --- | --- | --- | --- |
| `state` | yes | `"unavailable"` \| `"idle"` \| `"checking"` \| `"available"` \| `"staging"` \| `"staged"` \| `"installing"` \| `"trial"` \| `"rollback"` \| `"error"` | `trial` is new. It does not lock the UI. `installing` and `rollback` lock as today. Mapping in C.3c |
| `currentVersion` | yes | string, at most 128 | |
| `channel` | yes | `"stable"` \| `"test"` | Host setting, read-only |
| `policy` | yes | `{install, idleMs, pausedIdleMs, countdownMs}` | `install`: `"auto"` \| `"confirm"`. Defaults 1800000, 14400000, 60000 (F.1) |
| `version` | no | string, at most 128 | Target version in `available`, `staging`, `staged`, `installing`, `trial` |
| `previous` | no | `{version, keepsState}` | Rollback target. `keepsState: false` means a manual rollback restores the pre-update state copy (E.6) |
| `progress` | no | `{step, doneBytes?, totalBytes?}` | `step`: `"download"` \| `"verify"` \| `"load"` \| `"stop"` \| `"switch"` \| `"start"` \| `"health"` \| `"restore"` |
| `deferred` | no | `{reason, until?}` | `reason`: `"postponed"` (user chose Later), `"confirm"` (policy waits for the owner), `"busy"` (a busy lease is live), `"window"` (outside install hours) |
| `blocked` | no | `{version, reason}` | A newer version exists but will not be staged. `reason`: `"failed-version"` \| `"host-level"` \| `"contract-level"` |
| `lastCheck` | no | `{at, result}` | `result`: `"update"` \| `"none"` \| `"error"` |
| `error` | no | `{code, at, version?}` | Last staging error or pre-stop failure (D.7, C.3e). An object at level 2 |
| `trial` | no | `{version, readyBy, stableBy?, ready}` | Present exactly in state `trial` |
| `rollback` | no | `{failedVersion, restoredVersion, reason, at, automatic, stateRestored, acknowledged}` | Last rollback. Drives S25 until acknowledged |

Mapping to screens: S23 uses `currentVersion`, `previous`, `state`, `version`, `deferred`, `blocked`, `lastCheck`, `policy`. S24 uses `progress`, `trial`, `error`. S25 uses `rollback`.

### D.6 Level 2 commands and reports

Every command object has `type`, optional `requestId` (at most 128 chars), and the listed arguments. Unknown keys are refused (`invalid-request`).

| Command | Arguments | Allowed when | Effect |
| --- | --- | --- | --- |
| `update-check` | none | not `checking`, `staging`, `installing`, `trial`, `rollback` | Starts a check |
| `update-stage` | `version` | `available` and the version matches | Starts staging now (also runs by itself, F.2) |
| `update-install` | `version`, `source` (`"auto"` \| `"user"`), `idleMs` (integer) | `staged` and the version matches; see F.4 for refusals | Starts the install transaction (E.2) |
| `update-postpone` | `version` | `staged` | `postponedUntil = now + 24 h` for automatic installs |
| `update-retry` | `version` | version is in `failed` | Clears the mark; the version becomes eligible again |
| `rollback` | `version` (the previous version), `source: "user"` | `idle`, `available`, `staged`, `error`; `previous` exists | Manual rollback (E.5) |
| `rollback-ack` | `failedVersion` | `rollback` block present | Sets `acknowledged: true` |
| `set-install-policy` | `policy` (`"auto"` \| `"confirm"`) | always | Persists `installPolicy` |
| `wifi-start`, `wifi-cancel`, `reboot`, `reset` | none | never | `unsupported-command` |

Reports (`type: "report"`). `instance` is a UUID the app main process creates once per process start. `version` is the app's own version.

| Event | Extra fields | Sent when | Updater action |
| --- | --- | --- | --- |
| `ready` | `surface` (`"catalog"` \| `"setup"`), `audio` (`true`) | Once per app start, repeated until the updater accepts it, see E.1 | Records `last-ready.json`. In a trial: starts the stable window if the version matches; a wrong version fails the trial at once |
| `alive` | `seq` (integer from 1) | Every 9 s while the page runs (10 s nominal); a refused or lost one is retried after 1 s. From the moment `ready` was accepted, in every phase | Trial heartbeat. Outside a trial, or from another instance, the updater ignores it |
| `busy` | `reason` (`"session"` \| `"input"` \| `"download"`), `ttlMs` (1000 to 900000) | When a song session loads; renewed every 5 min while it lasts | Sets a busy lease until `now + ttlMs` |
| `idle` | none | When the session unloads | Clears the lease |

### D.7 Codes

The table lists request errors (`code` in a failed response). The four recorded pre-stop failure codes below may also appear when the updater refuses an automatic install.

| Code | Meaning |
| --- | --- |
| `invalid-request` | Not JSON, too large, wrong keys or types |
| `unsupported-command` | Command exists but this host never does it |
| `invalid-state` | Command not allowed in the current state |
| `version-mismatch` | `version` argument is not the staged, failed or previous version |
| `not-idle` | A busy lease is live, or `idleMs` is below the policy for `source: "auto"` |
| `app-not-ready` | No `ready` from this instance, or the app started less than 10 min ago (automatic installs only) |
| `policy-confirm` | Automatic install while the policy is `confirm` |
| `postponed` | Automatic install before `postponedUntil` or outside install hours |
| `failed-version` | Automatic install of a version marked failed |
| `no-previous` | Rollback without a kept previous version |
| `load-failed` | A kept image for install or rollback is missing (the updater reloads it from its archive), or the image store cannot be used yet (E.2) |

An automatic `update-install` for a version whose pre-stop failure is still recorded (C.3e) is refused with that failure's code (`low-disk`, `snapshot-too-large`, `load-failed` or `internal`). A user install is not refused for this.

Staging and pre-stop errors (`update.error.code`): `network`, `manifest-invalid`, `unsupported-schema`, `signature-invalid`, `wrong-target`, `wrong-channel`, `downgrade`, `version-conflict`, `host-level`, `contract-level`, `archive-size`, `archive-hash`, `low-disk`, `load-failed`, `image-id-mismatch`, `snapshot-too-large`, `internal`.

Rollback reasons (`update.rollback.reason`): `audio-start-failed`, `not-ready` (deadline), `wrong-version`, `app-restarts`, `heartbeat-lost`, `interrupted` (reboot or power loss during the trial), `updater-restarted` (updater lost the trial clock), `manual`, `stop-failed` (stopping the units failed), `snapshot-failed` (taking the state copy failed), `low-disk` (insufficient disk space to switch versions), `switch-failed` (writing the image selector failed).

The updater reports the four switching failures as rollback reasons. The app shows a localised line for each.

`low-disk` appears in `update.error.code` if staging or the pre-stop disk check fails, in the response `code` if a subsequent automatic install is refused because the pre-stop failure is still recorded, and in `update.rollback.reason` when free space runs out while switching (E.2 steps 3 to 5). The app keeps separate text per field. Like every automatic rollback, the four switching reasons mark the version failed. The updater does not retry it automatically. Try again on S25 clears the mark once the cause is fixed.

The app has EN, RU and ZH text for every code in this section. Unknown codes fall back to one generic line plus the code.

## E. Health and trial

### E.1 What the app reports

`ready` means all of:

1. The app process runs the version it reports.
2. The renderer has presented the first interactive screen: the catalog, or first setup when setup is not complete. The trigger is the second `requestAnimationFrame` callback after that screen mounted, sent from the renderer through IPC. A frozen or black renderer therefore never reports.
3. The audio host answered a snapshot request on its socket (`audio: true`). If it has not, the app does not send `ready`.

`alive` comes from the same renderer path, so a renderer that hangs after `ready` stops the heartbeat. The app sends `ready` at every start, not only in a trial, and `alive` from the moment `ready` is accepted. It does not have to notice that a trial began. The app never declares an update good; only the updater does.

### E.2 Install transaction (updater, in this order)

| Step | Action | If the updater or the Box dies here |
| --- | --- | --- |
| 1 | Check preconditions (F.4 and the `previous` slot), state-copy size, free disk space, and the kept image (C.3e and C.5). Write `trial.json` with `phase: "switching"` | Before the write: neither unit stops. An accepted operation can record a pre-stop failure (C.3e) |
| 2 | Create `/run/singz-box-platform/trial` | Marker present: boot or restart rolls back (E.3) |
| 3 | `systemctl stop singz-runtime` (wait up to 25 s), then `singz-box-audio` (wait up to 55 s) | Same |
| 4 | Copy app state to `snapshots/<from>-to-<to>/` (E.6). Set `snapshot: true` in `trial.json` | Same |
| 5 | Write `image.env` to the new image | Same |
| 6 | `systemctl start singz-box-audio`. Not active in 40 s: roll back, reason `audio-start-failed` | Same |
| 7 | `systemctl start singz-runtime`. Set `phase: "trial"`, store deadlines as `CLOCK_BOOTTIME` values and the boot ID | Same |
| 8 | Trial (E.3) | Same |
| 9 | Success: write `state.json` (current = new, previous = old, staged = null, `confirmedAt`), then delete `trial.json`, then remove the `/run` flag, then prune | `trial.json` whose version equals `state.json` current means "confirmed": delete the marker, do not roll back |

Rollback (same code path at run time and at boot): stop both units (skipped at boot); if `snapshot` is true, restore it; write `image.env` to the old image; write `state.json` (`failed` entry, `lastRollback`); delete `trial.json`; start both units (skipped at boot); remove the `/run` flag. Every step can be repeated, so a death in the middle is fixed by running it again.

At boot the rollback needs only files. It does not call Podman or the network. After the units are up, the updater checks that the current image exists and has the recorded ID; if not, it reloads it from `archives/`.

Work that needs the image store waits until the runtime user's systemd user manager is running. The updater must not depend on lingering, and the file-only rollback above never waits. A user manager that is not running yet uses up no try; after 10 min the updater reports `load-failed` and looks for it once a minute. Any other store failure reports `load-failed` at once and gets at most three tries; if the user manager itself is at fault, the updater then keeps looking for it once a minute. Each try cleans up an interrupted load, rebuilds a missing state and checks the current image independently, so a cleanup that keeps failing cannot prevent the repair of a missing image. Release checks go on meanwhile, in a sandboxed unit that fetches and verifies only the signed release metadata and cannot reach the image store. While store work has failed or is still waiting, the end of any manual check, also a failed one, starts a new round of tries; scheduled checks do not, and the 10 min wait does not start again. No such failure may need a file to be deleted by hand.

### E.3 Trial rules

| Rule | Pinned |
| --- | --- |
| Ready deadline | 120 s after step 7. Covers several app restarts (2 s backoff growing to 30 s) and a slow first start after an image change |
| Stable window | 60 s after an accepted `ready`. Needs an `alive` at least every 20 s, `singz-box-audio` active with an unchanged invocation, and `NRestarts` of `singz-runtime` unchanged from `restartsAtReady` |
| Fast fail | Before an accepted `ready`, fail when `NRestarts >= restartsAtStart + 3` (any exit code). A `ready` with a wrong version also fails immediately |
| Poll | The updater reads unit state once per second during a trial |
| Updater restart, same boot | Boot ID matches and the stored deadline is in the future: resume the trial. Deadline passed: roll back, reason `updater-restarted` |
| Reboot or power loss | Boot ID differs: roll back before the app starts, reason `interrupted`. The hardware watchdog (60 s) turns a host hang into this case |
| Trials per version | One automatic trial. The version then needs `update-retry` from S25 |
| Inconclusive trial | After a rollback the updater watches the restored version for 120 s. If it also fails to send `ready`, the fault is not the new version (for example a display session that crashes every app after an HDMI event). The `failed` entry gets `inconclusive: true`; the version gets one more automatic trial, not earlier than 24 h later. Never more than two automatic trials |
| Baseline | An automatic install starts only if the running app sent `ready` (F.4). This keeps an already broken session from blaming the new version |

Timing, with today's unit values (app stop limit 20 s, audio stop limit 50 s, audio start limit 40 s):

| Case | Typical (measure in M3) | Worst case bound |
| --- | --- | --- |
| Healthy install, app absent from the TV | 40 s; budget 60 s at p95 | 25 + 55 + 5 + 40 + 120 = 245 s |
| Crash at start, clean exit loop | Detected in about 20 s (three restarts); restored in under 90 s | 180 s |
| Hang or black screen before `ready` | Detected at 120 s; restored by 180 s | 120 + 80 + 40 + 20 = 260 s |
| Failure late in the stable window | Restored by 240 s | 320 s |

Change from the decision record: "rollback within 3 min" holds for the typical cases in rows 2 and 3 only. Row 4 can take 4 min. The 60 s downtime budget is a p95 target for a healthy install, not a hard bound. Shorter deadlines would risk false rollbacks on a cold start; do not tighten them before M3 measures real start times.

### E.4 One recovery owner

| Phase | Owner | Mechanism |
| --- | --- | --- |
| `/run/singz-box-platform/trial` exists | Updater | `start-runtime.sh --stop` skips `record_app_crash` (no crash log line, no restart request). `launch-display.sh` deletes any `singz-display-restart-request` it finds without spending the restart budget |
| Flag absent | Crash-loop safety net, unchanged | Three signal exits in 90 s request one display restart per 10 min |

- Both launchers accept the flag only if it is a regular file, not a symlink, owned by root. Anything else is treated as absent.
- The flag lives in a root-owned directory, not in the appliance user's runtime directory, so the app cannot create it.
- The updater removes the flag at the end of step 9 or of a rollback, before the 120 s observation of the restored version. A restored version that crashes is the safety net's job again.
- `systemd` keeps restarting the app inside a trial as today (`Restart=always`). The updater only counts restarts.
- The HDMI keeper may still restart the display session during a trial. The deadlines do not move. This can cause a false rollback; it is then usually marked inconclusive or retried from S25.

### E.5 Boot order and the audio host

| Item | Pinned |
| --- | --- |
| Boot | `singz-box-updater.service` is `Type=notify` with `Before=singz-box-audio.service singz-display.service singz-runtime.service`, `RequiresMountsFor=/data`, `TimeoutStartSec=30`. It resolves `trial.json` from files only, writes `image.env`, then sends `READY=1`. **Every `systemctl` and Podman call comes after `READY=1`.** The app and audio units are ordered after the updater, so a start job issued before `READY=1` would wait on the updater while the updater waits on the job. A run-time rollback after a same-boot updater restart (E.3) therefore also runs after `READY=1` |
| Dependency strength | The three units get `After=` and `Wants=`, never `Requires=`. If the updater fails, they still start with the last `image.env` |
| Boot cost | No trial: at most 2 s. Trial resolved at boot: at most 5 s |
| Audio host on install and rollback | Restarted both times, because both containers must run the same image. Order: stop app, stop audio, switch, start audio, wait until active, start app |
| `singz-box-audio` unit | `Restart=no`, `TimeoutStartSec=40` and `RuntimeDirectoryPreserve=yes` stay. The updater starts and stops it with `systemctl`; it never touches `/run/singz-box-audio` |
| Paused or loaded song | Lost on install (the audio host restarts). F.1 makes this impossible for automatic installs except after 4 h of pause |
| VNC sidecar | Not restarted by the updater. It keeps the old image until the next display session start. An image it still uses cannot be pruned yet; pruning retries later |
| Manual rollback | Same sequence, not a trial: the previous version is known good. The version left behind is marked failed with reason `manual`, so it is not installed again automatically |
| Recovery fails | If the audio host or app does not come up after a rollback, the updater stops acting, reports `state: "error"` and leaves the units to `systemd` and the safety net |

### E.6 State snapshot and restore

| Rule | Pinned |
| --- | --- |
| When | Step 4, with both containers stopped |
| What | The directories named by `SINGZ_USERDATA_DIR` and `SINGZ_BOX_AUDIO_DATA_DIR` in `runtime.env` |
| Excluded top-level names | `drive-projects`, `logs`, `Cache`, `Code Cache`, `GPUCache`, `DawnGraphiteCache`, `DawnWebGPUCache`, `GrShaderCache`, `ShaderCache`, `Crashpad`, `lane-measure-cache-v1`, `stems`, `models`, `gpu-splitter`, and anything matching `*.corrupt-*`. M2 confirms this list against a real Box profile before M3 |
| Size | At most 512 MiB after exclusions. If the check finds a larger state copy, the accepted install fails before either unit stops (C.3e) |
| How | `cp -a --reflink=auto` as root, then `fsync` |
| Automatic rollback | Always restores. The replaced files move to `snapshots/<from>-to-<to>/replaced-<ms>/` and are deleted at the next confirmed update. Excluded names are left in place |
| Manual rollback | If `previous.stateSchema >= current.stateSchema`: keep the state (`keepsState: true`). Otherwise restore the snapshot and tell the user that settings changed since the update are lost |
| Never copied | The song library, the Drive project cache and models. A release must not rewrite these in a form the previous version cannot read. A release that raises `app.stateSchema` says why in its notes |
| `app.stateSchema` | One integer for all persisted formats of the app and audio host: `box-state.json`, `microphones.json`, `routing.json`, and the Electron major version (a newer Chromium profile is not safe for an older build). Raised when any of them changes |

## F. Automatic install policy

### F.1 Idle (decided by the app)

The Box is idle when all of these hold:

| Condition | Value |
| --- | --- |
| Song session | None loaded; or loaded and paused with no input for `policy.pausedIdleMs` (4 h). `playing` or `starting` is never idle |
| Input | No remote, HID, CEC or phone-controller command for `policy.idleMs` (30 min) |
| Screens | No dialog, first setup, Wi-Fi or account flow open |
| Background work | No Drive download, sync or cache removal running |
| Phones | No pairing request waiting for approval |

The app reads the three numbers from the snapshot; it has no constants of its own. Tests set them low on the host.

### F.2 Staging

- The updater checks, downloads, verifies and loads by itself. No app command is needed.
- The staging job runs in its own unit: `CPUQuota=100%`, `Nice=19`, idle I/O class, `MemoryMax=512M`, download capped at 4 MiB/s.
- The app sends `busy` when a song session loads. While a lease is live the updater does not **start** `podman load`. It never freezes a running load (a frozen load would hold the image store lock and block an app restart). Downloading continues under the rate cap.
- A lease ends by `idle`, by its `ttlMs`, or when the updater sees a new app instance. A crashed app cannot block updates for more than 15 min.

### F.3 Asking for the install (policy `auto`)

1. The snapshot shows `staged`, no `deferred`, and the app is idle.
2. The app shows a notice on the TV: "Version X will be installed in 60 s", actions **Later** (focused) and **Install now**. It does not wake the TV through CEC.
3. **Later** sends `update-postpone`. The app holds the version at once, then saves the choice and sends it side by side, and keeps the hold until the updater confirms it. The choice survives a restart once it is saved or the updater has recorded it; if the app dies before both, it is lost and the notice can start again with a full countdown. If the saved choices cannot be read, the staged version does not install by itself (a person can still install it). A separate notice offers **Try again**, which only reads the file again (a saved choice that it finds is delivered), and **Later** as a new choice. On the countdown notice, moving between the two actions stops the countdown and leaves the notice as a prompt that never installs by itself. Any other input closes the notice and resets the idle time. **Install now** continues at once with `source: "user"`.
4. After `policy.countdownMs` the main process connects to the updater, asks the screen a last time whether anybody touched it, checks idle and the newest snapshot again, and writes `update-install` with `source: "auto"` and the measured `idleMs` in the same step. The screen's answer is the point of no return for the screen: a key or press it receives after answering is too late, like input during the install. Unknown or missing information at any of these points means busy, and nothing is sent.
5. After a confirmed update the next screen shows a one-time line "Updated to version X". After a rollback S25 opens at the next input and stays until acknowledged.

Policy `confirm`: no notice and no automatic command. S23 shows "Update ready" (`deferred.reason = "confirm"`) and S24 installs after a confirmation dialog, with `source: "user"`.

Quiet time: by default an automatic install may run at any hour, because idle already means nobody is using the Box. The host setting `SINGZ_UPDATE_INSTALL_HOURS=HH-HH` (local time, empty by default) restricts automatic installs to a window; outside it the snapshot shows `deferred.reason = "window"`. During the install the TV is black for the downtime in E.3; there is no host splash screen yet.

### F.4 What the updater refuses

The host cannot see whether a song plays. The app's claim is therefore bounded:

| Check on `update-install` | `auto` | `user` |
| --- | --- | --- |
| Peer uid is the appliance user | yes | yes |
| State `staged`, version equals the staged version | yes | yes |
| No live busy lease | yes | yes |
| `idleMs >= policy.idleMs` | yes | no |
| Policy is `auto`, not postponed, inside install hours | yes | no |
| Version not marked failed | yes | no (a user install after `update-retry` only) |
| No recorded pre-stop failure for the version (C.3e) | yes | no |
| `ready` received from this `instance`, and the app unit active for 10 min | yes | `ready` only |
| At most one automatic install attempt per version | yes | no |

The app keeps today's checks too: no install, rollback or restart while `playing` or `starting`, and the committed lock while `installing` or `rollback`. The main process owns that one lock; keys, the pointer and the phone all follow it. The app that is itself the version being installed is not locked by `installing`, though update commands stay refused. The lock has no age limit while the updater keeps giving valid answers, and it is released after 60 s without one, so a dead updater cannot leave the screen locked. A newly loaded screen (first start or reload) takes no input until it knows the lock, for at most 10 s.

## G. Image recipe contract

### G.1 Placement (default 6: confirmed)

| Part | Lives in | Why |
| --- | --- | --- |
| Recipe, manifest tool, CI jobs | SingZ, `tools/box-image/` | The image is the public `.deb` plus Debian packages. Public CI builds it with no cross-repository credential. `tools/box-image/` is outside the paths that key the compiled-engine cache, so recipe edits do not rebuild engines |
| Updater, units, launcher changes, key directory | singz-box | Root-owned host code and deployment |
| This file | SingZ, `docs/specs/singz-box/updates.md` | Both workers read one contract |

Required follow-up in singz-box: its rules say that repository owns image and container build configs. Change that text to "host and development images; the Box app image recipe lives in SingZ". Mark `Containerfile.runtime` and `Containerfile.runtime-gpu` as legacy bring-up files so two recipes do not drift.

### G.2 Files

| File | Role |
| --- | --- |
| `tools/box-image/Containerfile` | The recipe |
| `tools/box-image/build.sh` | `--deb <file> --out <dir> [--version-check] [--allow-missing-levels]`. Builds, saves and compresses the image, then writes `image-facts.json` (image ID, sizes, labels, `.deb` hash) and the package inventory. The missing-levels override is for local rehearsals with older installers |
| `tools/box-image/manifest.cjs` | `--facts <file> --channel <c> --board <b> --out <file>`. Writes the manifest; no other tool does |
| `tools/box-image/verify.sh` | `--dir <dir> --pubkey <file> [--board <board>] [--load [--user <name> --uid <uid>]]`. Checks the signature, trusted comment, schema, size and hash. With `--load`, it also loads the archive and verifies the image ID. Pass `--user` and `--uid` together to check the loaded image configuration against the expected account |
| `tools/box-image/verify-negative.sh` | `<verified artifact directory> <public key> <test signing key>`. Runs the six CI rejection controls and checks their exit status and refusal codes |
| `tools/box-image/sign-release.sh` | `<manifest> <version>`. Signs the release manifest using the production signing key and password supplied to the signing step |
| `tools/box-image/make-bad-image.sh` | `--from <archive> --mode crash\|hang\|exit --version <v> --out <dir>`. Derives a faulty image for check 3.4 (entrypoint replaced, version label changed) and a `dev` manifest for it |
| `resources/linux/box-levels.json` | `{"hostLevel": 1, "contractMin": 1, "contractMax": 2, "stateSchema": 1}`. Single source for the labels and for the app's own constants. Ships in the `.deb` |

### G.3 Recipe

| Item | Pinned |
| --- | --- |
| Base | `docker.io/library/debian:13-slim`, pinned by digest for `linux/arm64` |
| Package source | `snapshot.debian.org` at one pinned timestamp. Base digest and timestamp change together, in a reviewed commit |
| App | The Box `.deb` from the same CI run (`SingZ-Box-<version>-linux-arm64.deb`), installed with `apt-get install --no-install-recommends`. It brings `python3` (CEC helper) and `fonts-noto-cjk` as dependencies; the recipe names both anyway |
| Packages kept from the current recipe | `wayvnc` (the VNC sidecar runs from this image), `alsa-utils`, `ca-certificates`, `fonts-dejavu-core`, `fonts-noto-cjk`, `fontconfig`, `dbus-bin`, `libegl1`, `libegl-mesa0`, `libgles2`, `libgbm1`, `libgl1-mesa-dri`, `mesa-utils-bin`, `mesa-vulkan-drivers`, `python3` |
| Added | `tini` |
| User | One unprivileged user whose uid and gid equal the host's `<UID>` (build arguments `BOX_USER`, `BOX_UID`; CI passes the values the legacy recipe uses). Home `/home/<USER>` |
| Environment | `HOME=/home/<USER>`, `XDG_RUNTIME_DIR=/run/user/<UID>`, `XDG_CACHE_HOME` as in the legacy recipe |
| Entrypoint | `["/usr/bin/tini","--","/opt/singz-box/singz-box"]` |
| Default arguments | `["--ozone-platform=wayland","--use-gl=angle","--use-angle=gles"]` |
| Inventory in the image | `/usr/local/share/singz-box-image/packages.txt` (`dpkg-query -W`) and `/usr/local/share/singz-box-image/box-levels.json` |
| Bundled app assets | The complete same-run Box `.deb` payload, including its pitch model and GPU splitter pack. Their sizes are recorded in `image-facts.json` |
| Not in the image | Separately downloaded or user-cached models, packs and songs, keys, host launchers, or any file from a previous image. The Box stores its downloaded models and packs under `/data` using `SINGZ_MODELS_DIR` and `SINGZ_PACK_DIR`. Every image is built from the base |

The committed legacy recipe differs from the running image in three known ways, and the new recipe follows the running image: the Box entrypoint `/opt/singz-box/singz-box` (not the Desktop binary), `tini` as PID 1, and the Box `.deb` as payload.

Unknown: the running image was layered by hand about 15 times. Its real content is not visible from either repository. Before M0 closes, the coordinator supplies, read-only from the Box: the image config (entrypoint, command, environment, user, labels), `dpkg-query -W` from inside it, and a list of files outside `/opt/singz-box` that no package owns. M0 diffs these against the new image and lists every difference as "kept", "dropped on purpose" or "open". Do not guess this list.

### G.4 Labels and host level

| Label | Value | Read by |
| --- | --- | --- |
| `io.singz.box.version` | App version | Manifest tool; updater when adopting an image |
| `io.singz.box.host-level` | `hostLevel` | Manifest `requires.hostLevel` |
| `io.singz.box.contract-min`, `io.singz.box.contract-max` | Contract levels | Manifest `app.*` |
| `io.singz.box.state-schema` | `stateSchema` | Manifest `app.stateSchema` |
| `io.singz.box.deb-sha256` | SHA-256 of the `.deb` | Manifest `source.debSha256` |
| `org.opencontainers.image.revision` | Commit | Manifest `source.commit` |
| `org.opencontainers.image.created` | Commit time (`SOURCE_DATE_EPOCH`) | Informational |

The manifest tool refuses to write a manifest whose values differ from the labels. The host's own level is the integer in `/usr/local/lib/singz-box-updater/host-level`. Today's host is level 0. Level 1 is: updater and socket units installed, `99-updater.conf` drop-ins, the D.1 changes in `run-runtime.sh`, and the E.4 flag honoured by both launchers. The updater refuses a manifest whose `requires.hostLevel` is above the host's.

### G.5 Reproducibility and size

| Expectation | Pinned |
| --- | --- |
| Inventory | Two builds of one commit with one `.deb` give the same package inventory and the same list of file hashes under `/opt`, `/usr` and `/etc` (exclude `/etc/hostname` and `/etc/hosts`, which Podman manages at runtime, and the generated D-Bus machine identity at `/etc/machine-id` or `/var/lib/dbus/machine-id` if present) |
| Bit-for-bit | Not required. Image IDs may differ between builds, so a release is built once and never rebuilt after publication |
| Size | Archive target 1.0 GiB, hard limit 1.9 GiB. Uncompressed target 3 GiB, hard limit 4 GiB. Both recorded in `image-facts.json`. (The arm64 CI artifact with both `.deb` files is about 0.87 GB today.) |
| Layers | Base plus one payload layer. No layer from another build |

### G.6 CI

All in `.github/workflows/linux.yml`, after the existing arm64 leg (which already runs on pull requests, `main`, manual dispatch and `v*` tags).

| Job | Runs on | Needs | Output |
| --- | --- | --- | --- |
| `box-image` | Every run of the workflow, `ubuntu-26.04-arm`, `contents: read` | The arm64 `debian` leg and its uploaded `.deb` | Workflow artifact `SingZ-Box-image-arm64` (14 days): archive, `image-facts.json`, inventory, and a **dev** manifest signed with a key pair generated in that run; the public half is in the artifact as `dev-key.pub`. `verify.sh --load` runs in the job |
| `box-image-publish` | Only `refs/tags/v*`, and only when the repository variable `BOX_UPDATE_PUBLISH` is `1` | `box-image`; environment `box-release` (required reviewer: the owner); `contents: write` for this job only | Writes the real manifest (`stable` or `test` from the version), signs it with the environment secret, runs `verify.sh` against the committed production public keys, waits for the release, uploads in A.1 order |

- Nothing is published on a pull request or manual dispatch. Fork pull requests need no secret: the dev key is created in the run and thrown away.
- A dev manifest has `channel: "dev"`. A production Box refuses it twice: no installed key verifies it, and `dev` is never accepted from the network.
- The publish job uses the archive built by `box-image` in the same run. It never rebuilds.
- The production public keys are committed in SingZ as `tools/box-image/keys/<KEYID>.pub` once the owner creates them. Until then `BOX_UPDATE_PUBLISH` stays unset and tags publish nothing for the Box. **Publication and check 3.2 wait for the owner to create the real keys.** M0, M1, M2 and the rest of M3 run on throwaway keys.
- The tag's version must equal the normalized Debian version (A.5) and the image label; otherwise the job fails.

## H. Acceptance tests

Each check names a command or an observable result. "NC" marks a negative control: the check must fail when the named fault is injected.

### M0 artifact (SingZ CI)

| # | Check |
| --- | --- |
| 0.1 | `tools/box-image/verify.sh --dir <artifact> --pubkey dev-key.pub --load` passes on the CI artifact |
| 0.2 | NC: flip one byte in the archive: `archive-hash`. Flip one byte in the manifest: `signature-invalid`. Swap in another run's `dev-key.pub`: `signature-invalid`. Edit the trusted comment: refused |
| 0.3 | NC: manifest with `target.board` changed and re-signed is refused by the verifier option `--board orangepi5plus` (`wrong-target`). A legacy-mode signature is refused |
| 0.4 | Manifest names the commit of the run and the SHA-256 of the uploaded `.deb`; labels equal manifest values |
| 0.5 | Image ID from `image-facts.json` equals `podman image inspect` after load, and after a second save and load |
| 0.6 | Image config equals G.3 (entrypoint, arguments, user, environment). `tini`, `python3`, `wayvnc` and a CJK font are present (`fc-list :lang=zh` not empty) |
| 0.7 | Archive at most 1.9 GiB, image at most 4 GiB; sizes printed in the job summary. NC: a padded image above the limit fails the job |
| 0.8 | Two builds of one commit: identical inventory and file-hash list |
| 0.9 | A pull request run uploads the artifact and creates no release asset. A tag run with `BOX_UPDATE_PUBLISH` unset publishes nothing. (Tag publication itself is exercised once with the owner, on a `-test` tag.) |
| 0.10 | Diff against the running image (G.3) is written down with every line classified |

### M1 host updater (singz-box)

Part 1, offline in CI, with fake `podman`, `systemctl` and a local HTTP server; throwaway keys:

| # | Check |
| --- | --- |
| 1.1 | Refused with the old version untouched and `image.env` unchanged: bad signature, unknown key, legacy signature, truncated download, wrong size, wrong hash, lower or equal version, same version with another ID, wrong board, wrong arch, `dev` channel from the network, `test` manifest on a `stable` host, unknown schema, host level too high, contract range unusable |
| 1.2 | Version order: table test including `0.26.7-test2 < 0.26.7` and `0.27.0-test1 < 0.27.0` |
| 1.3 | Pointer 404 gives `lastCheck.result = "none"`. The release list containing a foreign prerelease tag is ignored |
| 1.4 | Kill injection: stop the updater after every write and every external command of E.2 and of the rollback (loop over all points), also with a changed boot ID. Each restart ends with `image.env` naming a complete version, no `trial.json`, and a consistent `state.json` |
| 1.5 | Trial outcomes: no `ready` in 120 s; `ready` with a wrong version; three restarts; `alive` stops; audio unit fails to start. Each rolls back with the right reason, restores the snapshot, and marks the version failed. NC: a healthy fake app is confirmed and not rolled back |
| 1.6 | One trial per version: the failed version is not installed again until `update-retry`. An inconclusive trial gets exactly one more |
| 1.7 | Level 1 request gets exactly the D.3 level 1 answer (golden file checked with the app's current parser rules: exact keys). Level 2 request gets `contract: 2`. A level 9 request gets level 2 |
| 1.8 | `update-install` refusals of F.4, one test per row. NC: with all conditions met the install starts |
| 1.9 | Busy lease: `podman load` does not start while a lease is live; starts after `idle` or expiry |
| 1.10 | Disk: precheck refuses below the C.5 formula; staging leftovers are removed after a failure; pruning keeps current and previous only |
| 1.11 | Unsafe `/data` or `/data/singz-updater`: the updater starts, reports `unavailable` with root reason `unsafe-state-dir`, and refuses every command except `snapshot` with `invalid-state` |
| 1.12 | Launchers: with the root-owned flag, `start-runtime.sh --stop` records nothing and `launch-display.sh` discards a request. NC: without the flag, or with a flag that is a symlink or not root-owned, the safety net behaves as before (existing tests stay green) |
| 1.13 | `bash -n`, unit files pass `systemd-analyze verify`, existing offline checks pass |
| 1.14 | Unsafe intermediate directory between `/data` and either profile leaf: the updater starts, reports `unavailable` with root reason `unsafe-state-dir`, and refuses every command except `snapshot` with `invalid-state`. NC: with safe intermediate directories and appliance-owned leaves, the profile check passes |

Part 2, on an x86 Debian 13 rehearsal VM with real Podman and systemd. The arm64 Box image cannot run there, so the harness builds two small amd64 stub images (version N and N+1) with a stub app that speaks level 2, signs them with a throwaway key, and uses `board: "rehearsal-amd64"`:

| # | Check |
| --- | --- |
| 1.20 | Real update N to N+1 through the socket; both units run the new image; the image ID after load equals the manifest (confirms A.2 on Debian 13's Podman) |
| 1.21 | Stub variants: crash at start, hang without `ready`, clean exit loop, `ready` then no `alive`. Each rolls back. Record time to restored `ready` |
| 1.22 | Power loss: hard reset of the VM during staging (old version runs, staging discarded) and during the trial (previous version at next boot, before the app unit starts; check unit order in the journal) |
| 1.23 | The socket directory survives `systemctl restart singz-box-updater` and a `kill -9`; a client in a running container reconnects without a restart |
| 1.24 | Staging job limits are in effect (`systemctl show`: CPU quota, memory limit, I/O class). Updater idle memory under 30 MiB |
| 1.25 | `minisign` from the Debian archive verifies a prehashed signature on the VM |

### M2 app contract and UI (SingZ)

| # | Check |
| --- | --- |
| 2.1 | Unit: level 2 snapshot parser accepts the D.5 golden snapshots and rejects an unknown key, a wrong type and an oversize string. The level 1 parser still accepts the frozen level 1 golden file |
| 2.2 | Unit: an answer above `contractMax` or below `contractMin` is `invalid-response` |
| 2.3 | The hard refusal of `update-install` and `rollback` is replaced by capability, state and playback guards. NC: with `playing` or `starting` the command is not sent; with `installing` or `rollback` every command is locked; `report` still goes out |
| 2.4 | E2E against a fake socket: A20 complete: invalid image shows the localised error; an active song defers (no command sent, S23 shows deferred); idle install shows the countdown, then progress, then the new version |
| 2.5 | E2E: `ready` is accepted once per start (retried until then) after the catalog (or setup) rendered and the audio host answered; not sent when the renderer is blocked (NC: a renderer held before first paint sends nothing); `alive` about every 9 s (nominally 10 s), in every phase, once `ready` was accepted |
| 2.6 | E2E: `busy` on song load, renewed, `idle` on unload |
| 2.7 | E2E: idle rules of F.1, one test per row, with low policy values from the fake host. Later sends `update-postpone`; any other key cancels and resets; moving between the two actions stops the countdown and leaves a prompt |
| 2.8 | E2E: S25 after a rollback snapshot: reason text, restored version, acknowledge, Try again sends `update-retry`. Policy switch sends `set-install-policy` |
| 2.9 | Text: EN, RU and ZH have a string for every state, step, deferred reason and code in D.7; a test fails on a missing key. Wording says "version", not "system" (I.4). ZH renders with the CJK font in a 3840x2160 capture |
| 2.10 | Remote only: every action on S23-S25 and the countdown is reachable by directions, OK and Back from the default focus |
| 2.11 | `npm run typecheck`, `npm test`, the nine Box E2E drivers and the Linux package job stay green. UI frame budget: the S23-S25 E2E driver records frame intervals with `requestAnimationFrame` while the snapshot is polled and progress changes; no interval above 2 frames on the test display (120 FPS project budget where the display allows; the Box TV itself runs 4K at 30 Hz, 33.3 ms). No such driver exists today; M2 adds it |

### M3 Box qualification (owner window, recovery medium at hand)

| # | Check |
| --- | --- |
| 3.1 | Host level 1 installed by host maintenance; first level 2 image from a CI artifact adopted with `adopt --dir` (C.3a); platform shows as available on the TV; the hand-built image is still in the store |
| 3.2 | Real N to N+1 from a release (test channel, `-test` tag approved by the owner): automatic stage, countdown, install, "Updated" line. Downtime measured |
| 3.3 | NC artifacts, all refused on the Box: tampered archive, tampered manifest, manifest signed by a key that is not installed |
| 3.4 | Three bad images (crash at start, hang with a black screen, clean exit), locally staged through the `dev` path: each rolls back by itself, S25 explains, data and sign-in remain. Times against E.3 |
| 3.5 | Power cut during staging: old version runs, staging discarded. Power cut during the trial: previous version at next boot |
| 3.6 | Song playing: no countdown, no install; staging waits to load. Paused song: no install before 4 h (test with a lowered value) |
| 3.7 | Forced overlap: start a song while `podman load` runs. Zero added output xruns against a baseline run of the same song, and no change in frame pacing at 30 Hz (no added dropped frames in the compositor capture) |
| 3.8 | Safety net handshake live: during a bad trial the display session is not restarted by the crash net; after the rollback the net works again (kill the app three times with a signal) |
| 3.9 | Rollback by hand from S23 and return by `update-retry` |
| 3.10 | 24 h soak on the updated version: no updater restarts, hardware watchdog stays armed, budgets below hold |

### NFR budgets

| Budget | Target | Checked in |
| --- | --- | --- |
| Updater idle | Under 30 MiB RSS; wakes only for the check timer and socket requests; 0 % CPU between them | 1.24, 3.10 |
| Staging CPU, memory, I/O | One core at most, `Nice=19`, idle I/O class, 512 MiB, 4 MiB/s download | 1.24, 3.7 |
| Verification | Signature under 1 s; archive hash under 60 s; image load under 5 min; none of it during the install | 3.2 |
| Disk | C.5 | 1.10, 3.2 |
| Install downtime | p95 at most 60 s for a healthy install; worst case per E.3 | 3.2 |
| Rollback time | Typical under 3 min; worst case per E.3 | 1.21, 3.4 |
| Boot cost | At most 2 s without a trial, 5 s with one | 1.22 |
| Playback | Zero added xruns and unchanged frame pacing while a song plays, including the forced overlap | 3.7 |
| UI | 120 FPS project budget on S23-S25 where the display allows; on the Box no dropped frame at 4K 30 Hz from polling the snapshot (poll at most once per second) | 2.11, 3.2 |
| Socket | Every answer within 500 ms; response at most 64 KiB | 1.7, 2.1 |

## I. Risks and notes on the defaults

### I.1 Changes from the defaults and the decision record

| Topic | Change | Why |
| --- | --- | --- |
| Image selection | New `image.env` instead of rewriting `runtime.env` | `runtime.env` holds hand-edited settings; one owned one-line file is safe to write atomically |
| Staging trigger | Host starts staging by itself; the app only holds a busy lease | Works with any app version; satisfies "the Box stages by itself" |
| Budgets | 3 min rollback and 60 s downtime are typical values; worst cases are higher (E.3) | Real stop and start limits of the units add up to more |
| Trials | A second automatic trial after an inconclusive first one | A broken display session after an HDMI event crashes every version; blaming the new one would strand updates |
| Test key | Generated per CI run, not committed | No private key in the repository; a production Box cannot have trusted it |
| Key retirement | Host maintenance only | A manifest that could retire keys would let a stolen CI key retire the rotation key |
| Health | Added an `alive` heartbeat | Without it a renderer that hangs after `ready` passes the trial |
| Bootstrap | Explicit `adopt` of a CI-built level 2 image; the hand-built image is never a rollback target | A level 1 app can neither report `ready` nor ask for an install |
| Staging disk | Precheck counts the image twice | Podman keeps a temporary uncompressed copy of a piped archive |

### I.2 Defaults that need a second look

1. **Test version names.** `v0.26.7-test2` was published after `v0.26.7`. Under the pinned order it is older and no Box would take it. The order is right for anti-downgrade; the naming habit must change: test tags name the next version.
2. **CI-held key with automatic install.** Anyone who can push a tag and pass the environment approval can put code on the Box with no further step. The owner's approval click is the only gate. The rotation key helps recovery, not prevention. This is accepted by defaults 1 and 3 together; say so in the release runbook.
3. **Automatic install shows a black TV** for about 40 s and ends a song paused for more than 4 h. Start with `confirm` on the real Box until M3 passes, then switch to `auto`.

4. **Names in a public file.** The host rules treat user names as private. This file writes `<USER>` and `<UID>`. The image recipe must still carry a uid; decide whether the literal values may appear in the public recipe.

### I.3 Open risks

| Risk | Handling |
| --- | --- |
| Content of the hand-layered image is unknown | G.3 inventory before M0 closes |
| `/data` or an intermediate profile directory may be owned by the appliance user | The updater starts and reports `unavailable` with root reason `unsafe-state-dir`. It refuses every command except `snapshot` with `invalid-state`. Provisioning prepares `/data` and the profile ancestors as root-owned 0755 and keeps the profile leaves appliance-owned (C.1) |
| Where Podman puts the temporary copy of a piped archive | Pinned to `TMPDIR`; confirm in 1.20. If Podman ignores it, the copy lands on the root filesystem |
| Image store lock: a running `podman load` may delay an app restart after a crash | Measure in 1.21 and 3.7. If the delay exceeds 10 s, load into a separate store and move, or load only when no session is loaded |
| Older build with a newer Chromium profile | Snapshot restore covers automatic rollback; manual rollback restores when `stateSchema` differs; M2 confirms the exclude list |
| HDMI event during a trial causes a false rollback | Inconclusive rule and `update-retry` |
| VNC sidecar keeps the old image until a display restart | Pruning retries; documented |
| No manifest expiry: a network attacker can hide new versions (never install old ones) | Accepted. `lastCheck` is visible on S23 |
| Wrong clock on the Box breaks TLS | Shown as `network`; no bypass |
| GitHub unreachable or throttled where the Box lives | `SINGZ_UPDATE_BASE_URL` mirror |
| Release assets are public, including `-test` builds | Accepted; signing gives authenticity, not secrecy |
| Rehearsal VM cannot run the arm64 image | Stub images in M1; the real image runs first in M3 |
| Someone with shell or physical access | Out of scope, as in the decision record |
| Bad kernel or host change | Not covered until system updates exist |

### I.4 Spec edits that go with this file (default 4)

| Place | Edit |
| --- | --- |
| UPDATE-02 | Split: UPDATE-02a app rollback (this file), UPDATE-02b system rollback by boot health (later) |
| A21 | Split: A21a "new app version fails its trial or power is cut: previous version restored, data kept, TV explains"; A21b unchanged text, deferred |
| J15, S23-S25 | "version" instead of "system" and "boot"; S25 "Continue or try again after the previous version was restored" |
| UI strings | `journey.system.current` "Current version"; `journey.system.rollback` "Restoring previous version"; `journey.system.rollbackAction` "Go back to previous version"; dialog texts likewise, in EN, RU and ZH |
| Runbook | The line that calls signed updates unavailable changes when M3 passes |

### I.5 Host settings (`/etc/singz-box/updater.env`, `root:root` 0644)

| Variable | Default | Meaning |
| --- | --- | --- |
| `SINGZ_UPDATE_REPOSITORY` | set at install | `<owner>/<repo>` |
| `SINGZ_UPDATE_BASE_URL` | `https://github.com/<owner>/<repo>` | A.6 |
| `SINGZ_UPDATE_CHANNEL` | `stable` | `stable` or `test` |
| `SINGZ_UPDATE_BOARD` | `orangepi5plus` | Must equal `target.board` |
| `SINGZ_UPDATE_CHECK_HOURS` | `6` | 1 to 168 |
| `SINGZ_UPDATE_RATE_KIB` | `4096` | Download cap per second |
| `SINGZ_UPDATE_INSTALL_HOURS` | empty | F.3 |
| `SINGZ_UPDATE_IDLE_SECONDS`, `SINGZ_UPDATE_PAUSED_IDLE_SECONDS`, `SINGZ_UPDATE_COUNTDOWN_SECONDS` | `1800`, `14400`, `60` | Sent to the app in `policy` |
| `SINGZ_UPDATE_ALLOW_DEV` | `0` | `1` enables `stage-file` for `dev` manifests (qualification only) |

The updater uses Python 3 from the host with the standard library only, plus the `minisign`, `zstd` and `podman` programs. It runs Podman as the appliance user (rootless store on `/data`), never as root.
