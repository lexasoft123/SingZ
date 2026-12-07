import { readdir, readFile, stat } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertDisjointLocalClosures } from './renderer-split-graph.mjs'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rendererRoot = resolve(projectRoot, 'out/renderer')
const assetsRoot = resolve(rendererRoot, 'assets')
const indexHtml = await readFile(resolve(rendererRoot, 'index.html'), 'utf8')
const entryMatch = indexHtml.match(/<script[^>]+src="\.\/assets\/([^"/]+\.js)"/)
if (!entryMatch) throw new Error('Renderer split check: initial renderer script was not found.')

const files = await readdir(assetsRoot)
const trainingChunks = files.filter((file) => /^VocalTraining-[\w-]+\.js$/.test(file))
if (trainingChunks.length !== 2) {
  throw new Error(`Renderer split check: expected primary/recovery VocalTraining chunks, found ${trainingChunks.length}.`)
}
const dropScreenChunks = files.filter((file) => /^DropScreen-[\w-]+\.js$/.test(file))
if (dropScreenChunks.length !== 2) {
  throw new Error(`Renderer split check: expected primary/recovery DropScreen chunks, found ${dropScreenChunks.length}.`)
}

const recoverableDialogs = ['LibraryImport', 'LogPanel', 'ProjectPicker', 'SetupModal', 'WhatsNew']
const dialogChunks = new Map(recoverableDialogs.map((name) => [
  name,
  files.filter((file) => new RegExp(`^${name}-[\\w-]+\\.js$`).test(file))
]))
for (const [name, chunks] of dialogChunks) {
  if (chunks.length !== 2) {
    throw new Error(
      `Renderer split check: expected distinct primary/recovery chunks for ${name}, found ${chunks.length}.`
    )
  }
}
const wizardChunks = files.filter((file) => /^SetupWizard-[\w-]+\.js$/.test(file))
if (wizardChunks.length !== 0) {
  throw new Error('Renderer split check: SetupWizard must stay eager to preserve download ownership.')
}
const signalsmithChunks = files.filter((file) => /^SignalsmithStretch-[\w-]+\.js$/.test(file))
if (signalsmithChunks.length !== 0) {
  throw new Error('Renderer split check: Signalsmith must stay eager for synchronous song DSP.')
}
const settingsChunks = files.filter((file) => /^SettingsModal-[\w-]+\.js$/.test(file))
if (settingsChunks.length !== 1) {
  throw new Error(`Renderer split check: expected one terminal Settings chunk, found ${settingsChunks.length}.`)
}
const nativePlaybackChunks = files.filter((file) =>
  /^desktop-native-playback-[\w-]+\.js$/.test(file)
)
if (nativePlaybackChunks.length !== 1) {
  throw new Error(
    `Renderer split check: expected one lazy desktop native-playback chunk, found ${nativePlaybackChunks.length}.`
  )
}
const projectGraphChunks = files.filter((file) =>
  /^desktop-project-graph-[\w-]+\.js$/.test(file)
)
if (projectGraphChunks.length !== 1) {
  throw new Error(
    `Renderer split check: expected one lazy desktop project-graph chunk, found ${projectGraphChunks.length}.`
  )
}
const analysisChunks = files.filter((file) => /^analysis-[\w-]+\.js$/.test(file))
if (analysisChunks.length !== 1) {
  throw new Error(
    `Renderer split check: expected one lazy beat/key analysis chunk, found ${analysisChunks.length}.`
  )
}
const trackChunks = files.filter((file) => /^TrackStack-[\w-]+\.js$/.test(file))
if (trackChunks.length !== 0) {
  throw new Error('Renderer split check: TrackStack must stay eager with the song engine and transport.')
}

const entryFile = entryMatch[1]
const entrySource = await readFile(resolve(assetsRoot, entryFile), 'utf8')
for (const [name, chunks] of [
  ...dialogChunks,
  ['DropScreen', dropScreenChunks],
  ['VocalTraining', trainingChunks],
  ['SettingsModal', settingsChunks]
]) {
  for (const chunk of chunks) {
    if (!entrySource.includes(`./${chunk}`)) {
      throw new Error(`Renderer split check: entry does not reference ${name} route chunk ${chunk}.`)
    }
  }
}
if (!entrySource.includes(`./${nativePlaybackChunks[0]}`)) {
  throw new Error('Renderer split check: entry does not reference the native-playback chunk.')
}
if (!entrySource.includes(`./${projectGraphChunks[0]}`)) {
  throw new Error('Renderer split check: entry does not reference the project-graph chunk.')
}
if (!entrySource.includes(`./${analysisChunks[0]}`)) {
  throw new Error('Renderer split check: entry does not reference the beat/key analysis chunk.')
}
if (entrySource.includes('invalid-node-id')) {
  throw new Error('Renderer split check: portable graph parsing leaked into the eager entry.')
}

const sourceCache = new Map([[entryFile, entrySource]])
async function chunkSource(file) {
  const cached = sourceCache.get(file)
  if (cached !== undefined) return cached
  const source = await readFile(resolve(assetsRoot, file), 'utf8')
  sourceCache.set(file, source)
  return source
}

for (const [name, chunks] of [
  ...dialogChunks,
  ['DropScreen', dropScreenChunks],
  ['VocalTraining', trainingChunks]
]) {
  await assertDisjointLocalClosures({
    name,
    roots: chunks,
    entryFile,
    files,
    readSource: chunkSource
  })
}
for (const chunk of [
  ...[...dialogChunks.values()].flatMap((chunks) => chunks),
  ...dropScreenChunks,
  ...trainingChunks,
  ...settingsChunks,
  ...nativePlaybackChunks,
  ...projectGraphChunks,
  ...analysisChunks
]) {
  if (indexHtml.includes(chunk)) {
    throw new Error(`Renderer split check: on-demand chunk ${chunk} is preloaded by index.html.`)
  }
}

// The native-playback product bridge added a 1.7 kB eager selection/facade
// seam while its provider/schema implementation is held in the checked lazy
// chunk above. Keep the allowance bounded rather than pulling the native DTO
// and control client into the ordinary Web Audio entry.
// Localization then moved every English string out of the components into
// src/shared/i18n/en — keyed, and eager because English is every fallback
// (+88 kB measured, ~92 kB with the strings merged in since). Russian and
// Chinese load on demand (loadLocale) and must stay out of the entry: their
// chunks are ~150 kB each.
// Measured 1_374_403 B at main 98ff34c4 (localization + #72/#75's redraw
// batching) — 597 B of room, so every eager addition tripped the check by
// accident. The budget now sits a deliberate ~1% above that measurement: a
// real regression (a lazy chunk pulled into the entry is tens of kB) still
// fails, and the next small addition is not a surprise at merge time.
// Shared curriculum/hold scoring stays in the eager shell so primary/recovery
// training routes retain disjoint lazy dependency graphs (~9 kB additional).
// Track export entry, translations and bulk mixer controls; encoder stays native.
// The update-dialog route and English launch copy add ~2.1 KB; the content and artwork stay lazy.
// Release launch copy and platform-specific bundler output need a small margin.
// Immediate Play preparation feedback adds a small eager transport subscription.
// Terminal audio failures must stop the eager transport and expose recovery feedback.
// Shared native policy, accepted controls and persistent-host detach measure
// 1,425,386 B. The detach lifecycle adds 994 B of shared player code; Box UI
// assets remain in their separate renderer tree. Keep 4.6 kB of headroom so
// small shared behavior additions do not require code golfing, while a lazy
// feature pulled into the entry still exceeds this bounded limit.
// The Voice strip (ADR 0014) is one lazy chunk (controller, strip, Record button,
// R shortcut, English strings); only its mount (lazy + Suspense + chunk map) is
// eager, ~530 B. main measured 1,429,687 B, so the feature needs a small allowance.
// The progressive open (a song opens on its lanes' headers, their waveforms
// land behind the graph's prepare) is eager by construction: it is the open
// path itself. Probe/statistics reads, the guarded late patch and the engine's
// prepare observer, the pure patch and the vocal re-split's re-arm measured
// 1,434,592 B on this tree, so the entry gets a small allowance (1.8 kB of
// headroom, as before) rather than the open path being split from the app.
// The review of that open added what keeps it correct, all of it the open's own
// bookkeeping: the stem-inventory gate (analyses wait for a cold open's
// provisional guitar/piano RMS), the statistics session that owns the late
// patch, the awaited unsolo of a hidden lane and the folder-move hand-off, and
// the engine's path setter. The review of that follow-up added the rest of the
// same bookkeeping: the hand-off over every lane the engine holds (hidden ones
// included), the singer's solo noted before the engine hears it, and the gate's
// song-wide ceiling. With main's own growth it measured 1,452,428 B, so the cap
// moved with it and kept the same 1.8 kB of headroom. The third review added
// beat-grid provenance and the statistics session's retirement, the same
// bookkeeping: every beat grid says whether its inputs were settled (the
// stash, the lattice, Re-detect), a provisional one stays out of the project
// file (with the singer's corrections, removals included, always storable),
// and a deleted or failed open retires the session. It measures 1,454,291 B,
// and the cap keeps 1.7 kB of headroom.
const ENTRY_RAW_BUDGET = 1_456_000
// Desktop programs, their seven-day path, and explicit interval-set controls.
const TRAINING_RAW_BUDGET = 94_000
const entryBytes = (await stat(resolve(assetsRoot, entryFile))).size
const trainingBytes = await Promise.all(trainingChunks.map(async (file) =>
  (await stat(resolve(assetsRoot, file))).size
))
if (entryBytes > ENTRY_RAW_BUDGET) {
  throw new Error(`Renderer split check: entry is ${entryBytes} B (budget ${ENTRY_RAW_BUDGET} B).`)
}
if (trainingBytes.some((bytes) => bytes > TRAINING_RAW_BUDGET)) {
  throw new Error(`Renderer split check: VocalTraining chunks are ${trainingBytes.join('/')} B (budget ${TRAINING_RAW_BUDGET} B each).`)
}

const entryGzip = gzipSync(await readFile(resolve(assetsRoot, entryFile))).byteLength
console.log(
  `renderer split: entry ${entryBytes} B raw / ${entryGzip} B gzip; ` +
  `VocalTraining ${trainingBytes.join('/')} B raw`
)
