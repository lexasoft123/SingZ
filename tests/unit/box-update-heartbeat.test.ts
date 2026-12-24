import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ALIVE_INTERVAL_MS, ALIVE_RETRY_MS, startHeartbeat } from '../../src/renderer/src/box/update-client'
import type { BoxResult } from '../../src/shared/box-contract'

/** The updater rolls the new version back when two heartbeats are more than this far apart. */
const LIMIT_MS = 20_000

type Answer = 'ok' | 'refused' | 'rejected'
/**
 * A heartbeat API whose answers are scripted by call number (1 = the first heartbeat). `jitter` delays every answer by 1-5 ms,
 * and the accepted ones are what the updater would count.
 */
function rig(script: (call: number) => Answer, jitter = 3) {
  const accepted: number[] = []
  const calls: number[] = []
  const api = {
    reportAlive: (): Promise<BoxResult<null>> => {
      const call = calls.push(Date.now())
      const answer = script(call)
      return new Promise((resolve, reject) => {
        setTimeout(() => {
          if (answer === 'rejected') reject(new Error('transport'))
          else if (answer === 'refused') resolve({ ok: false, error: 'not ready', code: 'app-not-ready' })
          else { accepted.push(Date.now()); resolve({ ok: true, value: null }) }
        }, jitter)
      })
    }
  }
  const worstGap = (until: number): number => {
    let worst = 0
    for (let i = 1; i < accepted.length; i++) worst = Math.max(worst, accepted[i] - accepted[i - 1])
    return Math.max(worst, until - accepted[accepted.length - 1])
  }
  return { api, accepted, calls, worstGap }
}

beforeEach(() => { vi.useFakeTimers({ now: 1_766_000_000_000 }) })
afterEach(() => { vi.useRealTimers() })

/** The interval of the hook this test models as "the old behaviour": a single refusal then left exactly this much between two beats. */
const OLD_INTERVAL_MS = 10_000

describe('the trial heartbeat survives one refused or lost beat', () => {
  it.each([['a refusal', 'refused'], ['a transport rejection', 'rejected']] as const)('%s at 10 s: every gap between accepted heartbeats stays under the limit', async (_name, bad) => {
    const start = Date.now()
    const r = rig(call => call === 2 ? bad : 'ok')
    const stop = startHeartbeat(r.api)
    await vi.advanceTimersByTimeAsync(ALIVE_INTERVAL_MS * 6 + 7)
    expect(r.calls.length).toBeGreaterThanOrEqual(7)
    expect(r.worstGap(Date.now())).toBeLessThan(LIMIT_MS)
    // The retry came promptly, not at the next ordinary tick.
    expect(r.accepted[1] - start).toBeLessThanOrEqual(ALIVE_INTERVAL_MS + ALIVE_RETRY_MS + 20)
    stop()
  })
  it.each([1, 5])('with %s ms of timer jitter on every answer', async (jitter) => {
    const r = rig(call => call === 3 ? 'refused' : 'ok', jitter)
    const stop = startHeartbeat(r.api)
    await vi.advanceTimersByTimeAsync(ALIVE_INTERVAL_MS * 8 + 11)
    expect(r.worstGap(Date.now())).toBeLessThan(LIMIT_MS)
    stop()
  })
  it('keeps retrying every second while the updater keeps refusing, then recovers', async () => {
    const r = rig(call => call >= 2 && call <= 5 ? 'refused' : 'ok')
    const stop = startHeartbeat(r.api)
    await vi.advanceTimersByTimeAsync(ALIVE_INTERVAL_MS * 3)
    expect(r.worstGap(Date.now())).toBeLessThan(LIMIT_MS)
    stop()
  })
  it('exit before the retry sends nothing more', async () => {
    const r = rig(call => call === 2 ? 'refused' : 'ok')
    const stop = startHeartbeat(r.api)
    await vi.advanceTimersByTimeAsync(ALIVE_INTERVAL_MS + 10) // the refusal has just arrived
    const before = r.calls.length
    stop() // the trial ended (or the screen went away) before the retry fired
    await vi.advanceTimersByTimeAsync(ALIVE_INTERVAL_MS * 5)
    expect(r.calls.length).toBe(before)
  })
  it('NC: without the retry (the old behaviour) one refusal leaves a 20 s gap', async () => {
    // The previous hook: one call now, one per interval, no retry.
    const r = rig(call => call === 2 ? 'refused' : 'ok')
    void r.api.reportAlive()
    const timer = setInterval(() => { void r.api.reportAlive() }, OLD_INTERVAL_MS)
    await vi.advanceTimersByTimeAsync(OLD_INTERVAL_MS * 3 + 20)
    clearInterval(timer)
    expect(r.worstGap(Date.now())).toBeGreaterThanOrEqual(LIMIT_MS)
  })
})
