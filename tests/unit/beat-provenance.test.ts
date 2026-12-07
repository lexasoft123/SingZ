/**
 * A beat grid that was derived from a stem inventory nobody settled by
 * measurement (a cold open's guitar or piano whose RMS never arrived — its
 * statistics failed, or the wait reached its ceiling) is for the screen only.
 *
 * The key already behaved so (`applyKeyRef`): shown, never stamped, never
 * saved. The beats did not: the combined child's stash, the neural lattice
 * and Re-detect all reached `gridFromDetection`, which stamped the current
 * detector version, and the autosave — or ANY later save, since the project
 * serialises the one grid the screen holds — wrote it as current.
 *
 * What is pinned here is the whole chain a project file sees, with the real
 * gate, the real grid conversion and the real main-process save:
 * ceiling timed out → provisional result → an unrelated save → RMS arrives →
 * reopen. App's own wiring of these pieces is pinned in
 * analysis-inventory-wiring.test.ts.
 */
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { saveProject } from '../../src/main/projects'
import { writeSettings } from '../../src/main/settings'
import {
  analysisIsStale,
  BEAT_DETECT_VERSION,
  gridFromDetection,
  isProvisionalGrid,
  storableGrid,
  type DetectedBeats
} from '../../src/renderer/src/audio/analysis-contract'
import { clearUserBar, sanitizeBeatInfo, setUserBar } from '../../src/renderer/src/audio/beat'
import { INVENTORY_CEILING_MS, StemInventoryGate } from '../../src/renderer/src/audio/stem-inventory-gate'

const beats = Array.from({ length: 32 }, (_, i) => 0.5 * i)
const detected: DetectedBeats = { beats, bpm: 120, beatsPerBar: 4, downbeat: 0, downbeats: [0, 4, 8, 12, 16, 20, 24, 28] }

const STEMS_6 = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']
const OLD_GRID = { beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5], bpm: 120, beatsPerBar: 4, downbeat: 0, downbeats: [0, 4], source: 'auto' as const, detVersion: 18 }
/** The same stale grid with one correction by hand: the downbeat at 2 s. */
const BARRED_GRID = { ...OLD_GRID, userBars: [2] }
const MELODY = { hopSec: 0.01, f0: 'x40' }

async function project(storedBeat?: typeof OLD_GRID | typeof BARRED_GRID): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'singz-provenance-'))
  writeSettings({ projectsRoot: root })
  const dir = join(root, 'Song')
  await mkdir(join(dir, 'stems'), { recursive: true })
  await writeFile(
    join(dir, 'project.json'),
    JSON.stringify({
      version: 2,
      name: 'Song',
      songFile: 'song.mp3',
      savedAt: '2026-01-01T00:00:00.000Z',
      settings: { transpose: 0, tracks: {}, ...(storedBeat ? { beat: storedBeat } : {}) }
    })
  )
  await writeFile(join(dir, 'song.mp3'), 'pretend-audio')
  for (const s of STEMS_6) await writeFile(join(dir, 'stems', `${s}.flac`), `fLaC-${s}`)
  return dir
}
const storedBeat = async (dir: string): Promise<Record<string, unknown> | undefined> =>
  ((JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')) as { settings: { beat?: Record<string, unknown> } }).settings.beat)

/** What App's save puts under `beat`: the grid on screen, as a project may take it. */
const saveWith = async (dir: string, shown: ReturnType<typeof gridFromDetection> | null): Promise<void> => {
  const res = await saveProject(join(dir, 'song.mp3'), 'Song', {
    transpose: 0, tracks: {}, custom: [], melody: MELODY, beat: storableGrid(shown) ?? undefined
  } as never)
  expect(res.ok).toBe(true)
}

describe('gridFromDetection says whether its inputs were settled', () => {
  it('stamps an exact grid with the current detector, and a project may store it', () => {
    const grid = gridFromDetection(detected, null, true)
    expect(grid.detVersion).toBe(BEAT_DETECT_VERSION)
    expect(isProvisionalGrid(grid)).toBe(false)
    expect(storableGrid(grid)).toBe(grid)
  })

  it('leaves an inexact grid unstamped — to everything that asks, a grid still to be detected', () => {
    const grid = gridFromDetection(detected, null, false)
    expect(grid.detVersion).toBeUndefined()
    expect(analysisIsStale(grid.detVersion, BEAT_DETECT_VERSION)).toBe(true) // the auto-heal gates re-detect it
    expect(grid.source).toBe('auto')
    expect(grid.beats).toEqual(beats) // it is still a usable grid on the screen
    expect(isProvisionalGrid(grid)).toBe(true)
  })

  it('keeps an unedited inexact grid out of the project file altogether', () => {
    expect(storableGrid(gridFromDetection(detected, null, false))).toBeUndefined()
    expect(storableGrid(null)).toBeUndefined()
  })

  it('stores a hand edit of an inexact grid — unstamped, so the next open re-derives it and keeps the bars', () => {
    const shown = gridFromDetection(detected, null, false)
    const edited = setUserBar(shown, 6.0)
    expect(edited).not.toBe(shown)
    expect(edited.detVersion).toBeUndefined()
    expect(isProvisionalGrid(edited)).toBe(false)
    expect(storableGrid(edited)).toBe(edited)
    expect(edited.userBars).toEqual([6])
    // ...and it round-trips the project file as the legacy shape every reader already takes
    const reopened = sanitizeBeatInfo(JSON.parse(JSON.stringify(edited)))
    expect(reopened?.detVersion).toBeUndefined()
    expect(analysisIsStale(reopened?.detVersion, BEAT_DETECT_VERSION)).toBe(true)
    expect(reopened?.userBars).toEqual([6])
    // a later exact re-detection folds the singer's bar back onto the fresh beats
    const exact = gridFromDetection(detected, reopened, true)
    expect(exact.detVersion).toBe(BEAT_DETECT_VERSION)
    expect(exact.userBars).toEqual([6])
    expect(storableGrid(clearUserBar(edited, 6.0))).toBeDefined()
  })

  it('keeps the singer\'s bar lines storable when an inexact re-detection builds over a hand-edited grid', () => {
    // drag a bar line on a provisional grid (autosave may be blocked: a never-saved split song),
    // then Re-detect on a still-unsettled inventory: the corrections must still reach the file
    const edited = setUserBar(gridFromDetection(detected, null, false), 6.0)
    const redetected = gridFromDetection(detected, edited, false)
    expect(redetected.detVersion).toBeUndefined() // still a grid to be detected: the next open re-derives it
    expect(redetected.userBars).toEqual([6])
    expect(isProvisionalGrid(redetected)).toBe(false)
    expect(storableGrid(redetected)).toBe(redetected)
    // and with no corrections to carry it is withheld as before
    expect(storableGrid(gridFromDetection(detected, gridFromDetection(detected, null, false), false))).toBeUndefined()
  })

  it('does not stamp the grid an exact re-detection builds over an inexact one', () => {
    const shown = gridFromDetection(detected, null, false)
    const exact = gridFromDetection(detected, shown, true)
    expect(exact.detVersion).toBe(BEAT_DETECT_VERSION)
    expect(isProvisionalGrid(exact)).toBe(false)
  })
})

describe('the removal of the last hand-placed bar line is a correction too', () => {
  it('stays removed when an inexact detection lands before the deferred autosave, through the file and a reopen', async () => {
    const dir = await project(BARRED_GRID) // a stale automatic grid, one bar line placed by hand
    const stored = sanitizeBeatInfo(await storedBeat(dir))
    expect(stored?.userBars).toEqual([2])

    // The singer takes the last correction away; the save in flight swallows the autosave, which waits.
    const cleared = clearUserBar(stored!, 2.0)
    expect(cleared.userBars).toEqual([]) // explicit: not an absent key
    // An inexact detection lands in that window and rebuilds the grid from the cleared one.
    const landed = gridFromDetection(detected, cleared, false)

    // The deferred autosave fires. Main takes the grid whole, so the old bar line cannot come back.
    await saveWith(dir, landed)
    const after = await storedBeat(dir)
    expect(after?.userBars ?? []).toEqual([]) // by value: the stored beat no longer has the bar
    expect(after?.detVersion).toBeUndefined()
    expect(after?.source).toBe('auto')

    // How: the removal travelled with the conversion, on a grid that is unstamped, automatic and storable.
    expect(landed.detVersion).toBeUndefined() // still a grid to be detected
    expect(landed.source).toBe('auto') // the next open re-derives it
    expect(landed.userBars).toEqual([])
    expect(isProvisionalGrid(landed)).toBe(false)
    expect(storableGrid(landed)).toBe(landed)

    // Reopen: stale (unstamped), so it is re-derived — now exactly — and the bar stays gone.
    const reopened = sanitizeBeatInfo(after ?? null)
    expect(reopened?.userBars).toBeUndefined()
    expect(analysisIsStale(reopened?.detVersion, BEAT_DETECT_VERSION)).toBe(true)
    const exact = gridFromDetection(detected, reopened, true)
    expect(exact.detVersion).toBe(BEAT_DETECT_VERSION)
    expect(exact.userBars).toBeUndefined() // the marker does not outlive an exact detection
    expect(exact.downbeats).toEqual(detected.downbeats) // no bar folded back in

    // A second inexact pass over that grid, before the save, carries the removal on as well.
    const again = gridFromDetection(detected, landed, false)
    expect(storableGrid(again)).toBe(again)
  })

  it('does not make a plain provisional grid storable: with nothing touched it is still withheld, and the file keeps its grid', async () => {
    const dir = await project(BARRED_GRID)
    // a stored grid that never had a correction (no userBars key), or a prev with none
    for (const prev of [sanitizeBeatInfo(OLD_GRID), { ...sanitizeBeatInfo(OLD_GRID)!, userBars: undefined }, null, undefined]) {
      const untouched = gridFromDetection(detected, prev, false)
      expect(untouched.userBars).toBeUndefined()
      expect(isProvisionalGrid(untouched)).toBe(true)
      expect(storableGrid(untouched)).toBeUndefined()
    }
    // and a Save with such a grid on screen leaves the stored grid, bar line included, exactly as it was
    await saveWith(dir, gridFromDetection(detected, sanitizeBeatInfo(OLD_GRID), false))
    const kept = await storedBeat(dir)
    expect(kept?.detVersion).toBe(18)
    expect(kept?.userBars).toEqual([2])
    // an inexact pass over an inexact one stays withheld too (no marker appears from nowhere)
    const first = gridFromDetection(detected, null, false)
    expect(storableGrid(gridFromDetection(detected, first, false))).toBeUndefined()
  })

  it('leaves exact output as it was: an empty correction set is dropped from a stamped grid', () => {
    const cleared = clearUserBar(sanitizeBeatInfo(BARRED_GRID)!, 2.0)
    expect(cleared.userBars).toEqual([])
    const exact = gridFromDetection(detected, cleared, true)
    expect(exact.userBars).toBeUndefined()
    expect(exact.detVersion).toBe(BEAT_DETECT_VERSION)
  })
})

describe('the chain a project file sees: ceiling timed out, provisional result, unrelated save, RMS, reopen', () => {
  afterEach(() => { vi.useRealTimers() })

  it('never writes the provisional grid as current, and writes the exact one once the stems have been measured', async () => {
    vi.useFakeTimers()
    const dir = await project() // a cold project: no grid yet
    const gate = new StemInventoryGate()
    gate.expect(1, ['guitar']) // the open still owes the guitar's RMS

    // The scan hangs. The analyses wait for the ceiling, then go on with the best known inventory.
    const settled = gate.settled(1)
    await vi.advanceTimersByTimeAsync(INVENTORY_CEILING_MS)
    const exact = await settled
    expect(exact).toBe(false)

    // The combined child (and the neural mix) answer from that inventory.
    const shown = gridFromDetection(detected, null, exact)
    expect(shown.detVersion).toBeUndefined()

    // An UNRELATED save — the melody's autosave, a key, the singer's manual Save — serialises the same state.
    await saveWith(dir, shown)
    expect(await storedBeat(dir)).toBeUndefined()
    expect(((JSON.parse(await readFile(join(dir, 'project.json'), 'utf8')) as { settings: { melody?: unknown } }).settings.melody)).toEqual(MELODY)

    // The scan finally answers (the guitar was silent): later analyses are exact.
    gate.answer(1, ['guitar'])
    expect(await gate.settled(1)).toBe(true)

    // The reopen finds no current grid, so it detects again — now from a settled inventory — and stores THAT.
    const reopened = sanitizeBeatInfo((await storedBeat(dir)) ?? null)
    expect(reopened === null || analysisIsStale(reopened.detVersion, BEAT_DETECT_VERSION)).toBe(true)
    const fresh = gridFromDetection(detected, reopened, true)
    await saveWith(dir, fresh)
    expect((await storedBeat(dir))?.detVersion).toBe(BEAT_DETECT_VERSION)
  })

  it('leaves a stored older grid exactly as it was when an inexact re-detection is shown and then saved', async () => {
    const dir = await project(OLD_GRID) // saved by an older detector: stale, so the open re-detects it
    const shown = gridFromDetection(detected, sanitizeBeatInfo(OLD_GRID), false)
    await saveWith(dir, shown)
    const stored = await storedBeat(dir)
    expect(stored?.detVersion).toBe(18) // untouched: main keeps what the file had when a save carries none
    expect(stored?.downbeats).toEqual([0, 4])
  })
})
