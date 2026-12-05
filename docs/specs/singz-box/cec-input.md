# HDMI-CEC remote input

The Linux Box UI owns a supervised Python 3 CEC follower. It uses the Linux CEC
UAPI directly; it does not parse CLI logs, inject global OS input, or control the
audio service. Desktop and the headless audio host never start it. Missing or
inaccessible adapters leave Box usable with keyboard/HID and phone controls.

## Input contract

| CEC user control | Box key |
| --- | --- |
| Select | Enter |
| Up, Down, Left, Right | Arrow keys |
| Exit / TV Back | Escape |
| Play, Pause | MediaPlayPause |
| Forward, Backward | MediaTrackNext, MediaTrackPrevious |

These are existing Box key semantics, including the current previous/next
behavior. TV volume, mute, power, standby and Stop are not translated. All input
passes through the normal remote focus and wake guard. A wake press and its
repeats must only reveal controls; a later distinct press may act. Native range
inputs retain their browser arrow-key defaults.

The helper accepts only TV-initiated user-control messages addressed to its own
logical address. It registers a Playback address and disables RC passthrough so
kernel-global keyboard input cannot duplicate app input. It never changes the
physical address or sends TV power, standby or active-source commands. Kernel
logical-address negotiation and core identity replies remain kernel responsibilities.
The helper answers only a valid TV-addressed Give Device Power Status query
with Report Power Status: On, describing this running appliance.

## Configuration and recovery

`SINGZ_BOX_CEC=0` disables the app bridge. Otherwise visible Linux Box launches
start it automatically; hidden automated app runs disable hardware input.
`SINGZ_BOX_CEC_DEVICE=/dev/cecN` optionally binds directly to one capable HDMI
**transmitter**, including when disconnected. In automatic discovery:

- One capable transmitter is selected even when disconnected.
- With several capable transmitters, the sole connected output is selected.
- If several transmitters are connected, discovery fails closed and asks for
  an explicit adapter choice.
- If several transmitters are all disconnected (physical address `0` or
  `0xffff`), the helper stays alive with `unavailable` and the bounded detail
  “Waiting for a connected HDMI CEC output.” It rescans every 200 ms, closing
  every unselected descriptor after each scan, and binds when one output is
  uniquely connected. No logical registration is claimed while discovery waits.

Receiver adapters such as
`snps_hdmirx` are rejected even when explicitly configured; an HDMI input cannot
receive the remote for the TV's HDMI output.
During automatic discovery an adapter that cannot be opened or queried (for
example `EACCES`) is skipped so another usable transmitter is still found; if
no candidate remains, the first access error is reported (`unavailable` with
its errno) rather than "no transmitter". An explicitly selected adapter's access
error is always reported.

The appliance launcher must opt in and expose the CEC character device to its
unprivileged UI container, with appropriate video-group access. New USB devices
may require recreating that container. The standard Debian Box package depends
on Python 3 and ships `resources/box-audio/cec-input.py`. Infrastructure device
exposure and kernel backport instructions belong in the `singz-box` repository.

The helper moves from discovery waiting (when no output is uniquely selected)
to adapter waiting, claiming and ready. Once selected, it keeps one process and
one owned descriptor through HDMI loss and return on that output.
Physical addresses `0` and `0xffff` mean waiting; it checks state every 200 ms
without repeatedly requesting an address while a claim is pending. If the kernel
clears the pending request itself, a new attempt is limited to once per second.
A changed
physical address, HPD pin event, lost event or playback address change among
4, 8 and 11 resynchronizes state in place. A kernel-cleared logical mask can
be reclaimed; a live logical address is never cleared for a physical change.
An invalid physical address blocks key delivery even if a stale mask remains.
In auto mode only, a disconnected bound output also checks other capable
transmitters at most once per second, reusing its existing descriptor when
inspecting the bound adapter. If another output is connected, it releases only
its old registration and exits with code 2 and the detail “HDMI CEC output moved;
restarting input discovery.” The next normal supervised restart selects the new
output. A bound output with a valid physical address is never abandoned, even
if another output connects. An explicit adapter choice never follows other
outputs.

Settings → Diagnostics reports disabled/starting/connected/unavailable/error
and the latest recognized input time. The helper protocol still accepts exactly
`ready`, `unavailable` and `error`. Each status transition emits once: `ready`
means the playback address is claimed; `unavailable` while the helper lives
means waiting, with bounded detail such as “Waiting for an HDMI CEC physical
address.” or “Waiting for a CEC playback address.” Main releases held keys,
shows that detail and starts no retry timer while the helper remains alive.

Adapter discovery/access failures, device removal, foreign ownership and
unrecoverable errors can exit the helper. Only process exits start supervision
backoff: 5 s initially, doubling after consecutive unhealthy exits up to 60 s.
A process that remained alive for at least 60 s after first becoming ready
resets its next retry to 5 s, even when its final status was `unavailable`.
`SIGTERM` and `SIGINT` stop normally; unavailable/access failures retain exit
code 2 and internal I/O failures retain exit code 1.

Helper output is decoded as streamed
UTF-8, so a chunk boundary cannot split a multibyte character. Reload, focus
loss and disconnect release browser-held keys. A key code blocked as a held
repeat, or because it arrived on blur or before the window was ready, stays
blocked until a real release or until 2.5 s pass with no press of that code
(each further press restarts the quiet window). Some TVs never send CEC 0x45
User Control Released, so this keeps the key usable. A missing release is
recovered without allowing a delayed held wake press to act. No buffered input is replayed
into a reloaded or replacement window. Shutdown terminates the child with a
bounded fallback and releases only the helper's own logical-address claim.
Address registrations can survive a killed process. On restart, after acquiring
both exclusive roles, the helper may clear and reclaim only a matching SingZ
Box playback registration. Active owners and foreign or mismatched registrations
remain untouched; recovery does not require a display-driver reload or reboot.

The diagnostics API also exposes `lastReceiveToMainMs` and `lastPressAt` when
Linux supplies a valid receive timestamp. The interval compares the kernel's
`CLOCK_MONOTONIC` timestamp with Electron main's monotonic clock, preserving
nanoseconds as a decimal string across the helper pipe. It measures kernel
receive to main only; TV remote forwarding, CEC wire time, renderer work and
projector processing are outside this interval. Invalid or future timestamps do
not block input. TV focus colours and glow update without UIKit's desktop button
transitions on both focus entry and exit.

## Verification

- `npx vitest run tests/unit/box-cec.test.ts tests/unit/box-remote.test.ts` checks
  wake/repeats, focus, reconnect, bounded parsing and lifecycle with fake input.
- `node --test tests/tooling/box-cec-input.test.cjs` checks the real helper against
  injected UAPI operations and filtering/telemetry/power-status negative controls,
  without opening hardware. It includes cold disconnected start, lost-event
  resynchronization, changed playback addresses and 50 simulated hot-plug cycles.
  Multi-output cases include two transmitters plus a receiver, mirrored cabling,
  disconnected discovery, ambiguous connected outputs, explicit binding and
  cable movement. It reports simulated valid-address-to-input latency, checks
  one owned descriptor after selection and bounded descriptor use during
  discovery, and checks live helper allocations for growth. The Unix-only
  fixture is skipped on Windows. Set `SINGZ_CEC_TEST_HELPER` to an old helper
  snapshot when demonstrating the hot-plug regressions reject old behavior.
- `electron tests/e2e/box-cec-input-smoke.cjs` verifies real DOM key names,
  repeat flags and native slider behavior in a hidden isolated window. On Linux,
  run under `xvfb-run -a` with `--ozone-platform=x11 --disable-gpu`; use the
  supported virtual display for this BrowserWindow gate, separately from the
  headless audio-host gate. Both macOS and Linux ARM64 paths are verified.

Physical qualification remains separate: confirm the HDMI **output** adapter,
CEC enabled on the TV, its Box input selected, then use the actual TV handset for
Arrows/OK/Back/media and held wake sequences. Test disconnect/reconnect, UI
restart, display and audio stability. Synthetic tests cannot prove TV forwarding
or remote compatibility. On RK3588 the HDMI-QP output driver must implement CEC;
the mere presence of an HDMI-input `/dev/cec0` does not establish support.

### Power-cycle input diagnostics

The existing helper reports bounded counters at readiness and every five seconds:
received frames, accepted press/release frames, and rejected format, initiator or
destination. It reports current physical address/logical mask and only the last
frame header metadata (initiator, destination, opcode, length and receive status),
plus the last state-change address/mask. No key arguments or raw payloads are logged.
Helper counters restart with the helper; main records telemetry receipt wall time
and keeps app-lifetime delivered-event, not-ready-press and blocked-press counters.
Delivery counts mean Electron accepted injection, not that the renderer acted.
The snapshot is available through the existing diagnostics API. Ready means the
local address is registered; it does not establish that the display forwards keys.
Compare counters around a remote press after power-on to separate absent bus
traffic, filtering and main delivery. This adds no source announcement, power
command, global input or second CEC client. Reclaiming a kernel-cleared mask
uses the existing descriptor and retains the same ownership checks.

### Solicited power-status reply

A received TV logical-address 0 query (`0x8f`, exactly two bytes) directed to
our claimed playback address gets a directed `0x90 0x00` reply (On). It uses
`CEC_TRANSMIT` on the existing nonblocking descriptor, at most one attempt per
second and one pending completion, expiring after two seconds. No retry queue
is created. Busy/disconnected transmit errors are counted without stopping keys.
No reply is sent during startup or for foreign, broadcast, malformed or other
requests. This neither powers another device nor selects/announces a source.

Optional diagnostics distinguish `powerReplyQueued` (kernel accepted enqueue),
`powerReplyErrors`, `powerReplySuppressed`, `powerReplyCompleted` (successful
kernel TX result), `powerReplyFailed`, `powerReplyExpired`, and the last kernel
TX status. Enqueue does not prove delivery; a successful TX result does not prove
that the TV resumes forwarding remote keys. New fields are optional for older
helper/main combinations. Physical recovery still requires qualification.

References: [v4l-utils follower power-status handling](https://github.com/gjasny/v4l-utils/blob/master/utils/cec-follower/cec-processing.cpp),
[Linux CEC transmit/receive API](https://docs.kernel.org/userspace-api/media/cec/cec-ioc-receive.html).
