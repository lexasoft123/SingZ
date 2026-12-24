import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { frameVerdict, summarize, realGpuRun, REAL_GPU_ENV } = createRequire(import.meta.url)('../shared/frame-budget.cjs') as {
  frameVerdict: (input: { baseline: Summary; measured: Summary; realGpu: boolean }) => { ok: boolean; mode: string; failures: string[]; message: string }
  summarize: (values: number[]) => Summary
  realGpuRun: (env?: Record<string, string | undefined>) => boolean
  REAL_GPU_ENV: string
}
type Summary = { n: number; median: number; max: number }

/** Synthetic interval lists (ms): `count` frames of `frame`, with the given slow frames mixed in. */
const intervals = (frame: number, count: number, slow: number[] = []): number[] => [...Array(count - slow.length).fill(frame) as number[], ...slow]
const run = (baseline: number[], measured: number[], realGpu: boolean) =>
  frameVerdict({ baseline: summarize(baseline), measured: summarize(measured), realGpu })

describe('H M2 2.11 frame budget', () => {
  it('summarizes an interval list', () => {
    expect(summarize([16, 50, 17, 16])).toEqual({ n: 4, median: 17, max: 50 })
    expect(summarize([]).n).toBe(0)
  })

  it('software run: a polled worst of two frames passes when the baseline had the same worst (the VM numbers: 33.4 ms with zero margin)', () => {
    const baseline = intervals(16.7, 180, [33.4])
    const measured = intervals(16.7, 600, [33.4, 33.4])
    const verdict = run(baseline, measured, false)
    expect(verdict.ok).toBe(true)
    expect(verdict.message).toContain('worst 33.4 ms')
    expect(verdict.message).toContain('baseline worst 33.4 ms')
  })

  it('software run: more than one frame above the baseline worst fails', () => {
    const baseline = intervals(16.7, 180, [16.7])
    expect(run(baseline, intervals(16.7, 600, [33.4]), false).ok).toBe(true) // exactly baseline worst + 1 frame
    const verdict = run(baseline, intervals(16.7, 600, [50.1]), false)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join(' ')).toContain('more than one frame')
  })

  it('software run: a median more than 2 ms above the baseline median fails', () => {
    const baseline = intervals(16.7, 180)
    expect(run(baseline, intervals(18.5, 600), false).ok).toBe(true)
    const verdict = run(baseline, intervals(19.5, 600), false)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join(' ')).toContain('median')
  })

  it('a noisy baseline does not fail a software run, but the real-GPU absolute budget still does', () => {
    const baseline = intervals(16.7, 180, [60])
    const measured = intervals(16.7, 600, [60])
    expect(run(baseline, measured, false).ok).toBe(true)
    const hard = run(baseline, measured, true)
    expect(hard.ok).toBe(false)
    expect(hard.failures.join(' ')).toContain('absolute two-frame budget')
    expect(hard.mode).toContain('real GPU')
  })

  it('real-GPU run: two frames pass, more fail', () => {
    const baseline = intervals(16.7, 180)
    expect(run(baseline, intervals(16.7, 600, [33.4]), true).ok).toBe(true)
    expect(run(baseline, intervals(16.7, 600, [50.1]), true).ok).toBe(false)
  })

  it('real-GPU limit is the fixed 60 Hz display interval, not the run\'s own median', () => {
    // A run whose frames are all 40 ms: relative to itself two frames would be 82 ms, but the display is 16.7 ms.
    const slow = intervals(40, 180)
    const verdict = run(slow, intervals(40, 600, [70]), true)
    expect(verdict.ok).toBe(false)
    expect(verdict.failures.join(' ')).toContain('35.4')
    expect(run(slow, intervals(40, 600, [70]), false).ok).toBe(true) // software mode judges against the run's own baseline: 70 <= 40 + 40
  })

  it('NC: the same slow polled run passes only because the mode is software: flipping the flag fails it', () => {
    const baseline = intervals(16.7, 180, [50])
    const measured = intervals(16.7, 600, [50])
    expect(run(baseline, measured, false).ok).toBe(true)
    expect(run(baseline, measured, true).ok).toBe(false)
  })

  it('refuses to judge when too few frames ran', () => {
    expect(run(intervals(16.7, 10), intervals(16.7, 600), false)).toMatchObject({ ok: false })
    expect(run(intervals(16.7, 180), intervals(16.7, 5), true)).toMatchObject({ ok: false })
  })

  it('only SINGZ_E2E_REAL_GPU=1 marks a real-GPU run', () => {
    expect(REAL_GPU_ENV).toBe('SINGZ_E2E_REAL_GPU')
    expect(realGpuRun({ SINGZ_E2E_REAL_GPU: '1' })).toBe(true)
    for (const value of [undefined, '', '0', 'true', 'yes']) expect(realGpuRun({ SINGZ_E2E_REAL_GPU: value })).toBe(false)
    expect(realGpuRun({})).toBe(false)
  })
})
