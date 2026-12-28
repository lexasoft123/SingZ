# The desktop's second copy of every song

Status: **released** (2026-09-07). Under native playback the renderer now lets
its decode of every lane go the moment the core is playing, and fetches back
whatever a later reason needs. What follows is the scope as it was measured
and argued, then what the release actually turned out to be — including the
double meaning the scoping pass had NOT found, which was the largest single
piece of the work.

## The cost

Under native playback the desktop holds each song TWICE: the core's decoded
lanes in the graph, and the renderer's `AudioBuffer` per lane. Measured by
`player-session-e2e.cjs` on a quiet Mac, native against legacy:

| phase | legacy | native | delta | after the release |
|---|---|---|---|---|
| idle in player | 624 MB | 704 MB | +80 | +86 — unchanged, and should be: nothing has played yet |
| playing | 672 MB | 805 MB | **+133** | **+23** |
| pitch change | 659 MB | 813 MB | +154 | **+28** |
| after leaving | 749 MB | 813 MB | +64 | **−60**, and green |

Those were the four rules that harness reported red "by decision": legacy holds
one copy of the song, native held two. The right-hand column is the same four
rules after this work, on the harness's own 122 s song. `playing` and
`pitch-change` are still nominally red at +23 and +28 MB, but that is the
collector finishing rather than a copy: the probe below shows the bytes are
gone about five seconds after Play, and the harness samples at 2.5.

**And it is macOS-only value today.** `desktopNativePlaybackPreferred` returns
the stored choice, else `platform === 'darwin'` — Windows is still Web Audio by
default, so the whole Windows fleet still needs every lane resident. The
memory-constrained half of the fleet gets nothing from this until native is
the default there too.

## Who needs the decoded buffer

Enumerated from the code, and the first draft of this list was wrong in a way
that would have wasted the work — see below.

1. **Web Audio playback** — the legacy backend, and the fallback when native
   refuses. Every lane, resident, for as long as it plays.
2. **`computePeaks`** (`makeTrack`, App.tsx) — one-shot at load.
3. **Zoomed waveform drawing** — `@singz/ui`'s `Waveform` reads
   `getChannelData` only when `span * n < RAW_THRESHOLD_BUCKETS` (600). Every
   wider view draws from `peaks`. Inside that component, every read of the
   buffer lives in that one branch.
4. **`duration`** — and not just once at load: `Engine.load` derives
   `this.duration` from `t.buffer.duration`, `applyLoop` and `start` read
   `src.buffer.duration`, `TrackStack` reads it per lane per render, and
   App.tsx reads it for the added-track notice. `UITrack` has no `duration`
   field, so carrying it is a new field plus an engine change, not free.
5. **LyricsEditor's vocals envelope** — `engine.getTrackBuffer('vocals')`,
   while the editor is open.
6. **The splitter's `needsPcm` leg** — `originalBufRef` is rendered through an
   `OfflineAudioContext` into `provideSplitInput`, on demand and arbitrarily
   long after load. A placeholder there hands the splitter silence, with no
   error.
7. **The analysis refs** — `drumsBufRef`, `bassBufRef`, `vocalsBufRef`,
   `instBufsRef`. These are the declared fallback in `analysisStems` and
   `melodyInput` when a stem file cannot be read at its own rate, and they are
   read live at Re-detect, not only at load.
8. **`prepMelody`'s staleness gate** — `melodyFitsSong(stored.f0, hopSec,
   buf.duration)` with `buf = vocalsBufRef.current`.

## Measured, 2026-09-07: the bytes are reclaimable, and only a COMPLETE release returns them

The doubt this had to settle was whether dropping references returns anything
at all, given Chromium has no `AudioBuffer.release()`. A driver opened
Deutschland (323.06 s, six stereo lanes) under native playback, forced GC with
`--js-flags=--expose-gc`, and read the RENDERER process alone with
`footprint -p <pid>`:

| | renderer footprint |
|---|---|
| holding the lanes | 914 MB |
| after dropping ONLY `engine.tracks[].buffer` | 865 MB |
| after also dropping the React lane state and the analysis/original refs | **126 MB** |

**This is NOT the number "The cost" reports, and the two must not be
compared.** `player-session-e2e.cjs` sums `top`'s MEM column across the whole
process tree — main, renderer, GPU, utility — on its own ~2-minute staged
song. This is one process, a different metric, and a song two and a half times
longer. It answers a different question, deliberately: *is the renderer's copy
reclaimable at all?*

Three conclusions:

- **Reachability is retired.** 788 MB came back. Those six lanes are
  6 × 323.06 s × 2 ch × 48 kHz × 4 B = 744 MB decimal — the same order, and
  the excess is consistent with the peaks and analysis arrays going with them.
  (`footprint` reports binary units and the computed figure is decimal, so
  this is an order-of-magnitude agreement, not a match.) The rate is the
  OUTPUT DEVICE's, not the file's — `decodeAudioData` resamples, so the same
  song costs 684 MB against a 44.1 kHz device. The harness's staged song is
  122.4 s, which scales to ~282 MB — still well above its largest delta, so
  the comparison below is a cross-song extrapolation, safe in direction
  rather than in magnitude.
- **Timing is NOT retired.** This run forced GC, which production does not.
  The Risks section below still stands in full.
- **A partial release returns 6% and looks finished.** Dropping the engine's
  lane references alone — the obvious change, and what the first draft of this
  scope described — moved 49 MB of the 788.

One thing the experiment implies that "The cost" does not say: the +80…+154 MB
the harness reports is what NATIVE ADDS, i.e. the core's own decoded lanes.
The renderer's copy — what this work removes — is the larger figure. Releasing
it should take native's footprint BELOW legacy's rather than merely level with
it. If it does not, the two copies are not the same size, and that is worth
knowing before anything is claimed.

## What the first draft got wrong

Both errors were found in review, before any code.

**The analysis refs pin the same objects.** (7) holds its own references to the
very `AudioBuffer`s the lanes hold. Dropping `track.buffer` alone frees
almost nothing — 49 MB of the 788 measured above — and the work would look
done. Any release has to cover the lane, the four analysis refs and
`originalBufRef`, or be scoped so those refs
are re-read from files instead (which is what `analysisStems` prefers already;
the refs are its fallback).

**There is no zero-length placeholder.** The first draft's central claim was
that `Waveform` guards on `buffer.length > 0`, so an empty `AudioBuffer` would
let a released lane keep the prop type and no kit change would be needed.
Chromium will not construct one: `createBuffer(1, 0, 48000)` and
`new AudioBuffer({length: 0})` both throw `NotSupportedError` (measured in this
tree's Electron 43.2.0 / Chrome 150). The smallest legal buffer is length 1,
which PASSES that guard and draws a flat one-sample line at deep zoom instead
of falling back to peaks. `WaveformProps.buffer` is non-nullable, so `null` is
not available either. **So `@singz/ui` needs a change** — a nullable buffer, or
a released flag the guard keys on — and this is a cross-package change, not a
contained one.

**And `prepMelody` makes a placeholder dangerous, not just wrong.** A
zero-or-one-sample duration makes every stored melody look like it was tracked
from a different song, so the line re-tracks and auto-saves on every open —
the exact corruption `melodyFitsSong` exists to catch.

## Every holder has a second meaning, and that is the actual work

Discovered by doing the first two steps rather than by reading. A holder is
never only "the samples": each one is also a CONDITION somewhere, and
releasing it answers that condition wrongly and silently. The type system
cannot see any of this — `stamp-upgrade-e2e.cjs` caught the first one, unit
tests and typecheck were green throughout.

- **`vocalsBufRef`** is the samples AND "is there a song to measure". The
  melody staleness gate read `buf.duration` for the length and `!buf` for "no
  vocals lane at all — adopt whatever is stored". Release the buffer and the
  second reading fires: a stale v1 melody is adopted instead of re-derived,
  which is the cross-song contamination that arm exists to prevent. Fixed by
  giving the length its own ref, set wherever the buffer is.
  Beware the obvious repair: reading the length from `tracks` instead looks
  equivalent and is not. `prepMelody` runs inside the load, before React has
  committed the lane state, so `tracksRef` is empty there and the gate takes
  the same wrong arm. It has to be a ref written beside the buffer.
- **`originalBufRef`** is the samples AND "can a split provide PCM".
  `if (status.needsPcm && originalBufRef.current)` skips `provideSplitInput`
  entirely when the buffer is gone — no error, no PCM, a split that proceeds
  without its input. The song file is on disk (`song.path` is right there in
  the same call), so this one wants a re-decode, not a guard.

  Do it WITH the release, not before. That ref is only populated when a raw
  song file is opened — for a project that already has stems it is null
  today, so re-splitting one already takes the skip branch. Adding the
  re-decode on its own therefore changes a live path (every `needsPcm`
  re-split gains a decode and an offline render) for no benefit until
  something is actually released. Written and reverted once for that reason.
  Note also that `media:read` THROWS on an unauthorized path, so the read
  belongs inside the try, not just the decode.
- **The four analysis refs** are the fallback AND what Re-detect reads live.
  `analysisStems`/`melodyInput` prefer `decodeStemAtFileRate(path)` and use
  the refs only when a stem cannot be read at its own rate, so releasing them
  removes a fallback rather than a primary — but it removes it at Re-detect
  time, not at load, which is where it will be noticed.

The lesson for the remaining steps: for each holder, find what asks "is it
there?" before deciding what to do about the samples themselves.

## The release, as built

One `AudioBuffer` per lane, held in the engine, nulled by
`releaseLaneBuffers()` and fetched back by `ensureTrackBuffer(id)`. Around
that:

- **The release is gated on `nativePlayback.active`**, not on the preference
  or on the load. Native decides at every Play whether it can take the song
  (`tryStart` can decline the fifth Play of a song it took four times), and
  the Web Audio fallback lives on the other side of that decision. So the
  buffers go only once the core is demonstrably playing, in `performPlay`,
  before the `emit()` — one notification, one consistent picture.
- **A released lane is always recoverable**, and this is what makes the whole
  thing safe rather than merely careful: native REFUSES a song any of whose
  lanes lacks a readable path (`desktopNativePlaybackSupported` checks every
  one). A lane with no path is therefore never released.
- **Web Audio never starts on a partial mix.** `performPlay` awaits
  `ensureLaneBuffers()` before the fallback and throws if any lane cannot be
  restored. A decode costs a second or two of silence at Play; a mix quietly
  missing a lane costs the singer the take.
- **The engine still does not speak to `window.singz`.** It is handed a
  reader (`setLaneReader`) and decodes with its own context, so the samples
  come back at the output device's rate, exactly as at load.
- **The engine is the only owner.** `UITrack` carries no samples; the load
  paths hand the freshly decoded audio straight to `engine.load` in a map that
  goes nowhere else, and `loadLanes` takes what it is given for new lanes and
  leaves every existing lane to the engine (which may hold nothing, and reads
  its file again when something needs it). Why this rather than a mirror is
  the section above, and it is the difference between this working and not.

## A reference in React state cannot be released, and a green rule said otherwise

The largest finding, and it was invisible to every test. With the engine
reporting `lanesResident === false` and the app's own lane state reporting no
buffers, the renderer's footprint did not move: 810 MB before Play, 900 after,
882 after a forced collection. The harness's new residency rule passed the
whole time, because it asked the two places that had genuinely let go.

A heap snapshot said where the other reference was:

```
AudioBuffer ← buffer in Object ← [5] in (object elements) ← elements in Array
            ← tracks in system / Context / scope
            ← context in closure ""  ← onToggleKaraoke in Object
            ← pendingProps in FiberNode ← sibling ← return ← return
```

`toggleKaraoke` is a `useCallback` whose dependencies do not include `tracks`,
so React keeps the closure from an earlier render — and a V8 closure keeps its
whole enclosing CONTEXT, which holds that render's `tracks` array, which held
the buffers. A fiber holds that closure as a prop. Nothing the release does can
reach it, and no amount of `setTracks` can either: the surviving array is a
previous one.

This generalises past `tracks`: **any `AudioBuffer` reachable from a render
scope is pinned by the first memoized callback that outlives it.** So the fix
is not a better mirror. It is that React holds no samples at all: `UITrack`
lost its `buffer` field, the engine is the single owner, `TrackStack` asks
`engine.getTrackBuffer(id)` at render time, and a plain boolean —
`lanesResident`, which no closure can pin into anything expensive — is what
re-renders the stack when the engine's answer changes.

`tests/e2e/mac/lane-residency-probe.cjs` is the instrument, and it opens by
proving itself: it allocates 512 MB of `AudioBuffer`, drops it, collects, and
refuses to judge the app unless that returns. (It does: −513 MB. Which is what
made "the engine says it let go and nothing came back" a fact about the app
rather than about `window.gc()`.)

Measured after the ownership change, same song, same probe:

| | renderer footprint |
|---|---|
| no song open | 55 MB |
| holding the lanes | 810 MB |
| native playing, 3 s after Play | 900 MB |
| left alone, no forced collection | **290 MB after 5 s** |
| after a forced collection | 135 MB |

So the bytes come back on their own, within about five seconds of Play, without
anything asking. The +90 MB at Play and the five-second delay are both the
collector's schedule, not a leak — and the "no gc" row is why the harness's
`playing` footprint rule, sampled 2.5 s after Play, sees the release only
sometimes.

## The four analysis refs were also FOUR SONG IDENTITIES

The scoping pass had these as "a fallback, read live at Re-detect". They were
also the thing seven `if` statements compared to decide whether the song had
changed under a running analysis:

```
if (drumsBufRef.current !== drums) return // song changed mid-flight
```

That is an identity check that only means what it says while the ref outlives
the whole pass. The moment a lane can be let go, a release mid-analysis reads
as a song switch and the pass abandons its work — quietly, and only under
native playback, and only on songs long enough for the release to land first.
Every one of them is now `loadSeq`, which is what the other twenty long-running
analyses in `App.tsx` already asked.

With that, the refs answered nothing that something else did not answer
better, and all five are gone: `drumsBufRef`, `bassBufRef`, `vocalsBufRef`,
`instBufsRef` and `originalBufRef`. What replaced each meaning:

| the ref used to mean | now |
|---|---|
| "this song has drums / harmonics / vocals" | `hasStem(id)` / `hasHarmonicStems()`, off `audibleIdsRef` |
| "the song has not changed under me" | `loadSeq` |
| "the analysis fallback samples" | `laneSamples(id)` — a re-decode, only on the path where a stem file cannot be read at its own rate |
| "a split can hand over PCM" | a re-decode of `song.path`, inside the try, since `readAudio` throws on an unauthorized path |
| "the vocals are long enough to judge a stored melody" | `vocalsSecondsRef` (landed earlier) |

`melodyInput` can now answer null — neither the file nor a re-decode — and
`prepMelody` stands its status back down to `none` when it does, so a later
prep can try again rather than find `computing` forever.

## Shape, as scoped

- ~~Kit first: `Waveform` takes a nullable buffer and falls back to peaks.~~
  **Done** — `@singz/ui` v1.7.0, and both apps are on it.
- ~~`UITrack` carries `duration`.~~ **Done** — the lane carries it, and the
  song length, the per-lane view fractions, the added-track notice and the
  start-offset clamp all read it rather than a buffer.
- ~~The melody staleness gate stops reading its length off the buffer.~~
  **Done** — `vocalsSecondsRef`, see above for why not `tracks`.
- ~~**`prepMelody`'s `if (!buf) return`.**~~ **Done** — it asks the inventory
  (`hasStem('vocals')`) instead. "The vocals samples are not resident" is a
  fact about memory; answering it there would have left the pitch strip empty
  on every song the native graph was playing.
- ~~Release covers the lane AND the analysis/original refs.~~ **Done** — the
  refs are gone entirely; see above.
- ~~Re-decode on demand.~~ **Done** for the editor (`ensureTrackBuffer`), the
  split's PCM leg, the analyses' per-stem fallback and the Web Audio
  fallback. **Not done, deliberately, for deep zoom**: past the 600-bucket
  threshold `Waveform` draws from `peaks` instead of fetching a hundred
  megabytes back for a picture. Peaks are what every wider view draws from
  anyway, so this degrades detail rather than blanking, and a fallback to Web
  Audio restores the sample-accurate draw as a side effect.

Nothing here is new machinery — the phones do lazy decode plus explicit
release for the same reason, with harsher consequences (a jetsam kill on the
fifth song).

## Risks

- **The fallback path is the sharp one.** Native refusing must still reach
  audible Web Audio playback, now with a decode in front of it.
- **Zoom must not stutter**, and must never blank: draw peaks until the decode
  lands.
- **GC is not release.** Chromium has no `AudioBuffer.release()` (the phones
  patched one in — audio-api patch 4). Dropping the last reference is all the
  renderer can do, so the rows move on the collector's schedule, not ours —
  the measurement above forced GC explicitly, which production will not. The
  harness samples per phase, so confirm the rows actually move before claiming
  them.
- **`prepMelody` and Re-detect are the blast radius** if a release is wrong:
  a wrong duration corrupts a stored line and saves it.

## The open no longer decodes at all (2026-09-13)

The release above let the renderer's copy go a few seconds AFTER Play. The
open still made it: every lane decoded through `decodeAudioData` before the
song was on screen, for a duration, the lane waveform (`computePeaks`), the
phones' envelope (`laneEnvelope`) and the silent guitar/piano test — then
handed to `engine.load`, then released once the core, which had read the
same files itself, was playing. Measured with `open-steps-e2e.cjs` on this
Mac, Deutschland (323 s, six lanes): "Reading the stems" 1621 ms of decode,
"Drawing the waveforms" 929 ms of JavaScript peak passes, click to ready
2680 ms. The Windows fleet runs about ten times that.

Now, when native playback will play the song (`desktopLaneMeasureApplies`,
`audio/lane-measure.ts` — the facade's own backend gate with neutral
controls), the renderer asks the addon for exactly those three things
instead: `measurePlaybackLanes` (`native/playback/lane_measure.h`) reads
every lane once through the streaming source, in blocks, on a thread per
lane, and answers with the header, `computePeaks`' statistic at
`computePeaks`' bucket count, `summarizeLanePeaks`' envelope and the
whole-lane RMS — retaining nothing. The engine's lanes carry `buffer: null`
from the first frame; `lanesResident` is false from the open; every consumer
listed under "Who needs the decoded buffer" already knew how to fetch the
samples back through `ensureTrackBuffer`, because the release taught them.

Same song, same driver shape (`open-native-e2e.cjs`): the six lanes measure
in 430-500 ms, click to ready 562 ms, no `AudioBuffer` anywhere in the
renderer, native Play advancing, and the measured vocals against
`computePeaks` over a decode fetched back afterwards: 99.92% of 323,056
buckets within 0.05 (the decode is at the device's rate, the measure at the
file's — resampling ripple, which is why the exact pin is the ctest,
`tests/native/lane_measure_tests.cpp`, against the full decode).

Two things it deliberately does not change. A lane the measure refuses — a
WAV in a v1 project, a custom track in a format the streaming source does
not read, a file that will not open — decodes exactly as before, one lane at
a time, so the measure can make an open faster and never make one fail that
used to succeed; main logs every refusal (`lanes measured · 5/6 lanes …
decoding instead: …`, at info for a format the source does not read and at
warn for a file that could not be read). The gate is decided ONCE over every
lane the song will have — stems and the singer's added tracks alike —
because Play asks the same gate over the same set: six FLAC stems judged on
their own said "native" while the mp3 custom track beside them made Play
say "legacy", and the first Play then decoded six lanes in front of the
first sound. Caught in review, pinned by a unit test.

And the addon's first load used to be paid by the prepare-ahead, 400 ms
after the song was up; it is now the first thing an open asks for. What it
cost was not the dev tree's source fingerprint (68 ms) but the `require`:
macOS validates a Mach-O it has never mapped on its first dlopen — 200 ms
warm, 950 ms right after launch — and the loader staged a FRESH random copy
of the addon on every launch, so every launch paid it, and with this change
the first open after launch paid it too (the session harness, which opens a
song the instant the library appears, showed it as +1 s on the first open).
The staging is content-addressed now (`stageArtifactForLoad`, capture.ts):
the same bytes go to the same private path, checked for owner, mode and
exact bytes before they are mapped, so the OS validates each artifact once;
anything that fails a check falls back to the per-launch random directory.
The renderer also warms the addon 800 ms after mount, so even that once is
off every path a singer waits on.

## The open waits for headers, not drawings (2026-12-06)

The measure above was still one call that answered the header AND the three
statistics, and the open awaited all of it. That is fine for a lane on a local
disk; it is not for one that is not there yet. A field open waited **11.8 s**
on one custom track's measure — a whole-file read of a file still in the
cloud — before anything could be prepared or played, for a duration that sits
in the file's header, and a cold #143 disk cache missed every lane besides.

What the open needs from a lane is its length and that the core can stream
it. So the measure has two steps now (`statistics` on the request;
`lane_measure.h`):

- **The probe** (`statistics: false`) opens the streaming source, answers
  `info()` and stops: no block is read, the cancellation callback is never
  polled, and the result carries `peaks`/`envelope` empty. `readLanes(…,
  {progressive: true})` awaits only this, and `engine.load` follows at once.
  A cache hit is still answered whole, so a warm open is as complete and as
  synchronous as it ever was. **A probe's result is never written to the
  cache.**
- **The statistics** (`measureLaneStatistics`, `audio/lane-measure.ts`) start
  after the graph's prepare (`engine.nativeAheadSettled`, which only observes
  the prepare-ahead scheduler and gives up after 15 s), one group at a time —
  the stems, then the added tracks — because the core's "current measure" rule
  lets a newer scan cancel an older one, and a cancelled scan is asked again
  (3 attempts, while the song is still the open one). They arrive as a guarded
  patch: `loadSeq` AND the lane's own path must still match, and only
  `peaks`, `scale` and `envelope` move (and `measuring` clears) — never a
  duration or the lane list, which the prepared graph was adopted by. Until
  then a lane draws a flat line, quieter than a silent lane's, and carries no
  envelope, so a save in the window cannot write zeros into project.json.
- **A lane that fails its probe** is dropped on its own with today's notice
  when it is a custom track; a stem that fails sinks the open, as it always
  did. **A silent guitar/piano** can only be known from the RMS, so a COLD open
  keeps it in the graph (the graph's lane list is never edited after it is
  prepared) and hides it from the screen, with the same notice, when its RMS
  arrives; a warm open still leaves it out up front.
- **The inventory the analyses read waits for those RMS values.** A cold open
  installs a provisional stem inventory (`audibleIdsRef`) that still holds a
  guitar or piano whose RMS has not arrived. Playback and the ready state never
  wait for it, but the analyses that vote on the stems do: the key, the beat
  tracker's inputs, the neural beat mix and the combined pass (when it owes
  one of them) read the inventory through `settledInventory`, which waits on
  `StemInventoryGate` (`audio/stem-inventory-gate.ts`) until every pending
  optional stem has answered — so a quiet guitar the app then classifies as
  silent is never part of a key that is stamped current and saved. Only the
  optional stems gate it (a slow added track does not hold the key), the gate
  belongs to the newest arm of the song's statistics, and a melody-only pass
  never waits. **Known cost:** a combined pass that owes the key or the beats
  is ONE child, so on a cold open its pitch strip also waits for the stems'
  statistics (the prepare-ahead settle, at most 15 s, plus about a second of
  reading); splitting the melody out of that child was judged not worth a
  second spawn. The wait has a ceiling (`INVENTORY_CEILING_MS`, 45 s) — the
  song's, not each call's: when it is reached every analysis already waiting
  is let go together, and later ones do not wait it out again until the stems
  answer; a folder move re-arms the scan, so the waiters' ceilings start over —
  and a failed measure opens the gate too: the analysis then goes on with the best
  known inventory and is told so (`exact: false`, sampled WITH the inventory,
  not at apply time, so a later re-measure cannot make an earlier answer
  look exact). A key derived from such an inventory is shown but not stamped
  or saved (`applyKeyRef`), like the melody-histogram fallback.
  **So is the beat grid.** Every input a grid is derived from carries its own
  exactness — the inventory each analysis read, the neural lattice rendered
  from one (`fetchMlGrid` returns `{ grid, exact }`), the combined pass's stash
  (`exact` covers both) — and a grid is exact only if every input it USED was:
  the lattice, and this block's own inventory whenever it ran the child or the
  in-app tracker itself. `gridFromDetection(det, prev, exact)` has no default
  for that argument. An inexact grid (1) carries no `detVersion`, so every
  gate and the metronome panel see a grid still to be detected — the next pass
  over the song, or Re-detect, replaces it from a settled inventory — and (2)
  is remembered as provisional, so `storableGrid` keeps it out of the project
  file: melody, key and manual saves serialise the one grid the screen holds,
  so declining only its own autosave would not do, and main keeps the stored
  grid when a save carries none (`mergeStoredSettings`). A grid that carries
  the singer's corrections is not remembered as provisional, so a Re-detect
  over an edited grid still takes them to the file: their bar lines, and the
  removal of the last one, which `clearUserBar` leaves as an explicit empty
  `userBars` and an inexact grid carries on (without it a removal waiting for
  a deferred autosave would be re-derived into an untouched grid, withheld,
  and the file would keep the bar). The marker rides on inexact grids only,
  so the next exact detection drops it. Cost, accepted: for the rest of the
  session a later inexact Re-detect after that removal is still storable and
  can replace a stored current grid by an unstamped one, which the next open
  re-derives; nothing is lost. A singer's hand edit of a
  provisional grid makes a NEW grid, which is saved: a bar-line edit
  (`setUserBar`/`clearUserBar`) keeps `source: 'auto'` and stays unstamped, so
  the next open re-derives the beats from a settled inventory and re-folds the
  bar lines; a tempo or shift edit (`handleBeat`: tap, halve, double, shift) is
  `source: 'manual'`, which is hand-tuned and kept as the singer made it.
  Re-detect on an unsettled inventory shows its grid the same way and a Save
  does not write it (unless it carries bar lines or their removal).
- **Hiding a soloed lane is awaited.** The engine's `anySolo` is over its own
  lanes, so a silent lane that is hidden while soloed would silence every
  other lane with no control left (Unsolo All lists only the lanes on screen).
  `LaneStatisticsSession` therefore keeps such a lane on screen until
  `engine.setSoloAccepted(id, false)` has been accepted, rechecks the song, the
  arm and the lane's path after the await, and reads the engine's own solo
  state before it hides the row. If the engine refuses (native recovery, an IPC
  failure) the row stays, with its drawing and its solo showing, and a notice
  names the lane (`app.native.soloNotReleased`). A lane whose solo the singer
  changed after the release began stays too, without a notice: their request
  can still be queued behind the automatic one, so the engine's accepted state
  is not the lane's last word, and a hidden lane that then took the solo would
  silence every other lane with no row to clear it. `App.handleSolo` therefore
  tells the session (`noteUserSolo`, a synchronous per-lane revision) before it
  asks the engine; Unsolo All goes through the same handler.
  The analyses' inventory follows the RMS alone and does not wait for the reply.
- **A project folder that moves under pending statistics** (a rename, or an
  import with "move" or "copy": `commitRename`, `handleImport`) is a statistics
  hand-off, `LaneStatisticsSession.follow`: every lane whose file was under
  the old folder (`audio/lane-relocation.ts`) gets its `sourcePath`, and the
  engine's lane its path — ALL the engine's lanes, not only the rows on screen:
  a silent guitar or piano leaves the rows but stays in the graph, and
  `engine.lanePaths()` is where the session finds it
  (`engine.relocateLanePaths`, which keeps the lane
  list, the mix and the position and rebuilds the graph prepared ahead), the
  scans still owed for the old paths are dropped, and the lanes still on their
  headers are measured again at the new ones — without moving `loadSeq`, which
  would retire every other analysis in flight. A save re-anchors added tracks
  (`reanchorCustom`) but does not move the folder, and does not take this
  path. A lane that reads a file outside the folder (a track still read from
  where it was added from) is left where it is.

Per-lane timing is on the log line: `lanes probed · N lanes · X ms ·
open/read ms: vocals 0/0, …` and `lanes measured · … open/read ms: vocals
0/103, …`. A lane whose OPEN is slow was waiting for its file; one whose READ
is slow was reading — opposite fixes that used to be one number.

The cache key (`src/main/lane-measure-cache.ts`) changed with it: size plus
mtime **within 2 ms** — the tolerance `stemHashes` already uses — in place of
exact mtimeNs/ctimeNs/inode. iCloud rehydration truncates mtimes by ~300 ns
and replaces the inode, so the exact key missed every cloud lane on every cold
open. The tolerance cannot be hashed into the entry's name, so the name is
(path, size, policy) and the entry's header carries the mtime, compared on
read; the version moved to 2, so old entries simply miss. The waveform seed's
`contentKey` still binds the mtime, because native's `sourceKey` is
content-bound. The honest cost, stated: a rewrite that keeps both size and
mtime is accepted, as it is for `stemHashes`.

`tests/e2e/mac/open-pending-measure-e2e.cjs` holds the contract against the
real app: one lane's statistics are held in main (`SINGZ_E2E_HOOKS=1`,
`src/main/lane-measure-hold.ts`), the song reaches ready and **plays** while
they are held, and the waveform arrives by itself on release. On this Mac,
Deutschland: click → ready 1033 ms with vocals' statistics held; native Play
advancing 0.02 → 1.52 s over the held measure; the waveform on screen 902 ms
after release. `tests/unit/lane-measure.test.ts` pins the same in-process (the
open resolves while a lane's statistics promise is pending) and fails on the
renderer that awaits them.

## The measurement

Two instruments, and the first one alone is not enough:

- **`tests/e2e/mac/open-native-e2e.cjs`** — does the open decode at all?
  It refuses to pass unless main's log says the lanes were measured, no
  lane has samples in the renderer after the open, native Play advances,
  and the measured picture agrees with a decode fetched back afterwards.
- **`tests/e2e/mac/lane-residency-probe.cjs`** — does the memory come back?
  One process, `footprint -p`, a forced collection, and a 512 MB control that
  makes the probe prove itself before it judges anything. This is what caught
  the pinned closure that every other check called green. It now finds one
  of two shapes and says which: an open that decoded (native off, or a lane
  the measure refused) gets the release measured as before; an open that
  measured its lanes has no copy to release, and the probe holds it to the
  stronger rule instead — the renderer over its no-song baseline weighs a
  fraction of a decoded copy, before Play and after it.
- **`player-session-e2e.cjs`** on a quiet host — is native still no worse than
  legacy for a singer? The four footprint rows and the residency rule beside
  them. Its `playing` row samples 2.5 s after Play, which is inside the window
  the collector has not finished, so read it together with the probe.

Run the melody/beat song-switch and bar-editing mac drivers too: the consumers
most easily broken here are exactly what those cover.
