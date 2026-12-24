// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BoxAPI, BoxUpdateAgentState } from '../../src/shared/box-contract'
import { interactionLockedFor } from '../../src/renderer/src/box/input-lock'
import { intakeKey } from '../../src/renderer/src/box/key-intake'
import { sendTracked, useBoxUpdates, type BoxUpdates } from '../../src/renderer/src/box/update-client'

/**
 * Round 11 B2: a page that was just (re)loaded does not know whether the Box is locked until main says so. The hook is
 * mounted for real; only main's answers are scripted. The gates are the ones App.tsx builds from `inputLock`.
 */
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const state = (seq: number, committed: BoxUpdateAgentState['committed']): BoxUpdateAgentState => ({
  seq, committed, trial: false, notice: null, rollbackAttention: null, viewRetired: false, postponeError: null, manualInstall: { ok: true }
})

let root: Root | undefined
let seen: BoxUpdates
let reads = 0
let answerRead: (value: BoxUpdateAgentState) => void
let push: (value: BoxUpdateAgentState) => void

async function mountPage(read?: () => Promise<unknown>): Promise<void> {
  const api = {
    updateAgentState: () => {
      reads++
      return read ? read() : new Promise(resolve => { answerRead = value => resolve({ ok: true, value }) })
    },
    onUpdateAgentState: (listener: typeof push) => { push = listener; return () => undefined },
    reportActivity: () => undefined, noticeShown: () => undefined, answerQuietCheck: () => undefined,
    onQuietCheck: () => () => undefined, updateNoticeAction: async () => ({ ok: true, value: null })
  } as unknown as BoxAPI
  const activity = { session: 'none' as const, screen: false, background: false }
  const Page = (): null => { seen = useBoxUpdates(api, activity); return null }
  root = createRoot(document.createElement('div'))
  await act(async () => { root!.render(createElement(Page)) })
}
const later = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

/** What the three input paths do with the page's lock, exactly as App.tsx wires it. */
const keyOutcome = (): 'blocked' | 'continue' => intakeKey(
  { noticeOpen: false, committed: seen.inputLock !== null, report: () => undefined },
  { key: 'Enter', preventDefault: () => undefined, stopPropagation: () => undefined })
const phoneLocked = (): boolean => interactionLockedFor({
  committed: seen.inputLock, hydrated: true, metronomePending: false, applyingOutput: false, pendingSwitch: false,
  signOutConfirm: false, signOutBusy: false, hubLocked: false
})

beforeEach(() => { vi.useFakeTimers(); reads = 0 })
afterEach(async () => { await act(async () => { root?.unmount() }); root = undefined; vi.useRealTimers() })

describe('round 11 B2 a reloaded page takes no input until main has said whether the Box is locked', () => {
  it('a delayed first read: keys and the phone are held, nothing says installing, and the answer settles it', async () => {
    await mountPage()
    expect(seen.inputLock).toBe('unknown')
    expect(seen.committed, 'no installing text while unknown').toBeNull()
    expect(keyOutcome()).toBe('blocked')
    expect(phoneLocked()).toBe(true)
    await later(2500)
    expect(seen.inputLock).toBe('unknown')
    await act(async () => { answerRead(state(1, 'installing')) })
    expect(seen.inputLock).toBe('installing')
    expect(seen.committed).toBe('installing')
    expect(keyOutcome()).toBe('blocked')
  })

  it('a push that wins the race settles it, and the older read that follows does not undo it', async () => {
    await mountPage()
    await act(async () => { push(state(5, 'rollback')) })
    expect(seen.inputLock).toBe('rollback')
    await act(async () => { answerRead(state(2, null)) })
    expect(seen.inputLock).toBe('rollback')
  })

  it.each<[string, Record<string, unknown>]>([
    ['a sequence that is not a safe integer', { ...state(Infinity, 'installing') }],
    ['a sequence that is not a number', { ...state(1, 'installing'), seq: null }],
    ['no lock field', { ...state(50, null), committed: undefined }],
    ['a lock value nobody defines', { ...state(50, null), committed: 'paused' }]
  ])('a first read with %s is ignored, and the valid unlocked push after it opens input', async (_label, malformed) => {
    await mountPage()
    await act(async () => { answerRead(malformed as unknown as BoxUpdateAgentState) })
    expect(seen.inputLock, 'it settles nothing').toBe('unknown')
    expect(seen.committed, 'and shows nothing').toBeNull()
    // A lower sequence than the malformed one carried: it moved no watermark either.
    await act(async () => { push(state(1, null)) })
    expect(seen.inputLock).toBeNull()
    expect(keyOutcome()).toBe('continue')
    expect(phoneLocked()).toBe(false)
  })

  it('a known null unlocks', async () => {
    await mountPage()
    await act(async () => { answerRead(state(1, null)) })
    expect(seen.inputLock).toBeNull()
    expect(keyOutcome()).toBe('continue')
    expect(phoneLocked()).toBe(false)
  })

  it('reads again every second while unknown, and at the reconcile pace once known', async () => {
    await mountPage(() => Promise.reject(new Error('channel down')))
    expect(reads).toBe(1)
    await later(3000)
    expect(reads).toBe(4)
    await act(async () => { push(state(1, null)) })
    const known = reads
    await later(10_000)
    expect(reads - known).toBe(2)
  })

  it('after 10 s without any state it opens, and a state that arrives later still locks', async () => {
    await mountPage(() => new Promise(() => undefined))
    await later(9000)
    expect(seen.inputLock).toBe('unknown')
    await later(1000)
    expect(seen.inputLock).toBeNull()
    expect(keyOutcome()).toBe('continue')
    await act(async () => { push(state(1, 'installing')) })
    expect(seen.inputLock).toBe('installing')
  })

  it('App gates keys, the pointer and the phone on inputLock and shows the hub only what main said', () => {
    const app = readFileSync(join(__dirname, '..', '..', 'src', 'renderer', 'src', 'box', 'App.tsx'), 'utf8')
    expect(app).toContain('lock: updates.inputLock }')
    expect(app).toContain('committed: updateRefs.current.lock, hydrated')
    expect(app).toContain('committed: updateRefs.current.lock !== null, report')
    expect(app.match(/updateRefs\.current\.lock (!==|===) null/g)).toHaveLength(3)
    expect(app).toContain('committed={updates.committed}')
  })
})

describe('round 11: a call to main that throws at once', () => {
  it('does not throw out of sendTracked and leaves nothing to stop', () => {
    const stops = new Set<() => void>()
    const settled: boolean[] = []
    const api = { updateNoticeAction: () => { throw new Error('preload gone') } }
    for (const action of ['install-now', 'retry-later'] as const) {
      expect(() => sendTracked(stops, api as never, action, '0.27.0', answered => settled.push(answered)), action).not.toThrow()
    }
    expect(settled).toEqual([false, false])
    expect(stops.size).toBe(0)
  })
})
