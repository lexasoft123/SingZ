import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parsePhonePort } from '../../src/main/box/phone-port'
import { parsePlatformAnswer, UPDATE_STATES, type SnapshotContext } from '../../src/main/box/platform-parse'
import { BOX_CONTRACT_MAX, BOX_CONTRACT_MIN, BoxPlatformService, commandIssue, privateAddress, type BoxReport } from '../../src/main/box/platform'
import type { BoxPlatformCommand, BoxPlatformSnapshot, BoxSessionState } from '../../src/shared/box-contract'
import levels from '../../resources/linux/box-levels.json'

const fixtures = join(__dirname, '..', 'fixtures', 'box-platform')
const load = async (name: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(join(fixtures, name), 'utf8')) as Record<string, unknown>
const context: SnapshotContext = { now: 1_766_000_000_000, privateInterfaces: () => [], privateAddress }
const range = { min: 1, max: 2 }
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

describe('box-levels.json', () => {
  it('has the exact agreed bytes and drives the app range', async () => {
    const text = await readFile(join(__dirname, '..', '..', 'resources', 'linux', 'box-levels.json'), 'utf8')
    expect(text).toBe('{"hostLevel": 1, "contractMin": 1, "contractMax": 2, "stateSchema": 1}\n')
    expect(BOX_CONTRACT_MIN).toBe(levels.contractMin)
    expect(BOX_CONTRACT_MAX).toBe(levels.contractMax)
  })
})

describe('H M2 2.1 snapshot parser', () => {
  it('accepts the frozen level 1 golden answer', async () => {
    const answer = parsePlatformAnswer(await load('level1-golden.json'), range, context)
    expect(answer).toMatchObject({ ok: true, level: 1 })
    if (answer.ok) expect(answer.snapshot.update).toEqual({ state: 'idle', currentVersion: '0.26.1' })
  })

  it('keeps the level 1 parser strict: an unknown key, a trial state or a level 2 field is refused', async () => {
    const golden = await load('level1-golden.json')
    const extra = clone(golden) as { snapshot: { update: Record<string, unknown> } }
    extra.snapshot.update.channel = 'stable'
    expect(parsePlatformAnswer(extra, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    const trial = clone(golden) as { snapshot: { update: Record<string, unknown> } }
    trial.snapshot.update.state = 'trial'
    expect(parsePlatformAnswer(trial, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    const code = clone(golden) as Record<string, unknown>
    code.code = 'x'
    expect(parsePlatformAnswer(code, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
  })

  it('reads a level 1 refusal as a plain error', async () => {
    expect(parsePlatformAnswer(await load('level1-command-refused.json'), range, context))
      .toMatchObject({ ok: false, level: 1, code: 'platform-error', error: 'Updates need a newer app version.' })
  })

  it('accepts every level 2 golden snapshot', async () => {
    const names = (await readdir(fixtures)).filter(name => /^level2-(?!failure)/.test(name))
    expect(names.length).toBeGreaterThanOrEqual(14)
    const states = new Set<string>()
    for (const name of names) {
      const answer = parsePlatformAnswer(await load(name), range, context)
      expect(answer, name).toMatchObject({ ok: true, level: 2 })
      if (answer.ok) states.add(answer.snapshot.update.state)
    }
    // Every update state of D.5 has a golden file.
    expect([...states].sort()).toEqual([...UPDATE_STATES].sort())
  })

  it('maps the blocks the screens use', async () => {
    const trial = parsePlatformAnswer(await load('level2-trial-block.json'), range, context)
    expect(trial.ok && trial.snapshot.update.trial).toEqual({ version: '0.27.0', readyBy: 1766000120000, stableBy: 1766000065000, ready: true })
    const rollback = parsePlatformAnswer(await load('level2-rollback-block.json'), range, context)
    expect(rollback.ok && rollback.snapshot.update.rollback).toMatchObject({ failedVersion: '0.27.0', acknowledged: false })
    expect(rollback.ok && rollback.snapshot.update.blocked).toEqual({ version: '0.27.0', reason: 'failed-version' })
    const deferred = parsePlatformAnswer(await load('level2-deferred.json'), range, context)
    expect(deferred.ok && deferred.snapshot.update.deferred).toEqual({ reason: 'postponed', until: 1766086400000 })
  })

  it('reads a level 2 failure with its code and optional snapshot', async () => {
    const withSnapshot = parsePlatformAnswer(await load('level2-failure-not-idle.json'), range, context)
    expect(withSnapshot).toMatchObject({ ok: false, level: 2, code: 'not-idle' })
    expect(withSnapshot.ok === false && withSnapshot.snapshot?.update.deferred).toEqual({ reason: 'busy' })
    expect(parsePlatformAnswer(await load('level2-failure-no-snapshot.json'), range, context))
      .toMatchObject({ ok: false, code: 'invalid-request' })
  })

  it('reads the real shapes of the updater: unavailable with a root reason, rollback without a version, blocked version found by a check', async () => {
    const unavailable = await snapshotOf('level2-unavailable.json')
    expect(unavailable.capabilities.updates).toBe(false)
    expect(unavailable.reason).toBe('no-keys')
    expect(unavailable.update.state).toBe('unavailable')
    const rollback = await snapshotOf('level2-rollback.json')
    expect(rollback.update.state).toBe('rollback')
    expect(rollback.update.version).toBeUndefined()
    expect(rollback.update.previous).toEqual({ version: '0.26.0', keepsState: true })
    const blocked = await snapshotOf('level2-blocked.json')
    expect(blocked.update).toMatchObject({
      state: 'available', version: '0.28.0', blocked: { version: '0.28.0', reason: 'contract-level' }, lastCheck: { at: 1766000000000, result: 'update' }
    })
    expect(blocked.update.error).toBeUndefined()
    // After a rollback the wire is `staged` + the failed version + both blocks (C.3c).
    const after = await snapshotOf('level2-rollback-block.json')
    expect(after.update).toMatchObject({ state: 'staged', version: '0.27.0', blocked: { version: '0.27.0', reason: 'failed-version' } })
    expect(after.update.rollback).toMatchObject({ failedVersion: '0.27.0', acknowledged: false, stateRestored: true })
    const trial = await snapshotOf('level2-trial.json')
    expect(trial.update.progress).toEqual({ step: 'health' })
    expect(trial.update.trial).toEqual({ version: '0.27.0', readyBy: 1766000120000, ready: false })
  })

  it('NC: the old shapes (a blocked version with an error, a rollback with a version) still parse, so the new fixtures are what tells them apart', async () => {
    const blocked = clone(await load('level2-blocked.json')) as { snapshot: { update: Record<string, unknown> } }
    blocked.snapshot.update.error = { code: 'contract-level', at: 1766000000000, version: '0.28.0' }
    const parsed = parsePlatformAnswer(blocked, range, context)
    expect(parsed.ok && parsed.snapshot.update.error).toBeDefined()
    expect((await snapshotOf('level2-blocked.json')).update.error).toBeUndefined()
  })

  const mutations: Array<[string, (snapshot: { update: Record<string, unknown> } & Record<string, unknown>) => void]> = [
    ['an unknown update key', s => { s.update.bogus = 1 }],
    ['an unknown root key', s => { s.bogus = 1 }],
    ['a wrong type (policy.idleMs as text)', s => { (s.update.policy as Record<string, unknown>).idleMs = '1800000' }],
    ['an oversize version string', s => { s.update.currentVersion = 'v'.repeat(129) }],
    ['a control character in a string', s => { s.update.currentVersion = 'a\nb' }],
    ['an unknown state', s => { s.update.state = 'sleeping' }],
    ['an unknown channel', s => { s.update.channel = 'nightly' }],
    ['a missing policy', s => { delete s.update.policy }],
    ['a trial block outside the trial state', s => { s.update.trial = { version: '0.27.0', readyBy: 1, ready: false } }],
    ['a missing trial block in the trial state', s => { s.update.state = 'trial' }],
    ['a negative byte count', s => { s.update.progress = { step: 'download', doneBytes: -1, totalBytes: 10 } }],
    ['an unknown step', s => { s.update.progress = { step: 'sleep' } }],
    ['an unknown deferred reason', s => { s.update.deferred = { reason: 'later' } }],
    ['an unknown blocked reason', s => { s.update.blocked = { version: '0.28.0', reason: 'nope' } }],
    ['an unknown key inside policy', s => { (s.update.policy as Record<string, unknown>).extra = 1 }]
  ]
  it.each(mutations)('rejects %s', async (_label, mutate) => {
    const answer = clone(await load('level2-staged.json')) as { snapshot: { update: Record<string, unknown> } & Record<string, unknown> }
    mutate(answer.snapshot)
    expect(parsePlatformAnswer(answer, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
  })

  it('negative control: the unmodified fixture the mutations start from is accepted', async () => {
    expect(parsePlatformAnswer(await load('level2-staged.json'), range, context)).toMatchObject({ ok: true })
  })

  it('rejects an envelope with an unknown key and a failure with a malformed code', async () => {
    const extra = { ...(await load('level2-staged.json')), extra: true }
    expect(parsePlatformAnswer(extra, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    const badCode = { ...(await load('level2-failure-no-snapshot.json')), code: 'Not A Code' }
    expect(parsePlatformAnswer(badCode, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
  })
})

describe('H M2 2.2 contract range', () => {
  it('refuses an answer above contractMax and below contractMin, accepts both edges', async () => {
    const level2 = await load('level2-idle.json')
    expect(parsePlatformAnswer({ ...level2, contract: 3 }, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(parsePlatformAnswer({ ...level2, contract: 0 }, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(parsePlatformAnswer({ ...level2, contract: 2.5 }, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(parsePlatformAnswer({ ...level2, contract: '2' }, range, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(parsePlatformAnswer(level2, range, context)).toMatchObject({ ok: true, level: 2 })
    // A narrower app range moves the edges: an app with contractMin 2 refuses a level 1 answer.
    expect(parsePlatformAnswer(await load('level1-golden.json'), { min: 2, max: 2 }, context)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(parsePlatformAnswer(level2, { min: 1, max: 1 }, context)).toMatchObject({ ok: false, code: 'invalid-response' })
  })
})

const snapshotOf = async (name: string): Promise<BoxPlatformSnapshot> => {
  const answer = parsePlatformAnswer(await load(name), range, context)
  if (!answer.ok) throw new Error(`${name} did not parse`)
  return answer.snapshot
}
const issue = (command: BoxPlatformCommand, snapshot: BoxPlatformSnapshot, session: BoxSessionState | 'unknown' = 'none') =>
  commandIssue(command, snapshot, session)

describe('H M2 2.3 guards', () => {
  it('sends update-install only from staged with the matching version and no playback', async () => {
    const staged = await snapshotOf('level2-staged.json')
    const install: BoxPlatformCommand = { type: 'update-install', version: '0.27.0' }
    expect(issue(install, staged)).toBeNull()
    // R1: a manual install is recent input, so a paused song still counts; the automatic path judges a paused song by F.1.
    expect(issue(install, staged, 'paused')?.code).toBe('playback-active')
    expect(commandIssue(install, staged, 'paused', 'auto')).toBeNull()
    expect(issue(install, staged, 'playing')?.code).toBe('playback-active')
    expect(issue(install, staged, 'starting')?.code).toBe('playback-active')
    expect(issue(install, staged, 'unknown')?.code).toBe('playback-unknown')
    expect(issue({ type: 'update-install', version: '0.99.0' }, staged)?.code).toBe('version-mismatch')
    expect(issue(install, await snapshotOf('level2-available.json'))?.code).toBe('invalid-state')
    expect(issue(install, await snapshotOf('level2-rollback-block.json'))?.code).toBe('invalid-state')
  })

  it('guards rollback the same way and needs a previous version', async () => {
    const idle = await snapshotOf('level2-idle.json')
    const rollback: BoxPlatformCommand = { type: 'rollback', version: '0.26.0' }
    expect(issue(rollback, idle)).toBeNull()
    expect(issue(rollback, idle, 'playing')?.code).toBe('playback-active')
    expect(issue({ type: 'rollback', version: '0.1.0' }, idle)?.code).toBe('version-mismatch')
    const without = clone(idle)
    delete without.update.previous
    expect(issue(rollback, without)?.code).toBe('invalid-state')
    expect(issue(rollback, await snapshotOf('level2-trial.json'))?.code).toBe('invalid-state')
  })

  it.each(['installing', 'rollback'] as const)('locks every command while %s, and only commands', async (state) => {
    const locked = await snapshotOf(`level2-${state}.json`)
    const commands: BoxPlatformCommand[] = [
      { type: 'update-check' }, { type: 'update-stage', version: '0.27.0' }, { type: 'update-install', version: '0.27.0' },
      { type: 'update-postpone', version: '0.27.0' }, { type: 'update-retry', version: '0.27.0' },
      { type: 'rollback', version: '0.26.0' }, { type: 'rollback-ack', failedVersion: '0.27.0' },
      { type: 'set-install-policy', policy: 'confirm' }, { type: 'wifi-start' }, { type: 'reboot' }, { type: 'reset' }
    ]
    for (const command of commands) expect(issue(command, locked)?.code, command.type).toBe('update-committed')
  })

  it('refuses commands on a level 1 host and when updates are unavailable', async () => {
    const level1 = await snapshotOf('level1-golden.json')
    expect(issue({ type: 'update-check' }, level1)?.code).toBe('unsupported')
    // Even a level 1 host that claimed updates could not be sent an update command: it does not know them.
    const claiming = clone(level1)
    claiming.capabilities.updates = true
    expect(issue({ type: 'update-check' }, claiming)).toMatchObject({ code: 'unsupported', error: 'Updates need a newer app version.' })
    const noUpdates = clone(await snapshotOf('level2-idle.json'))
    noUpdates.capabilities.updates = false
    expect(issue({ type: 'update-check' }, noUpdates)?.code).toBe('unsupported')
    const unavailable = clone(await snapshotOf('level2-idle.json'))
    unavailable.available = false
    expect(issue({ type: 'update-check' }, unavailable)?.code).toBe('unavailable')
  })

  it('keeps reboot, reset and Wi-Fi unsupported on a level 2 host', async () => {
    const idle = await snapshotOf('level2-idle.json')
    for (const type of ['reboot', 'reset', 'wifi-start', 'wifi-cancel'] as const) {
      expect(issue({ type }, idle)?.code, type).toBe('unsupported')
    }
  })

  it('walks the per-command state rules of D.6', async () => {
    const checks: Array<[BoxPlatformCommand, string, string | null]> = [
      [{ type: 'update-check' }, 'level2-idle.json', null],
      [{ type: 'update-check' }, 'level2-checking.json', 'invalid-state'],
      [{ type: 'update-check' }, 'level2-staging.json', 'invalid-state'],
      [{ type: 'update-check' }, 'level2-trial.json', 'invalid-state'],
      [{ type: 'update-stage', version: '0.27.0' }, 'level2-available.json', null],
      [{ type: 'update-stage', version: '0.27.0' }, 'level2-staged.json', 'invalid-state'],
      [{ type: 'update-postpone', version: '0.27.0' }, 'level2-staged.json', null],
      [{ type: 'update-postpone', version: '0.27.0' }, 'level2-idle.json', 'invalid-state'],
      [{ type: 'update-retry', version: '0.27.0' }, 'level2-rollback-block.json', null],
      [{ type: 'update-retry', version: '0.27.0' }, 'level2-idle.json', 'invalid-state'],
      [{ type: 'rollback-ack', failedVersion: '0.27.0' }, 'level2-rollback-block.json', null],
      [{ type: 'rollback-ack', failedVersion: '0.27.0' }, 'level2-idle.json', 'invalid-state'],
      [{ type: 'set-install-policy', policy: 'confirm' }, 'level2-trial.json', null]
    ]
    for (const [command, name, code] of checks) {
      expect(issue(command, await snapshotOf(name))?.code ?? null, `${command.type} on ${name}`).toBe(code)
    }
  })
})

type Host = { path: string; requests: Array<Record<string, unknown>>; answer: (request: Record<string, unknown>) => unknown | Promise<unknown> }
async function fakeHost(answer: Host['answer']): Promise<Host> {
  const dir = await mkdtemp(join(tmpdir(), 'box-contract-'))
  const path = join(dir, 'platform.sock')
  const requests: Array<Record<string, unknown>> = []
  const sockets = new Set<Socket>()
  const host: Host = { path, requests, answer }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    let input = ''
    socket.on('data', (chunk) => {
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input.slice(0, input.indexOf('\n'))) as Record<string, unknown>
      requests.push(request)
      void Promise.resolve(host.answer(request)).then(answer => socket.end(`${JSON.stringify(answer)}\n`))
    })
  })
  await new Promise<void>(resolve => server.listen(path, resolve))
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  return host
}

describe('platform service over a socket', () => {
  const service = (path: string, session: () => BoxSessionState | 'unknown' = () => 'none') =>
    new BoxPlatformService({ socketPath: path, currentVersion: '0.26.1', session, idleMs: () => 1234 })

  it('sends contract 2 with the app maximum, then a level 2 install with source user and the measured idle time', async () => {
    const staged = await load('level2-staged.json')
    const host = await fakeHost(() => staged)
    const result = await service(host.path).command({ type: 'update-install', version: '0.27.0' })
    expect(result.ok).toBe(true)
    expect(host.requests[0]).toEqual({ contract: 2, type: 'snapshot' })
    const command = host.requests[1]?.command as Record<string, unknown>
    expect(host.requests[1]).toMatchObject({ contract: 2, type: 'command' })
    expect(command).toMatchObject({ type: 'update-install', version: '0.27.0', source: 'user', idleMs: 1234 })
    expect(typeof command.requestId).toBe('string')
  })

  it('does not send update-install while the song plays: only the snapshot request goes out', async () => {
    const host = await fakeHost(() => load('level2-staged.json'))
    const result = await service(host.path, () => 'playing').command({ type: 'update-install', version: '0.27.0' })
    expect(result).toMatchObject({ ok: false, code: 'playback-active' })
    expect(host.requests.map(request => request.type)).toEqual(['snapshot'])
  })

  it('NC: the same command goes out once playback stops', async () => {
    const host = await fakeHost(() => load('level2-staged.json'))
    expect((await service(host.path, () => 'none').command({ type: 'update-install', version: '0.27.0' })).ok).toBe(true)
    expect(host.requests.map(request => request.type)).toEqual(['snapshot', 'command'])
  })

  it('never sends reboot or reset, not even a snapshot', async () => {
    const host = await fakeHost(() => load('level2-idle.json'))
    for (const type of ['reboot', 'reset'] as const) {
      expect(await service(host.path).command({ type })).toMatchObject({ ok: false, code: 'unsupported' })
    }
    expect(host.requests).toEqual([])
  })

  it('locks commands while installing but a report still goes out', async () => {
    const host = await fakeHost(() => load('level2-installing.json'))
    const platform = service(host.path)
    expect(await platform.command({ type: 'update-check' })).toMatchObject({ ok: false, code: 'update-committed' })
    expect(host.requests.map(request => request.type)).toEqual(['snapshot'])
    const report = await platform.report({ event: 'alive', instance: 'i', version: '0.26.1', seq: 1 })
    expect(report.ok).toBe(true)
    expect(host.requests.at(-1)).toEqual({ contract: 2, type: 'report', report: { event: 'alive', instance: 'i', version: '0.26.1', seq: 1 } })
  })

  it('NC: a command that is not locked is not blocked by the report path', async () => {
    const host = await fakeHost(() => load('level2-idle.json'))
    expect((await service(host.path).command({ type: 'update-check' })).ok).toBe(true)
    expect(host.requests.map(request => request.type)).toEqual(['snapshot', 'command'])
  })

  it('passes the host failure code through and keeps the snapshot it carried', async () => {
    let calls = 0
    const host = await fakeHost(() => (++calls <= 1 ? load('level2-staged.json') : load('level2-failure-not-idle.json')))
    expect(await service(host.path).command({ type: 'update-postpone', version: '0.27.0' })).toMatchObject({ ok: false, code: 'not-idle' })
  })

  it('answers an invalid level 2 reply as invalid-response and a level above the range likewise', async () => {
    const host = await fakeHost(() => ({ ok: true, contract: 3, snapshot: {} }))
    expect(await service(host.path).snapshot()).toMatchObject({ ok: false, code: 'invalid-response' })
  })

  it('speaks to a level 1 host with the legacy request shape, refuses update commands and never sends reports', async () => {
    const host = await fakeHost(() => load('level1-golden.json'))
    const platform = service(host.path)
    expect(await platform.command({ type: 'update-check' })).toMatchObject({ ok: false, code: 'unsupported' })
    expect(host.requests.every(request => request.type === 'snapshot')).toBe(true)
    expect(platform.level()).toBe(1)
    expect(await platform.report({ event: 'idle', instance: 'i', version: '0.26.1' })).toMatchObject({ ok: false, code: 'unsupported' })
    expect(host.requests.every(request => request.type !== 'report')).toBe(true)
  })

  it('reports nothing is configured without a socket', async () => {
    const platform = new BoxPlatformService({ currentVersion: '0.26.1' })
    expect(platform.configured()).toBe(false)
    expect(await platform.report({ event: 'idle', instance: 'i', version: '0.26.1' })).toMatchObject({ ok: false, code: 'unavailable' })
  })
})

describe('SINGZ_BOX_PHONE_PORT', () => {
  it('uses a valid port, keeps an ephemeral port when unset or empty, and warns and falls back otherwise', () => {
    const warnings: string[] = []
    const warn = (message: string): void => { warnings.push(message) }
    expect(parsePhonePort('8765', warn)).toBe(8765)
    expect(parsePhonePort(' 1024 ', warn)).toBe(1024)
    expect(parsePhonePort('65535', warn)).toBe(65535)
    expect(parsePhonePort(undefined, warn)).toBe(0)
    expect(parsePhonePort('', warn)).toBe(0)
    expect(parsePhonePort('  ', warn)).toBe(0)
    expect(warnings).toEqual([])
    for (const bad of ['1023', '65536', '0', '-1', '80', 'abc', '8080abc', '80.5', '0x1F90', '99999999']) {
      expect(parsePhonePort(bad, warn), bad).toBe(0)
    }
    expect(warnings).toHaveLength(10)
  })

  it('negative control: accepting "1023" or "65536" would fail the range assertions above', () => {
    const lax = (raw: string): number => (Number.isInteger(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0)
    expect(lax('1023')).not.toBe(parsePhonePort('1023'))
    expect(lax('65536')).not.toBe(parsePhonePort('65536'))
  })
})

/**
 * Every file in tests/fixtures/box-platform needs a case here. A file added without one fails the coverage test below,
 * so a new golden snapshot or request can never sit in the folder unchecked.
 */
describe('fixture folder coverage', () => {
  const withoutRequestId = (value: Record<string, unknown>): Record<string, unknown> => {
    const copy = clone(value) as { command?: Record<string, unknown> }
    if (copy.command) delete copy.command.requestId
    return copy
  }
  const wireOf = async (name: string, act: (platform: BoxPlatformService) => Promise<unknown>): Promise<Record<string, unknown>> => {
    const host = await fakeHost(() => load('level2-staged.json'))
    await act(new BoxPlatformService({ socketPath: host.path, currentVersion: '0.26.1', session: () => 'none', idleMs: () => 1_800_000 }))
    const last = host.requests.at(-1)
    if (!last) throw new Error(`${name}: nothing was sent`)
    return last
  }
  const answer = (level: number, ok: boolean, code?: string) => async (name: string): Promise<void> => {
    const parsed = parsePlatformAnswer(await load(name), range, context)
    expect(parsed, name).toMatchObject({ ok, level, ...(code ? { code } : {}) })
  }
  const reportRequest = async (name: string): Promise<void> => {
    const fixture = await load(name) as { report: BoxReport }
    expect(await wireOf(name, platform => platform.report(fixture.report))).toEqual(fixture)
  }
  const commandRequest = (act: (platform: BoxPlatformService) => Promise<unknown>) => async (name: string): Promise<void> => {
    const fixture = await load(name)
    expect(withoutRequestId(await wireOf(name, act))).toEqual(withoutRequestId(fixture))
  }
  const cases: Record<string, (name: string) => Promise<void>> = {
    'level1-golden.json': answer(1, true),
    'level1-command-refused.json': answer(1, false, 'platform-error'),
    'level2-available.json': answer(2, true),
    'level2-blocked.json': answer(2, true),
    'level2-checking.json': answer(2, true),
    'level2-confirm-policy.json': answer(2, true),
    'level2-deferred-busy.json': answer(2, true),
    'level2-deferred.json': answer(2, true),
    'level2-error.json': answer(2, true),
    'level2-failure-no-snapshot.json': answer(2, false, 'invalid-request'),
    'level2-failure-not-idle.json': answer(2, false, 'not-idle'),
    'level2-idle.json': answer(2, true),
    'level2-installing.json': answer(2, true),
    'level2-rollback-block.json': answer(2, true),
    'level2-rollback.json': answer(2, true),
    'level2-staged.json': answer(2, true),
    'level2-staging.json': answer(2, true),
    'level2-trial-block.json': answer(2, true),
    'level2-trial.json': answer(2, true),
    'level2-unavailable.json': answer(2, true),
    'request-command-update-install.json': commandRequest(platform => platform.autoInstall('0.27.0', 1_800_000)),
    'request-command-update-postpone.json': commandRequest(platform => platform.command({ type: 'update-postpone', version: '0.27.0', requestId: 'r-2' })),
    'request-report-alive.json': reportRequest,
    'request-report-busy.json': reportRequest,
    'request-report-idle.json': reportRequest,
    'request-report-ready.json': reportRequest,
    'request-snapshot.json': async (name) => {
      expect(await wireOf(name, platform => platform.snapshot())).toEqual(await load(name))
    }
  }

  it('has a parse or wire case for every fixture file and a fixture for every case', async () => {
    const files = (await readdir(fixtures)).filter(name => name.endsWith('.json')).sort()
    expect(files, 'a fixture was added without a case in this test (or a case lost its file)').toEqual(Object.keys(cases).sort())
  })

  it.each(Object.keys(cases))('fixture %s parses or reproduces on the wire', async (name) => {
    await cases[name]!(name)
  })

  it('NC: a file that is not in the case table is reported', async () => {
    const files = ['level2-idle.json', 'level2-new-state.json']
    expect(files.filter(name => !Object.hasOwn(cases, name))).toEqual(['level2-new-state.json'])
  })
})
