/**
 * Source-text pins for the one rule App has to keep: an analysis that votes on
 * the song's stems reads the stem inventory only once it is SETTLED (every
 * pending guitar or piano has its RMS, or has failed to give one) — never the
 * provisional inventory a progressive open installs. There is no App-level
 * open harness in this repo; the behavior itself is
 * tests/unit/lane-statistics-session.test.ts and stem-inventory-gate.test.ts.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const app = readFileSync('src/renderer/src/App.tsx', 'utf8')

describe('App reads the stem inventory through the gate', () => {
  it('hands no analysis the live inventory ref', () => {
    expect(app).not.toMatch(/runCombinedCore\(\s*\{[^}]*\},\s*stemPathsRef\.current,\s*audibleIdsRef\.current/)
    expect(app).not.toMatch(/analysisStems\(\s*(?:stemPathsRef\.current|harmonicPaths),\s*audibleIdsRef\.current/)
    expect(app).not.toMatch(/const ids = audibleIdsRef\.current/)
  })

  it('waits for the settled inventory at every analysis entry point', () => {
    // the standalone key, the beat block of applyMelody, the combined pass of
    // prepMelody, the neural beat mix, and the popover's Re-detect
    expect(app.match(/await settledInventory\(/g)).toHaveLength(5)
    const key = app.slice(app.indexOf('const deriveStandaloneKey'), app.indexOf('const deriveStandaloneKeyRef'))
    expect(key.indexOf('await settledInventory(seq)')).toBeGreaterThan(0)
    expect(key.indexOf('await settledInventory(seq)')).toBeLessThan(key.indexOf('runCombinedCore('))
    const mix = app.slice(app.indexOf('const fetchMlGrid = useCallback'), app.indexOf('const fetchMlGridRef'))
    expect(mix).toContain('const inventory = await settledInventory(loadSeq.current)')
    const pass = app.slice(app.indexOf('const prepMelody = useCallback'), app.indexOf('const fetchMlGrid = useCallback'))
    expect(pass).toContain('wantKey || wantBeats ? await settledInventory(seq)')
    expect(pass.indexOf('await settledInventory(seq)')).toBeLessThan(pass.indexOf('await runCombinedCore('))
  })

  it('arms the statistics — which opens the gate — before anything can analyse', () => {
    // the open installs the inventory and starts the stored melody's analysis
    // only after `armLaneStatistics` has told the gate which stems are owed
    const open = app.indexOf('armLaneStatistics(seq, [\n            order.filter')
    expect(open).toBeGreaterThan(0)
    expect(app.indexOf('audibleIdsRef.current = order', open)).toBeGreaterThan(open)
    expect(app.indexOf('prepMelodyRef.current?.()', open)).toBeGreaterThan(open)
    const swap = app.indexOf('armLaneStatistics(run.seq, [\n        order.filter')
    expect(swap).toBeGreaterThan(0)
    expect(app.indexOf('prepMelodyRef.current?.()', swap)).toBeGreaterThan(swap)
    const resplit = app.indexOf('armLaneStatistics(run.seq, [\n            lanes.filter')
    expect(resplit).toBeGreaterThan(0)
    expect(app.indexOf('prepMelodyRef.current?.()', resplit)).toBeGreaterThan(resplit)
  })

  it('shows a key derived from an unsettled inventory without stamping or saving it', () => {
    const apply = app.slice(app.indexOf('applyKeyRef.current = '), app.indexOf('keyNeededRef.current = '))
    expect(apply).toContain('exact = true')
    expect(apply).toContain('if (!exact) return')
    expect(apply.indexOf('if (!exact) return')).toBeLessThan(apply.indexOf('keyInfoRef.current = ki'))
    expect(apply.indexOf('if (!exact) return')).toBeLessThan(apply.indexOf('setAnalysisAutoSave(true)'))
    // The flag is the one the analysis read WITH its inventory — never asked at apply time.
    expect(app).not.toContain('inventory.exact(')
    const calls = [...app.matchAll(/applyKeyRef\.current\?\.\(([^)]*)\)/g)].map((m) => m[1])
    expect(calls).toHaveLength(5)
    for (const args of calls) expect(args).toMatch(/,\s*exact$/)
  })

  it('says, for every beat grid it builds, whether the inputs were settled — and keeps the ones that were not out of the project', () => {
    // exactness is a required argument: both producers (the automatic pass and Re-detect) pass one
    const builds = [...app.matchAll(/gridFromDetection\(found, prev, ([A-Za-z.]+)\)/g)].map((m) => m[1])
    expect(builds.sort()).toEqual(['beatsExact', 'exact'])
    expect(app).not.toMatch(/gridFromDetection\(found, prev\)/)
    // the automatic pass combines everything it used, and does not ask for a save of a grid it will not store
    const beatBlock = app.slice(app.indexOf('const applyMelody = useCallback'), app.indexOf('const prepMelody = useCallback'))
    expect(beatBlock).toContain('let beatsExact = lattice.exact && (passRan || exact)')
    expect(beatBlock).toContain('beatsExact &&= exact') // the in-app tracker read this block's inventory
    expect(beatBlock).toContain('if (tracked || (det && beatsExact)) setAnalysisAutoSave(true)')
    expect(beatBlock).toContain('if (stale && beatsExact) touchSettings()') // nothing to save, so nothing to mark unsaved
    expect(beatBlock).toContain('{ grid: stashed.ml, exact: stashed.exact }')
    // the combined pass hands its exactness to the beats that adopt its stash
    const pass = app.slice(app.indexOf('const prepMelody = useCallback'), app.indexOf('const fetchMlGrid = useCallback'))
    expect(pass).toContain('exact: exact && latticeExact')
    expect(pass).toContain('latticeExact = lattice.exact')
    // the lattice brings the exactness of the inventory it was rendered from
    const mix = app.slice(app.indexOf('const fetchMlGrid = useCallback'), app.indexOf('const fetchMlGridRef'))
    expect(mix).toContain('exact: inventory.exact')
    expect(mix).not.toContain('return null')
    // Re-detect combines the inventory and the lattice
    const redetect = app.slice(app.indexOf('const redetectBeat = useCallback'), app.indexOf('const handleTempo = useCallback'))
    expect(redetect).toContain('const exact = inventory.exact && lattice.exact')
    // the project serialises the grid through the one rule, never the raw state
    const save = app.slice(app.indexOf('const handleSaveProject = useCallback'), app.indexOf('A silently tracked pitch line'))
    expect(save).toContain('const storedBeat = storableGrid(beatInfo)')
    expect(save).not.toMatch(/beat:\s*beatInfo\b/)
    expect(save).toContain('storedBeat.beats.map')
  })

  it('retires the session wherever the open song goes with nothing opened in its place', () => {
    // the deleted song, and an open that failed (its catch leaves no song)
    const gone = app.slice(app.indexOf('const handleDeleted = useCallback'), app.indexOf('const handleDeleted = useCallback') + 900)
    expect(gone).toContain('statisticsRef.current?.retire()')
    const at = app.indexOf("console.error('song load failed:'")
    expect(at).toBeGreaterThan(0)
    const failed = app.slice(at, at + 700)
    expect(failed).toContain('statisticsRef.current?.retire()')
    expect(failed.indexOf('retire()')).toBeLessThan(failed.indexOf('setSong(null)'))
    expect(app.match(/statisticsRef\.current\?\.retire\(\)/g)).toHaveLength(2)
  })

  it('lets the session own the hiding of soloed lanes: no fire-and-forget unsolo is left in App', () => {
    expect(app).not.toContain('releaseHiddenSolos')
    expect(app).not.toMatch(/engine\.setSolo\([^)]*false\)[^\n]*silent/)
    const session = readFileSync('src/renderer/src/audio/lane-statistics-session.ts', 'utf8')
    expect(session).toContain('setSoloAccepted(id, false)')
    expect(session).not.toMatch(/\.setSolo\(/)
  })
})
