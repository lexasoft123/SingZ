import { describe, expect, it, vi } from 'vitest'
import { createLaneMeasureHold } from '../../src/main/lane-measure-hold'
import type { DesktopPlaybackLaneMeasureRequest } from '../../src/shared/types'

const request = (ids: string[], statistics?: false): DesktopPlaybackLaneMeasureRequest => ({
  lanes: ids.map((id) => ({ id, path: `/song/${id}.flac` })),
  peaksPerSecond: 1000,
  minimumPeaks: 1,
  maximumPeaks: 10,
  ...(statistics === false ? { statistics } : {})
})
const answer = (value: DesktopPlaybackLaneMeasureRequest) => Promise.resolve({ ok: true, error: '', lanes: value.lanes.map((lane) => ({ id: lane.id }) as never) })

describe('the E2E lane-measure hold', () => {
  it('passes everything straight through until a lane is held', async () => {
    const hold = createLaneMeasureHold()
    const measure = vi.fn(answer)
    await hold.gate(request(['vocals']), measure)
    expect(measure).toHaveBeenCalledTimes(1)
    expect(hold.status()).toEqual({ holding: null, waiting: 0 })
  })

  it('holds a statistics request for the held lane until released, and no other', async () => {
    const hold = createLaneMeasureHold()
    const measure = vi.fn(answer)
    hold.hold('drums')
    const other = await hold.gate(request(['vocals']), measure)
    expect(other.ok).toBe(true)
    const held = hold.gate(request(['vocals', 'drums']), measure)
    // The request is parked before the core is asked for it.
    await Promise.resolve()
    expect(hold.status()).toEqual({ holding: 'drums', waiting: 1 })
    expect(measure).toHaveBeenCalledTimes(1)
    hold.release()
    await held
    expect(measure).toHaveBeenCalledTimes(2)
    expect(hold.status()).toEqual({ holding: null, waiting: 0 })
    // Nothing is held after the release.
    await hold.gate(request(['drums']), measure)
    expect(measure).toHaveBeenCalledTimes(3)
  })

  it('never holds a header probe — the open waits on those', async () => {
    const hold = createLaneMeasureHold()
    const measure = vi.fn(answer)
    hold.hold('drums')
    await hold.gate(request(['drums'], false), measure)
    expect(measure).toHaveBeenCalledTimes(1)
    expect(hold.status().waiting).toBe(0)
  })
})
