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

  it('lets the session own the hiding of soloed lanes: no fire-and-forget unsolo is left in App', () => {
    expect(app).not.toContain('releaseHiddenSolos')
    expect(app).not.toMatch(/engine\.setSolo\([^)]*false\)[^\n]*silent/)
    const session = readFileSync('src/renderer/src/audio/lane-statistics-session.ts', 'utf8')
    expect(session).toContain('setSoloAccepted(id, false)')
    expect(session).not.toMatch(/\.setSolo\(/)
  })
})
