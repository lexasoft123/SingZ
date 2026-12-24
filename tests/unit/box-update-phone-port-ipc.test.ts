import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** SINGZ_BOX_PHONE_PORT: what registerBoxIpc hands to the phone listener. */
const captured = vi.hoisted(() => ({ ports: [] as Array<number | undefined> }))
vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ipcMain: { handle: () => undefined, removeHandler: () => undefined, on: () => undefined, removeAllListeners: () => undefined } }
})
vi.mock('../../src/main/box/phone', () => ({
  BoxPhoneService: class {
    constructor(options: { port?: number }) { captured.ports.push(options.port) }
    state() { return { running: false, pending: [], sessions: [] } }
    async stop() { return undefined }
  }
}))

import { registerBoxIpc } from '../../src/main/box/ipc'

const dirs: string[] = []
const original = { surface: process.env.SINGZ_SURFACE, port: process.env.SINGZ_BOX_PHONE_PORT }
async function register(port: string | undefined) {
  process.env.SINGZ_SURFACE = 'box'
  if (port === undefined) delete process.env.SINGZ_BOX_PHONE_PORT
  else process.env.SINGZ_BOX_PHONE_PORT = port
  const userDataDir = await mkdtemp(join(tmpdir(), 'box-phone-port-'))
  dirs.push(userDataDir)
  const backend = registerBoxIpc({ userDataDir, appVersion: 'test', rendererURL: 'file:///x/box.html', audioInputs: () => ({ ok: true, devices: [] }), audioHost: () => ({ ok: true, devices: [] }) })
  await backend?.dispose()
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  if (original.surface === undefined) delete process.env.SINGZ_SURFACE; else process.env.SINGZ_SURFACE = original.surface
  if (original.port === undefined) delete process.env.SINGZ_BOX_PHONE_PORT; else process.env.SINGZ_BOX_PHONE_PORT = original.port
  captured.ports.length = 0
})

describe('SINGZ_BOX_PHONE_PORT reaches the phone listener', () => {
  it('unset (even when the caller\'s environment had one) hands over port 0', async () => {
    await register(undefined)
    expect(captured.ports).toEqual([0])
  })
  it('a valid value is passed through, an invalid one becomes 0', async () => {
    await register('8765')
    await register('80')
    expect(captured.ports).toEqual([8765, 0])
  })
  it('NC: a hard-coded 0 would fail the valid case', async () => {
    await register('8765')
    expect(captured.ports[0]).not.toBe(0)
  })
})
