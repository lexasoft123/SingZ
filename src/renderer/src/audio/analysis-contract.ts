import type { BeatInfo, KeyInfo } from '../../../shared/types'
import { applyUserBars } from './beat'

const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]

export interface KeyGuess {
  pc: number
  minor: boolean
}

function correlate(hist: number[], profile: number[], rot: number): number {
  const n = 12
  let mh = 0
  let mp = 0
  for (let i = 0; i < n; i++) {
    mh += hist[i]
    mp += profile[i]
  }
  mh /= n
  mp /= n
  let num = 0
  let dh = 0
  let dp = 0
  for (let i = 0; i < n; i++) {
    const a = hist[(i + rot) % 12] - mh
    const b = profile[i] - mp
    num += a * b
    dh += a * a
    dp += b * b
  }
  return dh > 0 && dp > 0 ? num / Math.sqrt(dh * dp) : 0
}

/** Lightweight melody-histogram fallback used before the detector runtime is needed. */
export function estimateKey(f0: Float32Array): KeyGuess | null {
  const hist = new Array(12).fill(0)
  let voiced = 0
  for (let i = 0; i < f0.length; i++) {
    const f = f0[i]
    if (f <= 0) continue
    const pc = ((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12
    hist[pc]++
    voiced++
  }
  if (voiced < 100) return null
  let best: KeyGuess | null = null
  let bestScore = -Infinity
  for (let pc = 0; pc < 12; pc++) {
    const maj = correlate(hist, MAJ, pc)
    const min = correlate(hist, MIN, pc)
    if (maj > bestScore) {
      bestScore = maj
      best = { pc, minor: false }
    }
    if (min > bestScore) {
      bestScore = min
      best = { pc, minor: true }
    }
  }
  return best
}

/** Stored-analysis stamps stay eager; checking a project must not load the detector. */
export const KEY_DETECT_VERSION = 2
export const BEAT_DETECT_VERSION = 23

export function sanitizeKeyInfo(raw: unknown): KeyInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const key = raw as Record<string, unknown>
  if (typeof key.pc !== 'number' || !Number.isInteger(key.pc) || key.pc < 0 || key.pc > 11) {
    return null
  }
  if (typeof key.minor !== 'boolean' || typeof key.detVersion !== 'number') return null
  return { pc: key.pc, minor: key.minor, detVersion: key.detVersion }
}

export function analysisIsStale(stamp: number | undefined | null, current: number): boolean {
  return typeof stamp !== 'number' || !Number.isFinite(stamp) || stamp < current
}

export interface DetectedBeats {
  beats: number[]
  bpm: number
  beatsPerBar: number
  downbeat: number
  downbeats?: number[]
  suspectAt?: number[]
}

/** Grids built from an inventory nobody settled by measurement: for the screen, not the file. */
const provisionalGrids = new WeakSet<BeatInfo>()

/**
 * One conversion path for automatic and explicit re-detection.
 *
 * `exact` says whether EVERY input the detection read was settled by
 * measurement: the stem inventory the tracker and the key heard, and the
 * neural lattice rendered from one (a cold open's quiet guitar or piano whose
 * RMS never arrived — its statistics failed or the wait reached its ceiling —
 * is not a settled input). It has no default on purpose: a caller that
 * forgets it would stamp a provisional answer as current, which is how this
 * went wrong once. An inexact grid
 *
 *  - carries NO `detVersion`, so everything that asks "is this current?" (the
 *    auto-heal gates, the metronome panel) sees a grid still to be detected.
 *    A singer's hand edit of it makes a NEW object, which is saved — unstamped,
 *    so the next open re-derives the grid and re-folds their bar lines;
 *  - is remembered as provisional, so `storableGrid` keeps the unedited grid
 *    out of the project file altogether: melody, key and manual saves
 *    serialise the same state, so declining only its own autosave would not.
 *    (One that carries the singer's corrections is not remembered so: it is
 *    stored, unstamped, so they are never lost. A correction is a bar line
 *    placed by hand, or the removal of the last one, which `clearUserBar`
 *    leaves as an explicit empty `userBars`: without that marker a removal
 *    still waiting for its autosave would be re-derived into an "untouched"
 *    grid, withheld, and the file would keep the bar the singer removed.)
 */
export function gridFromDetection(det: DetectedBeats, prev: BeatInfo | null | undefined, exact: boolean): BeatInfo {
  const auto = det.downbeats ?? undefined
  // The singer's bar lines always ride along. On an inexact grid so does the
  // explicit removal of the last one (an empty array); an exact grid is the
  // detector's plain grid again, stamped and stored whatever it carries.
  const bars = prev?.userBars && (prev.userBars.length > 0 || !exact) ? prev.userBars : undefined
  const grid = applyUserBars({
    beats: det.beats,
    bpm: det.bpm,
    beatsPerBar: det.beatsPerBar,
    downbeat: det.downbeat,
    ...(auto ? { downbeats: auto, autoDownbeats: auto } : {}),
    ...(det.suspectAt ? { suspectAt: det.suspectAt } : {}),
    ...(bars ? { userBars: bars } : {}),
    source: 'auto',
    ...(exact ? { detVersion: BEAT_DETECT_VERSION } : {})
  })
  // A grid that carries the singer's corrections (folded from `prev`) is not
  // withheld: they were made by hand, possibly not saved yet, and the file
  // must be able to take them — including "no bar lines any more", which is
  // `userBars: []` and not an absent key. It stays unstamped, so the next open
  // re-derives the beats from a settled inventory and folds the bars back.
  if (!exact && !grid.userBars) provisionalGrids.add(grid)
  return grid
}

/** True for a grid `storableGrid` withholds from the project file: built from unsettled inputs, carrying none of the singer's corrections (bar lines, or the removal of them). */
export function isProvisionalGrid(grid: BeatInfo | null): boolean {
  return grid !== null && provisionalGrids.has(grid)
}

/**
 * The grid as a project file may take it: none at all for a provisional one
 * (a save then carries no beat and main keeps whatever the file had — see
 * `mergeStoredSettings`), so it can only ever reach the file by being a new
 * grid the singer made from it.
 */
export function storableGrid(grid: BeatInfo | null): BeatInfo | undefined {
  return grid === null || provisionalGrids.has(grid) ? undefined : grid
}
