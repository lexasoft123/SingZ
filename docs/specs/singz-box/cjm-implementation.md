# Box journeys implementation

The Box application integrates setup, collection preparation, playback, queue,
phone controls, storage, diagnostics and maintenance screens with shared SingZ
services. Network provisioning and system updates require an appliance OS service;
unsupported operations remain unavailable rather than reporting simulated success.
See [the product specification](spec.md) for the complete customer journey and
[the runbook](runbook.md) for reproducible checks.

## Application boundaries

- `src/shared/box-contract.ts` defines the typed service contract. Renderer
  adapters consume its result objects instead of duplicating an API.
- `src/main/box/` owns Box persistence, verified collection preparation, approved
  phone sessions and the platform adapter. Project, Drive and audio behavior
  remains shared with Desktop.
- `JourneyHub` composes setup and settings pages under
  `src/renderer/src/box/journeys/`. The parent owns remote input, spatial focus,
  routing, audio and transport. The hub exposes `back()`, `open(page)` and
  synchronous `isInteractionLocked()` for navigation and transport guards.
- Box uses the production UIKit night tokens and Desktop font assets, with
  scoped styles in a 1600×900 logical surface uniformly scaled to a 4K TV frame.
  Long content scrolls inside that frame.

## State and safety contracts

Asynchronous reads are scoped to their current owner. Replacement requests,
unmounts and canceled operations invalidate older results. Current project,
playback and backend capabilities are rechecked when a command is issued.
Preference hydration cannot overwrite a newer safe-area or locale choice.

Confirmations default to Keep or Cancel. Cache removal protects the active
project, including while paused, and removes only verified downloaded cache;
it does not delete ordinary local projects or their cloud sources. Queue order
uses stable project identity and survives cache replacement.

Drive authorization and guest phone pairing are independent. Pairing uses a real
HTTP listener, expiring invitations, explicit TV approval and revocable sessions.
Phone snapshots expose opaque song/stem identifiers and human labels, not local
filesystem paths. Playback and mixing wait for authoritative engine acceptance.

System mutations require a fresh platform snapshot and capability/playback
preflight. Once installation or rollback commits, further mutation and outward
navigation remain locked until a later snapshot reports completion, or until the updater
has given no valid answer for 60 s (it restarts within seconds, so it is then gone). QR codes
encode backend-provided validated URLs; the renderer does not synthesize
connection, approval, update or recovery outcomes.

## Implementation coverage

“Implemented” describes the application contract; it does not qualify a missing
OS service or a physical hardware route.

| Screens / acceptance | Application behavior | Remaining qualification |
| --- | --- | --- |
| S01–S05 / A01–A06 | Boot readiness, welcome, EN/RU/zh-CN language, remote check, persisted safe area, offline continuation, reusable network/audio/account routes, persisted setup completion; no autoplay | Hardware readiness, remote compatibility and microphone setup |
| S06–S09, S20 / A07–A11 | Shared Drive account status/authorization, catalog and verified stems/lyrics preparation; cancellation/retry and offline cache; unavailable songs cannot open as ready | Real provider/network failures and supported appliance deployment configuration |
| S10–S15 / A12–A18 | Paused song open, native transport/lyrics, on-demand mixer, persistent queue, accepted saved mix, browsing continuity and complete wake-chord consumption | Audible output, sustained latency/reliability and supported physical remotes |
| S16 / A16 | Phone start/state/approve/deny/revoke/stop, backend URL/code/expiry, controller playback/mix/queue commands; no owner account access | Physical handset QR scanning and LAN reachability |
| S18–S19 / A04 | Real interface/link snapshots, fresh Wi-Fi capability checks, unavailable/offline/Ethernet states and retry; Internet is never inferred from a link | Wi-Fi provisioning, phone credential handoff and recovery network require the OS service |
| S21 / A11, A18 | Real cache/storage/free-space state; Keep-first confirmation; active-cache protection; completed eviction refreshes the library | Storage and interrupted-download failure injection on supported devices |
| S22 / A19 | Scoped diagnostics and audio/setup recovery; opt-in persistent Linux Box read-only reattach to the same host epoch/generation restores the actual project, synchronized lyrics and current native controls, with explicit Refresh/Stop fallback; approved audio/routing summary fields only, no raw object/log/secret serialization | Retained-recovery E2E qualification, device-loss recovery and hardware qualification |
| S23–S25 / A20–A21a | Contract level 2 with the host updater (level 1 answers still accepted), version/update summary, progress, recovery and install policy in EN/RU/ZH; command-time capability, state and playback guards; `ready`, `alive`, `busy` and `idle` reports; idle policy and the 60 s install notice; committed-operation locks; `reboot` and `reset` stay unavailable; unavailable updater version is labeled Application version | Signed versions, staging, the trial and rollback run in the host updater; real Box qualification (M3). A21b boot rollback is deferred |
| S26 / A22 | Real Drive sign-out, phone-session revocation and scoped cache removal; safe confirmation; capability-gated factory reset | Factory reset remains unavailable without a qualified OS service |
| Navigation / NAV-01/04/05 | Parent-only input, stable focus markers, confirmation isolation, Back/return context and valid focus restoration | Physical CEC/HID behavior and couch readability |
| Localization / A03 | Shared locale lookup, EN/RU/zh-CN dictionaries, key/placeholder parity; Box preferences remain separate | Long translations and Russian/CJK viewing-distance checks |

## Verification

Unit and service tests cover navigation, stale-result suppression, initial
preferences/focus, native-startup policy, accepted controls, cache safety,
Unix-socket mutation locks, authorization and localization.
The Linux package CI job runs these Box drivers; app drivers use isolated
profiles, and network journeys use a fake provider. The lyrics driver mounts
the production component and CSS in a headless browser.

- `tests/e2e/box-smoke.cjs`: prepared stems-only playback, lyrics, native frame
  continuity, mixer/queue, remote wake, 4K scaling and close/restart persistence.
- `tests/e2e/box-cjm-smoke.cjs`: setup, mock-provider Drive approval and verified
  download, phone approval/control/revocation, offline playback after sign-out
  and restart, and safe cache removal.
- `tests/e2e/box-lyrics.cjs`: six-slot lyric geometry, advance and seek motion,
  long-line fit and clipping, countdown, edge cases and shaped-word painting.
- `tests/e2e/box-catalog-metadata.cjs`: artist/title order, duration, row states
  and remote letter-rail navigation.
- `tests/e2e/box-microphone-persistence.cjs`: Linux host microphone intent,
  revision checks and continuity across UI and host restarts.
- `tests/e2e/box-package-launch-smoke.cjs`: packaged Desktop and Box identities,
  separate default profiles, keyboard navigation and persisted preferences.
- `tests/e2e/box-cec-input-smoke.cjs`: synthetic CEC keyboard mapping and repeats
  in an Electron window; no physical adapter is used.
- `tests/e2e/box-updates.cjs`: a fake host updater on the platform socket (golden
  snapshots for every update state, scripted transitions, every request
  recorded) and a fake audio socket. Covers `ready` (once, after the first screen
  and an audio answer; nothing when the renderer is held before first paint),
  `alive` in every phase once `ready` was accepted, `busy`/`idle` around a song session, the F.1 idle
  rows, the 60 s notice (Later, any key, auto install), S23-S25 including
  rollback recovery, the updater's real shapes (a blocked version found by a check,
  `unavailable` with a root reason in EN/RU/ZH, `rollback` without a version, and a
  post-rollback staged version that is never installed by itself with policy auto),
  remote-only reachability, the review's cases (a song the audio host still plays
  after a restart, a key racing the final host read, a Drive sync starting during the
  countdown, a refused first `ready`, a refused Later, a malformed host answer, the
  input lock while the host installs and on a page reloaded during an install, an
  unreadable postponement file (Try again only reads; Later is reached by remote),
  direction keys inside the notice, Later on S23
  with a refusing updater, an early accepted ready with a late trial, and a refused
  heartbeat), a ZH 4K capture and
  `requestAnimationFrame` frame intervals while the snapshot is polled. Also
  checks the phone URL port with `SINGZ_BOX_PHONE_PORT`. On Linux one scenario
  runs against the real Box audio host instead of the fake one.
  Linux CI runs it with the other packaged Box drivers (`scripts/ci/linux-package.sh`,
  report `box-updates-e2e.log`); it takes about nine minutes, well inside the job's limit.
- `tests/e2e/box-audio-host-smoke.cjs`: independent headless native host/socket
  controls, reconnect identity and shutdown. Alone it does not cover renderer
  close/restore.
- `tests/e2e/box-retained-recovery.cjs`: generated 180-second stems-only fixture,
  synchronized lyrics and a non-null project graph; private HOME/XDG/profile
  roots, muted logical routes and a device-free environment; actual
  `BrowserWindow.close` and Box relaunch while the independent host stays alive.
  Qualification requires a commandable running or paused transport, real UI
  project/lyrics/current controls/position, and the same host epoch and
  generation through close and read-only reattach after relaunch. Refresh while
  retained is safe and preserves that identity; explicit Stop is the controlled
  fallback and must confirm release of the reviewed identity. A test-only
  private Unix-socket recorder observes actual native RPCs and must reject
  forbidden automatic RPCs while permitting that explicit release. Final
  end-to-end qualification remains required.

The mock provider supplies deterministic network outcomes; it is not evidence
of a live provider authorization. Physical USB/HDMI stream telemetry verifies
routing and native frame progression, but cannot establish speaker audibility.
On explicitly driverless Linux CI, playback checks require advancing rendered
frames when the audible output projection is unavailable; they do not claim a
physical output clock. Where the projection exists, they require audible progress.
Short playback checks do not establish professional latency or long-run stability.
Microphone monitoring currently uses the external mixer. The retained-recovery
driver does not qualify FLOW 8 routing, physical microphones, CEC or audible
latency. Native-service crash/restart and power-cycle persistence are not
guaranteed.
