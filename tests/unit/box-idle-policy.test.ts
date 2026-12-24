import { describe, expect, it } from 'vitest'
import { BoxIdleTracker, CONTEXT_MAX_AGE_MS, evaluateIdle, type IdleInputs } from '../../src/main/box/idle'

// Low policy values, as the fake host in the e2e driver sends them.
const policy = { install: 'auto' as const, idleMs: 1000, pausedIdleMs: 5000, countdownMs: 1000 }
const calm: IdleInputs = {
  now: 100_000, lastInputAt: 98_500, policy, context: { session: 'none', screen: false, background: false }, contextAt: 99_000, pairingPending: false
}
const verdict = (patch: Omit<Partial<IdleInputs>, 'context'> & { context?: Partial<NonNullable<IdleInputs['context']>> | null }) => {
  const { context, ...rest } = patch
  return evaluateIdle({ ...calm, ...rest, context: context === null ? null : { ...calm.context!, ...context } })
}

describe('F.1 idle, one row per condition', () => {
  it('is idle when nothing holds the Box and the input is older than policy.idleMs', () => {
    expect(evaluateIdle(calm)).toEqual({ idle: true, idleMs: 1500 })
  })

  it('NC for every row below: this baseline is idle, so each failure is caused by exactly one change', () => {
    expect(evaluateIdle(calm).idle).toBe(true)
  })

  it('row: no song session playing or starting', () => {
    expect(verdict({ context: { session: 'playing' } })).toMatchObject({ idle: false, blocker: 'session' })
    expect(verdict({ context: { session: 'starting' } })).toMatchObject({ idle: false, blocker: 'session' })
    // Even after a very long silence a song that plays is never idle.
    expect(verdict({ lastInputAt: 0, context: { session: 'playing' } })).toMatchObject({ idle: false, blocker: 'session' })
  })

  it('row: a paused song only after pausedIdleMs without input', () => {
    expect(verdict({ lastInputAt: 98_500, context: { session: 'paused' } })).toMatchObject({ idle: false, blocker: 'session' })
    expect(verdict({ lastInputAt: 95_001, context: { session: 'paused' } })).toMatchObject({ idle: false, blocker: 'session' })
    expect(verdict({ lastInputAt: 95_000, context: { session: 'paused' } })).toMatchObject({ idle: true })
  })

  it('row: no input for policy.idleMs', () => {
    expect(verdict({ lastInputAt: 99_001 })).toMatchObject({ idle: false, blocker: 'input', idleMs: 999 })
    expect(verdict({ lastInputAt: 99_000 })).toMatchObject({ idle: true, idleMs: 1000 })
  })

  it('row: no dialog, first setup, Wi-Fi or account flow on screen', () => {
    expect(verdict({ context: { screen: true } })).toMatchObject({ idle: false, blocker: 'screen' })
  })

  it('row: no background work (Drive download, sync, cache removal)', () => {
    expect(verdict({ context: { background: true } })).toMatchObject({ idle: false, blocker: 'background' })
  })

  it('row: no pairing request waiting', () => {
    expect(verdict({ pairingPending: true })).toMatchObject({ idle: false, blocker: 'pairing' })
  })

  it('takes the thresholds from the snapshot only: no policy is never idle, a larger policy moves the edge', () => {
    expect(verdict({ policy: undefined })).toMatchObject({ idle: false, blocker: 'no-policy' })
    expect(verdict({ policy: { ...policy, idleMs: 1501 } })).toMatchObject({ idle: false, blocker: 'input' })
    expect(verdict({ policy: { ...policy, idleMs: 1500 } })).toMatchObject({ idle: true })
  })

  it('a screen that has not reported, or reported long ago, is never idle (a hung renderer)', () => {
    expect(verdict({ context: null })).toMatchObject({ idle: false, blocker: 'unknown-context' })
    expect(verdict({ contextAt: 100_000 - CONTEXT_MAX_AGE_MS - 1 })).toMatchObject({ idle: false, blocker: 'unknown-context' })
    expect(verdict({ contextAt: 100_000 - CONTEXT_MAX_AGE_MS })).toMatchObject({ idle: true })
    expect(verdict({ contextAt: 100_001 })).toMatchObject({ idle: false, blocker: 'unknown-context' })
  })
})

describe('idle tracker', () => {
  it('counts from construction, restarts on every input and reports the session as unknown without a fresh report', () => {
    let now = 1000
    const tracker = new BoxIdleTracker(() => now)
    expect(tracker.idleMs()).toBe(0)
    now = 4000
    expect(tracker.idleMs()).toBe(3000)
    tracker.input()
    expect(tracker.idleMs()).toBe(0)
    expect(tracker.session()).toBe('unknown')
    tracker.setContext({ session: 'paused', screen: false, background: true })
    expect(tracker.session()).toBe('paused')
    expect(tracker.background()).toBe(true)
    now += CONTEXT_MAX_AGE_MS + 1
    expect(tracker.session()).toBe('unknown')
    expect(tracker.background()).toBe(false)
  })

  it('a verdict follows the clock: input resets idle', () => {
    let now = 0
    const tracker = new BoxIdleTracker(() => now)
    tracker.setContext({ session: 'none', screen: false, background: false })
    now = 1000
    expect(tracker.verdict(policy, false)).toMatchObject({ idle: true })
    tracker.input()
    expect(tracker.verdict(policy, false)).toMatchObject({ idle: false, blocker: 'input' })
  })
})
