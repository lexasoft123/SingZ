import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = new URL('../../../../', import.meta.url)
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(root),
    contents: `
      export * from './src/shared/training-melody-generator'
      export * from './src/shared/training-melody'
      export * from './src/shared/music-theory'
      export * from './src/shared/training-types'
      export * from './src/shared/training-session'
      export * from './src/shared/training-scoring'
      export * from './src/shared/training-pitch-lock'
      export * from './src/shared/training-pitch-continuity'
      export * from './src/shared/training-progress'
      export * from './src/shared/training-reference'
      export * from './src/renderer/src/training-practice'
      export { DEFAULT_TRAINING_CUE_TIMING } from './src/renderer/src/audio/training-audio'
      export { renderTrainingPhrase } from './src/renderer/src/audio/training-render'
    `
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  tsconfigRaw: {},
  write: false,
  loader: { '.mp3': 'empty' }
})
const source = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const fixtures = new URL('../fixtures/training-melody/', import.meta.url)
const save = (name, value) => writeFile(new URL(name + '.json', fixtures), JSON.stringify(value, null, 2) + '\n')
const target = note => [note.midi, note.noteName, note.scaleDegree, note.alteration ?? null]
const cue = item => [item.purpose, item.articulation, item.notes]
const config = {
  key: { tonicPc: 0, mode: 'major' }, range: { lowMidi: 48, highMidi: 72 },
  exercise: 'melody', taskMode: 'imitate', seed: 'Melody 🎵 01a', length: 4
}
const generation = []
function addGeneration(config) {
  const pool = source.generateMelodyCandidates(config, source).map(phrase => phrase.map(target))
  const session = source.createTrainingSession(config)
  generation.push({
    config, poolSize: pool.length,
    poolSha256: createHash('sha256').update(JSON.stringify(pool)).digest('hex'),
    sessionId: session.id,
    prompts: session.prompts.map(({ targets, cues }) => [targets.map(target), cues.map(cue)])
  })
}
for (const melodyLevel of source.MELODY_LEVELS) {
  for (const melodyLength of [3, 5, 7]) addGeneration({ ...config, melodyLevel, melodyLength })
}
addGeneration(config)
addGeneration({ ...config, melodyLength: 7, melodyLevel: 'chromatic', key: { tonicPc: 6, mode: 'major' } })
addGeneration({ ...config, melodyLength: 7, melodyLevel: 'chromatic', key: { tonicPc: 3, mode: 'minor' },
  minorScaleForm: 'harmonic', range: { lowMidi: 39, highMidi: 80 } })
// Just one chromatic walk fits. Also exercise reshuffling a smaller pool.
addGeneration({ ...config, melodyLength: 3, melodyLevel: 'chromatic', range: { lowMidi: 60, highMidi: 61 } })
addGeneration({ ...config, melodyLength: 3, range: { lowMidi: 60, highMidi: 64 }, length: 10 })
await save('generation', generation)

const runConfig = { ...config, length: 1, melodyLength: 3 }
const prompt = source.generateTrainingPrompts(runConfig)[0]
const targetWindows = prompt.targets.map((_, targetIndex) => ({
  targetIndex, startMs: 880 * targetIndex, endMs: 880 * targetIndex + 800
}))
const frequency = midi => midi === null ? 0 : 440 * 2 ** ((midi - 69) / 12)
const observation = ([timestampMs, midi, confidence]) => ({ timestampMs, midi, confidence, frequencyHz: frequency(midi) })
const scoring = []
for (const [label, offsets] of [['on-pitch', [0, 0.125, -0.125]], ['off-pitch', [2, 12, 0.75]], ['partial', [0, 2, null]]]) {
  const samples = targetWindows.flatMap(({ targetIndex, startMs, endMs }) =>
    Array.from({ length: (endMs - startMs) / 40 + 1 }, (_, index) => {
      const offset = offsets[targetIndex]
      return [startMs + index * 40, offset === null ? null : prompt.targets[targetIndex].midi + offset, 0.95]
    }))
  const input = { prompt, targetWindows, observations: samples.map(observation), range: runConfig.range }
  const attempt = source.scoreVocalTrainingAttempt(input)
  scoring.push({ label, samples, expected: attempt.targets })
}
const holdMs = source.trainingTargetHoldMs(prompt.kind)
const heldSamples = Array.from({ length: 19 }, (_, i) =>
  [i * 50, prompt.targets[0].midi + (i < 11 ? 2 : 0), 0.95])
const heldWindow = { targetIndex: 0, startMs: 0, endMs: 900 }
const completed = source.scoreCompletedTrainingTarget({
  prompt, targetWindows: [heldWindow], observations: heldSamples.map(observation), range: runConfig.range
}, holdMs)
const tracker = new source.SingleNoteLockTracker(10)
const continuity = new source.TrainingPitchContinuity()
const lockMidi = prompt.targets[0].midi
const lockSamples = Array.from({ length: 35 }, (_, i) =>
  [i * 50, (i >= 3 && i <= 5) || (i >= 18 && i <= 25) ? lockMidi + 12 : lockMidi, i === 24 ? 0.4 : 0.95])
const lockExpected = lockSamples.map(([at, midi, confidence]) => {
  const hz = continuity.update(at, frequency(midi), confidence)
  const corrected = hz === null ? null : source.frequencyToFractionalMidi(hz)
  const lock = tracker.update(at, corrected, confidence, lockMidi, 0.75, holdMs)
  return [hz !== null, lock.status, lock.progressMs, lock.centered, lock.locked]
})
await save('scoring', {
  config: runConfig, windows: targetWindows, cases: scoring,
  completed: { samples: heldSamples, window: heldWindow, expected: completed },
  lock: { samples: lockSamples, expected: lockExpected, holdMs }
})

const chromaticConfig = { ...runConfig, melodyLevel: 'chromatic', melodyLength: 7 }
const session = source.startTrainingSession(source.createTrainingSession(chromaticConfig))
const chromaticPrompt = session.prompts[0]
const response = chromaticPrompt.targets.map((note, targetIndex) => ({
  targetIndex,
  classification: note.alteration === undefined ? 'on-target' : 'wrong-note',
  metrics: { medianCentsError: note.alteration === undefined ? 0 : 200,
    stableHoldRatio: 1, voicedCoverage: 1, detectedMidi: note.midi + (note.alteration === undefined ? 0 : 2) }
}))
const finished = source.recordTrainingResult(session, { response: 'vocal', promptId: chromaticPrompt.id, targets: response })
await save('completion', { config: chromaticConfig, response, receipt: source.createTrainingCompletionReceipt(finished, 9500) })

// Run the actual Electron cue planner with silent Web Audio nodes in Node.
const noop = () => {}
const param = () => ({ setValueAtTime: noop, linearRampToValueAtTime: noop })
globalThis.OfflineAudioContext = class {
  createWaveShaper() { return { connect: noop } }
  createOscillator() { return { frequency: param(), start: noop, stop: noop, connect: noop } }
  createGain() { return { gain: param(), connect: noop } }
  async startRendering() { return { numberOfChannels: 0 } }
}
const component = await readFile(new URL('src/renderer/src/components/VocalTraining.tsx', root), 'utf8')
const timingOptions = component.match(/sequenceGapSec: ([\d.]+),\s+contextGapSec: ([\d.]+),\s+questionGapSec: ([\d.]+),\s+answerGapSec: ([\d.]+)/)
const [sequenceGapSec, contextGapSec, questionGapSec, answerGapSec] = timingOptions.slice(1).map(Number)
const nextTargetGapMs = Number(component.match(/run\.targetStartedAtMs = endMs \+ \(prompt\.kind === 'melody' \? (\d+)/)[1])
const completionHoldMs = Number(component.match(/run\.completionAtMs = performance\.now\(\) \+ (\d+)/)[1])
const ms = seconds => Math.round(seconds * 1000)
const cues = []
for (const melodyLength of [3, 5, 7]) {
  const config = { ...runConfig, melodyLength, melodyLevel: melodyLength === 7 ? 'chromatic' : 'first-phrases' }
  const prompt = source.generateTrainingPrompts(config)[0]
  const references = source.desktopTrainingCues(prompt)
  const { planned, durationSec } = await source.renderTrainingPhrase(null, new Map(), 'organ', references, {
    ...source.DEFAULT_TRAINING_CUE_TIMING, sequenceGapSec, contextGapSec, questionGapSec, answerGapSec,
    noteDurationSec: source.desktopTrainingCueDurationSeconds(references)
  }, noop)
  const grid = source.melodyGrid(prompt)
  cues.push({
    config,
    references: references.map(item => [...cue(item), ms(item.durationSeconds)]),
    targetIndexes: source.melodyReferenceTargetIndices(prompt),
    countdown: source.desktopTrainingCountdownSeconds(references, prompt.kind),
    totalMs: ms(durationSec), sequenceGapMs: ms(sequenceGapSec), contextGapMs: ms(contextGapSec),
    answerGapMs: ms(answerGapSec),
    voices: planned.map(item => item.notes.map(note => [note.midi, ms(note.startTime), ms(note.endTime)])),
    nextTargetGapMs, completionHoldMs,
    grid: {
      rows: grid.rows.map(row => [row.midi, row.y, row.label || null]),
      dots: grid.notes.map(note => [note.x, note.y, note.interval])
    }
  })
}
await save('cues', cues)
