import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IpcMainInvokeEvent, WebContents } from 'electron'

/** Round 3 B5: what the main process accepts from the screen, through the real IPC registration. */
const ipc = vi.hoisted(() => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  const sends = new Map<string, (event: unknown, ...args: unknown[]) => void>()
  return {
    handlers, sends,
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown): void => { handlers.set(channel, handler) },
    removeHandler: (channel: string): void => { handlers.delete(channel) },
    on: (channel: string, handler: (event: unknown, ...args: unknown[]) => void): void => { sends.set(channel, handler) },
    removeAllListeners: (channel: string): void => { sends.delete(channel) }
  }
})
vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ipcMain: { handle: ipc.handle, removeHandler: ipc.removeHandler, on: ipc.on, removeAllListeners: ipc.removeAllListeners } }
})

import { activityContext, registerBoxIpc } from '../../src/main/box/ipc'

class Sender extends EventEmitter {
  mainFrame: { url: string }
  send = vi.fn()
  constructor(url: string) { super(); this.mainFrame = { url } }
  isDestroyed(): boolean { return false }
}
const url = 'file:///tmp/renderer/box/box.html'
const dirs: string[] = []
const backends: Array<NonNullable<ReturnType<typeof registerBoxIpc>>> = []
const originalSurface = process.env.SINGZ_SURFACE

async function register() {
  process.env.SINGZ_SURFACE = 'box'
  const userDataDir = await mkdtemp(join(tmpdir(), 'box-update-ipc-'))
  dirs.push(userDataDir)
  const backend = registerBoxIpc({
    userDataDir, appVersion: 'test', rendererURL: url,
    audioInputs: () => ({ ok: true, devices: [] }), audioHost: () => ({ ok: true, devices: [] })
  })
  if (!backend) throw new Error('not registered')
  backends.push(backend)
  const owner = new Sender(url)
  backend.attachRenderer(owner as unknown as WebContents)
  return { backend, owner }
}
const event = (sender: Sender): unknown => ({ sender, senderFrame: sender.mainFrame })
const invoke = (sender: Sender, channel: string, ...args: unknown[]): Promise<Record<string, unknown>> =>
  Promise.resolve(ipc.handlers.get(channel)!(event(sender) as IpcMainInvokeEvent, ...args)) as Promise<Record<string, unknown>>
const send = (sender: Sender, channel: string, ...args: unknown[]): void => { ipc.sends.get(channel)!(event(sender), ...args) }

afterEach(async () => {
  for (const backend of backends.splice(0).reverse()) await backend.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  ipc.handlers.clear(); ipc.sends.clear()
  if (originalSurface === undefined) delete process.env.SINGZ_SURFACE
  else process.env.SINGZ_SURFACE = originalSurface
})

describe('B5 the notice action is a primitive string and only "install-now" installs', () => {
  it.each([
    ['an array holding a valid action', ['later']],
    ['an array holding install-now', ['install-now']],
    ['an object', {}],
    ['an object with a toString', { toString: (): string => 'later' }],
    ['a number', 1],
    ['wrong case', 'INSTALL-NOW'],
    ['an empty string', ''],
    ['null', null]
  ])('refuses %s', async (_label, value) => {
    const { owner } = await register()
    expect(await invoke(owner, 'box:update-notice-action', value)).toMatchObject({ ok: false, code: 'invalid-input' })
  })

  it('NC: the exact strings are accepted', async () => {
    const { owner } = await register()
    for (const action of ['later', 'dismiss', 'seen', 'rollback-shown', 'retry-later']) {
      expect(await invoke(owner, 'box:update-notice-action', action), action).toMatchObject({ ok: true })
    }
  })

  it('dispatches an install only for exactly install-now', async () => {
    const { backend, owner } = await register()
    const actions: unknown[] = []
    const original = backend.updates.noticeAction.bind(backend.updates)
    backend.updates.noticeAction = (async (action: Parameters<typeof original>[0]) => { actions.push(action); return original(action) }) as typeof backend.updates.noticeAction
    for (const value of [['install-now'], 'Install-Now', 7, {}, ['later']]) await invoke(owner, 'box:update-notice-action', value)
    await invoke(owner, 'box:update-notice-action', 'install-now')
    expect(actions).toEqual(['install-now'])
  })
})

describe('B5 the activity report is exact', () => {
  const good = { session: 'none', screen: false, background: false }

  it('accepts the exact shape', () => {
    expect(activityContext(good)).toEqual(good)
    for (const session of ['none', 'paused', 'playing', 'starting']) expect(activityContext({ ...good, session })?.session).toBe(session)
  })

  it.each([
    ['an array for session', { ...good, session: ['playing'] }],
    ['an array holding none', { ...good, session: ['none'] }],
    ['an object with toString', { ...good, session: { toString: (): string => 'none' } }],
    ['an unknown session', { ...good, session: 'sleeping' }],
    ['a string for screen', { ...good, screen: 'false' }],
    ['an extra key', { ...good, extra: 1 }],
    ['a missing key', { session: 'none', screen: false }],
    ['an array', [good]],
    ['null', null]
  ])('rejects %s', (_label, value) => {
    expect(activityContext(value)).toBeNull()
  })

  it('through IPC a malformed report leaves the session unknown', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', { ...good, session: ['none'] })
    expect(backend.idle.session()).toBe('unknown')
    send(owner, 'box:report-activity', good)
    expect(backend.idle.session()).toBe('none')
  })
})

const good = { session: 'none', screen: false, background: false }

describe('round 4 R-d a malformed report after a valid calm one invalidates it', () => {
  it('the calm context no longer counts', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', good)
    expect(backend.idle.session()).toBe('none')
    send(owner, 'box:report-activity', { ...good, session: ['none'] })
    expect(backend.idle.session(), 'a malformed report leaves nothing valid behind').toBe('unknown')
  })
  it('NC: a valid report after the malformed one restores it', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', { ...good, session: 7 })
    send(owner, 'box:report-activity', good)
    expect(backend.idle.session()).toBe('none')
  })
})

describe('round 4 B2 the screen can tell main that a press only moved inside the notice', () => {
  it("'notice' reaches the agent as navigation; anything else is an ordinary input", async () => {
    const { backend, owner } = await register()
    const seen: boolean[] = []
    const original = backend.updates.input.bind(backend.updates)
    backend.updates.input = (navigation?: boolean) => { seen.push(navigation === true); original(navigation) }
    send(owner, 'box:report-input', 'notice')
    send(owner, 'box:report-input')
    send(owner, 'box:report-input', 'something-else')
    send(owner, 'box:report-input', { source: 'notice' })
    expect(seen).toEqual([true, false, false, false])
  })
})

describe('round 8: what the screen sends is ordered, versioned and answered by the screen itself', () => {
  const report = (session: string): Record<string, unknown> => ({ session, screen: false, background: false })

  it('F9: an older activity report never overrides a newer one, and a reloaded screen starts its own count', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', report('playing'), 2, 'page-1')
    send(owner, 'box:report-activity', report('none'), 1, 'page-1')
    expect(backend.idle.session()).toBe('playing')
    send(owner, 'box:report-activity', report('none'), 3, 'page-1')
    expect(backend.idle.session()).toBe('none')
    backend.attachRenderer(owner as unknown as WebContents)
    send(owner, 'box:report-activity', report('paused'), 1, 'page-2')
    expect(backend.idle.session()).toBe('paused')
  })

  it('F9: a last report from the page being reloaded does not silence the new page', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', report('playing'), 50, 'old')
    owner.emit('did-start-navigation', {}, url, false, true)
    send(owner, 'box:report-activity', report('playing'), 51, 'old') // still on its way when the reload began
    send(owner, 'box:report-activity', report('none'), 1, 'new')
    expect(backend.idle.session()).toBe('none')
  })

  // Round 9 N3: once a replacement page reports, the page it replaced is over for good.
  it('F9: a report from a page that a newer one replaced is ignored, whatever its number', async () => {
    const { backend, owner } = await register()
    send(owner, 'box:report-activity', report('none'), 1, 'page-a')
    send(owner, 'box:report-activity', report('playing'), 2, 'page-b')
    send(owner, 'box:report-activity', report('none'), 52, 'page-a') // an old page, with a higher number than the new one
    expect(backend.idle.session()).toBe('playing')
    send(owner, 'box:report-activity', report('none'), 3, 'page-b')
    expect(backend.idle.session(), 'the page in charge is still heard').toBe('none')
  })

  it('F9: the quiet question goes to the screen and only its own answer to that question counts', async () => {
    const { backend, owner } = await register()
    const ask = (backend.updates as unknown as { options: { confirmQuiet(notice: number): Promise<boolean> } }).options.confirmQuiet
    let answer: boolean | undefined
    void ask(4).then(value => { answer = value })
    const sent = owner.send.mock.calls.find(message => message[0] === 'box:update-quiet-check')
    expect(sent).toEqual(['box:update-quiet-check', expect.any(Number), 4])
    const request = sent![1] as number
    send(owner, 'box:update-quiet-answer', request - 1, true)
    send(owner, 'box:update-quiet-answer', request, 'yes')
    await Promise.resolve()
    expect(answer).toBeUndefined()
    send(owner, 'box:update-quiet-answer', request, false)
    await Promise.resolve()
    expect(answer).toBe(false)
  })

  it('F10: a notice action carries at most one version string', async () => {
    const { backend, owner } = await register()
    const seen: unknown[][] = []
    backend.updates.noticeAction = (async (...args: unknown[]) => { seen.push(args); return { ok: true, value: null } }) as typeof backend.updates.noticeAction
    for (const version of [7, '', ['0.27.0'], 'v'.repeat(129)]) {
      expect(await invoke(owner, 'box:update-notice-action', 'later', version)).toMatchObject({ ok: false, code: 'invalid-input' })
    }
    await invoke(owner, 'box:update-notice-action', 'later', '0.27.0')
    await invoke(owner, 'box:update-notice-action', 'install-now')
    expect(seen).toEqual([['later', '0.27.0'], ['install-now', undefined]])
  })
})

