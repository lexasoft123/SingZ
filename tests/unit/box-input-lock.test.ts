import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { handlePhoneEnvelope, type PhoneActionDeps } from '../../src/renderer/src/box/phone-actions'
import { guardedPhoneCommand, interactionLockedFor, phoneCommandMayRun, type InteractionLockInputs } from '../../src/renderer/src/box/input-lock'
import type { BoxAPI } from '../../src/shared/box-contract'

/**
 * Round 4 R-c: the global guard every input path asks (keys through the screen, the phone's select and queue-add, the
 * pointer). While the host installs or rolls back, nothing may start another action; the guard is the one place that says so.
 */
const open: InteractionLockInputs = {
  committed: null, hydrated: true, metronomePending: false, applyingOutput: false, pendingSwitch: false,
  signOutConfirm: false, signOutBusy: false, hubLocked: false
}

describe('interactionLockedFor', () => {
  it('an idle, hydrated screen is not locked', () => {
    expect(interactionLockedFor(open)).toBe(false)
  })
  it.each(['installing', 'rollback'] as const)('%s locks every input path', (committed) => {
    expect(interactionLockedFor({ ...open, committed })).toBe(true)
  })
  it.each([
    ['hydrated', { hydrated: false }], ['metronomePending', { metronomePending: true }], ['applyingOutput', { applyingOutput: true }],
    ['pendingSwitch', { pendingSwitch: true }], ['signOutConfirm', { signOutConfirm: true }], ['signOutBusy', { signOutBusy: true }],
    ['hubLocked', { hubLocked: true }]
  ])('%s still locks', (_name, patch) => {
    expect(interactionLockedFor({ ...open, ...patch })).toBe(true)
  })
})

describe('the phone commands (select, queue-add) pass the same guard', () => {
  const api = (active: boolean): Pick<BoxAPI, 'isControllerCommandActive'> => ({
    isControllerCommandActive: vi.fn(async () => ({ ok: true as const, value: active }))
  })
  const run = async (patch: Partial<InteractionLockInputs>, active = true): Promise<boolean> =>
    phoneCommandMayRun(api(active), 'command-1', () => interactionLockedFor({ ...open, ...patch }))
  it.each(['select', 'queue-add'])('a %s while the host installs does not run, and the same command runs when unlocked', async () => {
    expect(await run({ committed: 'installing' })).toBe(false)
    expect(await run({ committed: 'rollback' })).toBe(false)
    expect(await run({})).toBe(true)
  })
  it('a command the phone no longer wants does not run either', async () => {
    expect(await run({}, false)).toBe(false)
  })
  it('an unanswered activity check does not run it', async () => {
    const broken = { isControllerCommandActive: vi.fn(async () => ({ ok: false as const, error: 'gone', code: 'x' })) }
    expect(await phoneCommandMayRun(broken as unknown as Pick<BoxAPI, 'isControllerCommandActive'>, 'c', () => false)).toBe(false)
  })
})

describe('round 5 R-c a real command envelope: its side effect happens only when unlocked', () => {
  const envelopes = [
    { id: 'c-select', command: { type: 'select', projectId: 'project-1' } },
    { id: 'c-queue', command: { type: 'queue-add', projectId: 'project-1' } }
  ]
  const api = { isControllerCommandActive: vi.fn(async () => ({ ok: true as const, value: true })) }
  it.each(envelopes)('$command.type runs its side effect unlocked and never while installing', async (envelope) => {
    const effect = vi.fn(async () => undefined)
    expect(await guardedPhoneCommand(api, envelope.id, () => interactionLockedFor({ ...open, committed: 'installing' }), effect)).toBe(false)
    expect(effect).not.toHaveBeenCalled()
    expect(await guardedPhoneCommand(api, envelope.id, () => interactionLockedFor(open), effect)).toBe(true)
    expect(effect).toHaveBeenCalledTimes(1)
  })
  it('the Box screen hands every phone envelope to the one handler, with the global guard', () => {
    const source = readFileSync(new URL('../../src/renderer/src/box/App.tsx', import.meta.url), 'utf8')
    expect(source).toMatch(/handlePhoneEnvelope\(\{[\s\S]*?locked: interactionLocked,/)
  })
})

describe('round 6 R-c a full select envelope through the real phone handler', () => {
  const entry = { id: 'entry-1' }
  const rig = (locked: boolean) => {
    const openDetails = vi.fn((_entry: unknown) => true)
    const respond = vi.fn(async (_id: string, _response: unknown) => ({ ok: true as const, value: null }))
    const deps = {
      api: { isControllerCommandActive: vi.fn(async () => ({ ok: true as const, value: true })), respondControllerCommand: respond },
      locked: () => interactionLockedFor({ ...open, committed: locked ? 'installing' : null }),
      transport: { getSnapshot: () => ({ duration: 100, active: null }), controllerPlayPause: vi.fn(), controllerMix: vi.fn() },
      projection: { projectForId: vi.fn(() => entry), queueRefForId: vi.fn(() => null), stemTarget: vi.fn(() => null) },
      entries: () => [], refs: () => [],
      openDetails, commitQueue: vi.fn(async () => true), metronomeBlocked: () => false
    } as unknown as PhoneActionDeps
    return { deps, openDetails, respond }
  }
  const envelope = { id: 'c-1', command: { type: 'select' as const, projectId: 'song-1' } }
  it('locked (an install under way): details are not opened and the phone is told it failed', async () => {
    const { deps, openDetails, respond } = rig(true)
    await handlePhoneEnvelope(deps, envelope)
    expect(openDetails).not.toHaveBeenCalled()
    expect(respond).toHaveBeenCalledWith('c-1', expect.objectContaining({ ok: false }))
  })
  it('unlocked: details are opened once and the phone is told it worked', async () => {
    const { deps, openDetails, respond } = rig(false)
    await handlePhoneEnvelope(deps, envelope)
    expect(openDetails).toHaveBeenCalledTimes(1)
    expect(openDetails).toHaveBeenCalledWith(entry)
    expect(respond).toHaveBeenCalledWith('c-1', { ok: true })
  })
})
