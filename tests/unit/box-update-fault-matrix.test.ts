import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BoxIdleTracker, evaluateIdle } from '../../src/main/box/idle'
import type { BoxPlatformService, BoxReport, InstallConfirm, InstallGate } from '../../src/main/box/platform'
import { BoxUpdateAgent, DISPOSE_DRAIN_MS, type BoxUpdateAgentOptions, type PostponeStorage } from '../../src/main/box/update-agent'
import { requestPlatformCommand } from '../../src/renderer/src/box/journeys/platform-command'
import { requestCodeText } from '../../src/renderer/src/box/journeys/update-text'
import {
  ALIVE_INVOKE_MS, createNoticeWitness, installFailureText, noteScreenInput, sendNoticeAction, sendTracked, startHeartbeat, startReadyReports, usableAgentState, watchAgentState
} from '../../src/renderer/src/box/update-client'
import type { BoxAPI, BoxPlatformSnapshot, BoxResult, BoxUpdateAgentState, BoxUpdateInfo } from '../../src/shared/box-contract'

/** Round 8: the failing cells of the fault matrix (F1-F11, F15, F17 and the wire part of F14). */

const policy = { install: 'auto' as const, idleMs: 2000, pausedIdleMs: 10_000, countdownMs: 5000 }
const snapshotOf = (update: Partial<BoxUpdateInfo>): BoxPlatformSnapshot => ({
  contract: 2,
  available: true,
  capabilities: { wifi: false, updates: true, reboot: false, reset: false },
  connectivity: { interfaces: [], internet: 'unknown' },
  network: { state: 'unavailable' },
  update: { state: 'idle', currentVersion: '0.26.1', channel: 'stable', policy, ...update }
})
const A = '0.27.0'
const B = '0.27.1'
const staged = (version = A, extra: Partial<BoxUpdateInfo> = {}): BoxPlatformSnapshot =>
  snapshotOf({ state: 'staged', version, previous: { version: '0.26.0', keepsState: true }, ...extra })
const postponed = (version = A): BoxPlatformSnapshot => staged(version, { deferred: { reason: 'postponed', until: Date.now() + 86_400_000 } })
const installing = (): BoxPlatformSnapshot => snapshotOf({ state: 'installing', version: A })
const trial = (): BoxPlatformSnapshot =>
  snapshotOf({ state: 'trial', currentVersion: A, version: A, trial: { version: A, readyBy: Date.now() + 120_000, ready: false } })

type Call = { at: number } & ({ kind: 'command'; type: string; version?: string } | { kind: 'auto'; version: string } | { kind: 'report'; event: string })

class FakePlatform {
  calls: Call[] = []
  value: BoxPlatformSnapshot = snapshotOf({})
  commandValue: BoxPlatformSnapshot | null = null
  commandFailures: Record<string, string> = {}
  commandDelay = 0
  preflightDelay = 0
  autoStarted = 0
  /** A refusal of the automatic install, as the host sends it: a code and the state it is in. */
  autoRefusal: { code: string; snapshot: BoxPlatformSnapshot } | null = null
  invalidSnapshots = false
  failSnapshots = false
  gate: InstallGate | null = null
  confirm: InstallConfirm | null = null
  configured = (): boolean => true
  level = (): number => 2
  setInstallGate(gate: InstallGate | null): void { this.gate = gate }
  setInstallConfirm(confirm: InstallConfirm | null): void { this.confirm = confirm }
  async snapshot(): Promise<BoxResult<BoxPlatformSnapshot>> {
    if (this.invalidSnapshots) return { ok: false, error: 'schema', code: 'invalid-response' }
    if (this.failSnapshots) return { ok: false, error: 'timed out', code: 'platform-timeout' }
    return { ok: true, value: this.value }
  }
  async command(raw: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    const command = raw as { type: string; version?: string }
    if (command.type === 'update-install' && this.gate) {
      const verdict = this.gate({ source: 'user', version: command.version ?? '' }, this.value)
      if (!verdict.ok) return { ok: false, error: verdict.error, code: verdict.code }
    }
    this.calls.push({ at: Date.now(), kind: 'command', type: command.type, ...(command.version ? { version: command.version } : {}) })
    const code = this.commandFailures[command.type]
    const value = this.commandValue ?? this.value
    if (this.commandDelay > 0) await new Promise(resolve => setTimeout(resolve, this.commandDelay))
    return code ? { ok: false, error: 'refused', code } : { ok: true, value }
  }
  async autoInstall(version: string): Promise<BoxResult<BoxPlatformSnapshot>> {
    this.autoStarted++
    const preflight = this.value
    if (this.preflightDelay > 0) await new Promise(resolve => setTimeout(resolve, this.preflightDelay))
    const decide = (): { ok: false; error: string; code: string } | null => {
      const verdict = this.gate!({ source: 'auto', version }, preflight)
      return verdict.ok ? null : verdict
    }
    const first = decide()
    if (first) return first
    const quiet = await this.confirm!()
    if (quiet !== true) return { ok: false, error: 'not confirmed', code: quiet === false ? 'not-quiet' : 'no-answer' }
    const last = decide()
    if (last) return last
    if (this.autoRefusal) return Object.assign({ ok: false as const, error: 'refused', code: this.autoRefusal.code }, { snapshot: this.autoRefusal.snapshot })
    this.calls.push({ at: Date.now(), kind: 'auto', version })
    return { ok: true, value: installing() }
  }
  async report(report: BoxReport): Promise<BoxResult<BoxPlatformSnapshot>> {
    this.calls.push({ at: Date.now(), kind: 'report', event: report.event })
    return { ok: true, value: this.value }
  }
  commands = (type: string): Call[] => this.calls.filter(call => call.kind === 'command' && call.type === type)
  reports = (event: string): Call[] => this.calls.filter(call => call.kind === 'report' && call.event === event)
  autos = (): string[] => this.calls.flatMap(call => call.kind === 'auto' ? [call.version] : [])
}

type Op = 'read' | 'mkdir' | 'write' | 'rename' | 'remove'
/** The real file system done synchronously (fake timers do not move real I/O), with a hold or a failure on any operation. */
function faultyDisk() {
  const held = new Map<Op, Promise<void>>()
  const counts = new Map<Op, number>()
  const failures = new Map<Op, { times: number; code: string }>()
  const pass = async (op: Op): Promise<void> => {
    counts.set(op, (counts.get(op) ?? 0) + 1)
    const failure = failures.get(op)
    if (failure && failure.times > 0) { failure.times--; throw Object.assign(new Error(`${failure.code}: ${op}`), { code: failure.code }) }
    await held.get(op)
  }
  const storage: PostponeStorage = {
    read: async path => { await pass('read'); return readFileSync(path, 'utf8') },
    mkdir: async path => { await pass('mkdir'); mkdirSync(path, { recursive: true }) },
    write: async (path, data) => {
      // A failed write leaves part of the file behind, as a full disk does.
      writeFileSync(path, data.slice(0, 5))
      await pass('write')
      writeFileSync(path, data)
    },
    rename: async (from, to) => { await pass('rename'); renameSync(from, to) },
    remove: async path => { if (!path.endsWith('.tmp')) await pass('remove'); rmSync(path, { force: true }) },
    list: async dir => readdirSync(dir)
  }
  return {
    storage,
    /** How many times the operation was attempted (failed ones count). */
    count: (op: Op): number => counts.get(op) ?? 0,
    hold(op: Op): () => void {
      let release!: () => void
      held.set(op, new Promise<void>(resolve => { release = resolve }))
      return () => { held.delete(op); release() }
    },
    fail(op: Op, times: number, code = 'ENOSPC'): void { failures.set(op, { times, code }) }
  }
}

const dirs: string[] = []
const agents: BoxUpdateAgent[] = []
let platform: FakePlatform
let disk: ReturnType<typeof faultyDisk>
let pushed: BoxUpdateAgentState[]
const calm = { session: 'none' as const, screen: false, background: false }
const settle = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms) }

type Screen = { ack?: boolean; ackAfterMs?: number; quiet?: () => Promise<boolean> }
async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'box-round8-'))
  dirs.push(dir)
  return dir
}
async function agent(options: Partial<BoxUpdateAgentOptions> & { dir?: string; screen?: Screen; onPush?: (state: BoxUpdateAgentState) => void } = {}) {
  const { dir, screen = {}, onPush, ...rest } = options
  const idle = new BoxIdleTracker(() => Date.now())
  const updates: BoxUpdateAgent = new BoxUpdateAgent({
    platform: platform as unknown as BoxPlatformService, idle, appVersion: '0.26.1', userDataDir: dir ?? await newDir(),
    audioSnapshot: async () => ({ epoch: 'epoch-1', playback: null }), syncPhase: () => 'idle', pairingPending: () => false,
    storage: disk.storage, instance: 'instance-1', now: () => Date.now(), confirmQuiet: screen.quiet ?? (async () => true),
    push: (state) => {
      pushed.push(state)
      onPush?.(state)
      const notice = state.notice
      if (screen.ack !== false && notice?.kind === 'countdown' && !notice.engaged) {
        setTimeout(() => updates.noticeShown(notice.id), screen.ackAfterMs ?? 0)
      }
    },
    ...rest
  })
  agents.push(updates)
  return Object.assign(updates, { idle })
}
type Agent = Awaited<ReturnType<typeof agent>>
/** A started app on a painted screen, as `ready` needs it. */
async function start(updates: Agent): Promise<void> {
  updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
}
/** The screen keeps reporting a calm, untouched TV for `ms`. */
async function quietFor(updates: Agent, ms: number): Promise<void> {
  for (let passed = 0; passed < ms; passed += 1000) { updates.context(calm); await settle(Math.min(1000, ms - passed)) }
  await settle(10)
}
/** Long enough for the idle time, the notice and its countdown. */
const untilInstalled = (updates: Agent): Promise<void> => quietFor(updates, policy.idleMs + policy.countdownMs + 3000)
const seed = (dir: string, text: string): void => writeFileSync(join(dir, 'update-postpone.json'), text)
const pendingFile = (version: string): string => JSON.stringify({ holds: [{ version, until: Date.now() + 86_400_000, pending: true }] })
const holdsOnDisk = (dir: string): Array<{ version: string }> => JSON.parse(readFileSync(join(dir, 'update-postpone.json'), 'utf8')).holds
const notice = (updates: Agent) => updates.state().notice

beforeEach(() => {
  vi.useFakeTimers({ now: 1_766_000_000_000 })
  platform = new FakePlatform()
  disk = faultyDisk()
  pushed = []
})
afterEach(async () => {
  for (const updates of agents.splice(0)) void updates.dispose()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

describe('F1 the postponement read never gates readiness, the heartbeat or a Later', () => {
  it('with the first read held through a whole trial window: ready on time, a heartbeat at least every 10 s, no automatic install', async () => {
    disk.hold('read')
    platform.value = trial()
    let stopBeats: (() => void) | undefined
    let updates!: Agent
    updates = await agent({
      onPush: (state) => {
        if (state.trial && !stopBeats) stopBeats = startHeartbeat({ reportAlive: () => updates.alive() })
      }
    })
    const began = Date.now()
    await start(updates)
    expect(platform.reports('ready')).toHaveLength(1)
    expect(platform.reports('ready')[0]!.at - began).toBeLessThan(500)
    await quietFor(updates, 120_000)
    const beats = platform.reports('alive').map(call => call.at)
    expect(beats.length).toBeGreaterThanOrEqual(12)
    expect(Math.max(...beats.slice(1).map((at, index) => at - beats[index]!))).toBeLessThanOrEqual(10_000)
    stopBeats?.()

    // The trial is over and A is staged: still no read, so still no automatic install — but a person is served.
    platform.value = staged()
    await quietFor(updates, 40_000)
    expect(notice(updates)).toBeNull()
    expect(platform.autos()).toEqual([])
    void updates.command({ type: 'update-postpone', version: A })
    await settle(20)
    expect(platform.commands('update-postpone'), 'Later reaches the host while the read is held').toHaveLength(1)
    expect((await updates.command({ type: 'update-install', version: A })).ok, 'Install now').toBe(true)
    expect(platform.commands('update-install')).toHaveLength(1)
  })
})

describe('F2 a postponement file that cannot be read is not an empty one', () => {
  const variants: Array<[string, (dir: string) => void]> = [
    ['one EIO, with a saved choice behind it', (dir) => { seed(dir, pendingFile(A)); disk.fail('read', 1, 'EIO') }],
    ['EIO every time', (dir) => { seed(dir, pendingFile(A)); disk.fail('read', 10_000, 'EIO') }],
    ['truncated JSON', (dir) => seed(dir, pendingFile(A).slice(0, 25))],
    ['a hold whose deadline is not a number', (dir) => seed(dir, JSON.stringify({ holds: [{ version: A, until: 'soon', pending: true }] }))],
    ['an empty file', (dir) => seed(dir, '')]
  ]
  it.each(variants)('%s: nothing installs by itself, the screen says so, Install now still works', async (_label, broken) => {
    const dir = await newDir()
    broken(dir)
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    await untilInstalled(updates)
    await quietFor(updates, 90_000)
    expect(platform.autos()).toEqual([])
    expect((await updates.command({ type: 'update-install', version: A })).ok).toBe(true)
  })

  it('NC: no file at all is an empty one, and the install goes ahead', async () => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })

  // Round 9 decision 3: unknown ends only through the owner's Try again, a newly staged version or a saved fresh choice.
  it('after one EIO the hold stays unknown by itself; Try again reads the saved hold and delivers it', async () => {
    const dir = await newDir()
    seed(dir, pendingFile(A))
    disk.fail('read', 1, 'EIO')
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    await quietFor(updates, 40_000)
    expect(updates.state().postponeError, 'no automatic re-read').toEqual({ version: A, unreadable: true })
    expect(platform.commands('update-postpone')).toHaveLength(0)
    expect(disk.count('read'), 'one read, and it failed').toBe(1)
    await updates.noticeAction('retry-later')
    await quietFor(updates, 5000)
    expect(disk.count('read'), 'Try again read the file again').toBe(2)
    // The read succeeded and the file holds a pending Later for A, which the host then refuses: the message is that one now.
    expect(updates.state().postponeError).toEqual({ version: A })
    expect(platform.commands('update-postpone').length, 'the choice is sent').toBeGreaterThanOrEqual(1)
    expect(platform.autos()).toEqual([])
    expect(holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: A })])
  })

  // Round 11 R2: Try again on an unreadable file only reads; the way out of a broken file is a Later the person chooses.
  it('an explicit Later on a broken file postpones at the host and clears the warning; the next staged version installs', async () => {
    const dir = await newDir()
    seed(dir, '{')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    platform.commandValue = postponed()
    await updates.noticeAction('later', A)
    platform.value = postponed()
    await settle(1100)
    expect(platform.commands('update-postpone')).toHaveLength(1)
    expect(updates.state().postponeError).toBeNull()
    platform.value = staged(B)
    await quietFor(updates, 40_000)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([B])
  })

  it('Try again after a one-off read error with nothing saved sends nothing: the state is known and the normal rules apply', async () => {
    const dir = await newDir()
    disk.fail('read', 1, 'EIO')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    await updates.noticeAction('retry-later')
    expect(updates.state().postponeError, 'readable now').toBeNull()
    await quietFor(updates, 40_000)
    expect(platform.commands('update-postpone'), 'nobody chose Later').toEqual([])
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })

  it('Try again while a chosen Later is still on its way to the host does not send it twice', async () => {
    const dir = await newDir()
    seed(dir, '{')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    platform.commandValue = postponed()
    platform.commandDelay = 1000
    const chosen = updates.noticeAction('later', A)
    await settle(100)
    expect(updates.state().postponeError, 'the unreadable notice is still up').toEqual({ version: A, unreadable: true })
    const again = updates.noticeAction('retry-later', A)
    await settle(3000)
    await Promise.all([chosen, again])
    expect(platform.commands('update-postpone')).toHaveLength(1)
  })

  it('every state main publishes is one the page takes, with a platform socket and without one', async () => {
    platform.value = staged()
    const updates = await agent({})
    await start(updates)
    platform.configured = () => false
    const bare = await agent({})
    await start(bare)
    expect(pushed.length).toBeGreaterThan(0)
    for (const state of [...pushed, updates.state(), bare.state()]) expect(usableAgentState(state), JSON.stringify(state)).toBe(true)
  })

  it('Try again on a corrupt file, twice, sends nothing and the notice stays', async () => {
    const dir = await newDir()
    seed(dir, '{')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    for (let attempt = 0; attempt < 2; attempt++) {
      await updates.noticeAction('retry-later')
      await quietFor(updates, 40_000)
      expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    }
    expect(platform.commands('update-postpone')).toEqual([])
    expect(platform.autos()).toEqual([])
    expect(disk.count('read'), 'each Try again read it again').toBe(3)
  })

  it('a real staged replacement ends the doubt: the new version installs and the file is written over', async () => {
    const dir = await newDir()
    seed(dir, '{')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    platform.value = staged(B)
    await quietFor(updates, 40_000)
    await untilInstalled(updates)
    expect(updates.state().postponeError).toBeNull()
    expect(platform.autos()).toEqual([B])
  })

  it('a choice that ended while the file was still being read is not brought back by the read', async () => {
    const dir = await newDir()
    seed(dir, pendingFile(A))
    const release = disk.hold('read')
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    platform.commandValue = postponed()
    platform.value = postponed()
    await updates.command({ type: 'update-postpone', version: A })
    release()
    await settle(100)
    expect(updates.state().postponeError).toBeNull()
    await quietFor(updates, 70_000)
    expect(platform.commands('update-postpone'), 'sent once, never revived').toHaveLength(1)
  })
})

describe('F3 a slow or hung disk neither delays a Later nor lets an install through', () => {
  it.each<Op>(['mkdir', 'write', 'rename'])('held %s: the host hears the Later at once; nothing installs until the save lands', async (op) => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    const release = disk.hold(op)
    // Accepted, but the answer does not yet show it: the hold stays, and it is the hold's save that hangs.
    const chosen = updates.command({ type: 'update-postpone', version: A })
    await settle(20)
    expect(platform.commands('update-postpone')).toHaveLength(1)
    expect((await chosen).ok).toBe(true)
    // The host stages another version while the save hangs: nothing may install on an unsaved state.
    platform.value = staged(B)
    await quietFor(updates, 121_000)
    expect(notice(updates)).toBeNull()
    expect(platform.autos()).toEqual([])
    release()
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([B])
  })

  it('held removal: no install of the new version until the old choice is off the disk', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const dir = await newDir()
    const updates = await agent({ dir })
    await start(updates)
    await updates.command({ type: 'update-postpone', version: A })
    const release = disk.hold('remove')
    platform.value = staged(B)
    await quietFor(updates, 121_000)
    expect(platform.autos()).toEqual([])
    release()
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([B])
  })
})

describe('F4 a failed save or removal is tried again until it lands', () => {
  it.each<Op>(['mkdir', 'write', 'rename'])('one failed %s: the file is repaired, no temporary file is left, the restart keeps the hold', async (op) => {
    const dir = await newDir()
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const first = await agent({ dir })
    await start(first)
    disk.fail(op, 1)
    await first.command({ type: 'update-postpone', version: A })
    await settle(1500)
    expect(holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: A, pending: true })])
    expect(readdirSync(dir).filter(name => name.startsWith('update-postpone') && name.endsWith('.tmp'))).toEqual([])
    await first.dispose()
    platform.calls.length = 0
    const second = await agent({ dir })
    await start(second)
    await untilInstalled(second)
    expect(platform.autos()).toEqual([])
  })

  it('one failed removal: it is tried again, and only then does the new version install', async () => {
    const dir = await newDir()
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    await updates.command({ type: 'update-postpone', version: A })
    disk.fail('remove', 1, 'EIO')
    platform.value = staged(B)
    await settle(1100)
    await updates.snapshot(false)
    await settle(10)
    expect(holdsOnDisk(dir), 'the failed removal left the old choice behind').toEqual([expect.objectContaining({ version: A })])
    expect(platform.autos()).toEqual([])
    await untilInstalled(updates)
    expect(readdirSync(dir).filter(name => name.startsWith('update-postpone'))).toEqual([])
    expect(platform.autos()).toEqual([B])
  })

  it('Try again tries the disk at once, without waiting for the next retry', async () => {
    const dir = await newDir()
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    disk.fail('write', 6)
    await updates.command({ type: 'update-postpone', version: A })
    await settle(30_000) // 1 + 2 + 4 + 8 + 16 s: the next own retry is 32 s away
    disk.fail('write', 0)
    await updates.noticeAction('retry-later')
    await settle(10)
    expect(holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: A })])
  })
})

describe('F5 shutdown waits, bounded, for a choice to reach the disk and the host', () => {
  it('a save held at dispose is finished before dispose resolves', async () => {
    const dir = await newDir()
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    const release = disk.hold('write')
    void updates.command({ type: 'update-postpone', version: A })
    await settle(1)
    let done = false
    void updates.dispose().then(() => { done = true })
    await settle(500)
    expect(done, 'dispose waits for the save').toBe(false)
    release()
    await settle(10)
    expect(done).toBe(true)
    expect(holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: A, pending: true })])
  })

  it('a disk that never answers cannot hold dispose past its bound, and the host has the choice by then', async () => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    disk.hold('write')
    platform.commandDelay = 1000
    void updates.command({ type: 'update-postpone', version: A })
    await settle(1)
    let done = false
    void updates.dispose().then(() => { done = true })
    await settle(DISPOSE_DRAIN_MS - 100)
    expect(done).toBe(false)
    await settle(200)
    expect(done).toBe(true)
    expect(platform.commands('update-postpone')).toHaveLength(1)
  })

  it('a Later chosen while the file is still being read is saved before dispose resolves', async () => {
    const dir = await newDir()
    const release = disk.hold('read')
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    await updates.command({ type: 'update-postpone', version: A })
    let done = false
    void updates.dispose().then(() => { done = true })
    await settle(200)
    expect(done).toBe(false)
    release()
    await settle(10)
    expect(done).toBe(true)
    expect(holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: A })])
  })
})

describe('F17 no automatic install while a Later is unconfirmed for any version', () => {
  it('a refused Later for B closes A\'s countdown and nothing installs while B is pending', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'version-mismatch'
    const updates = await agent()
    await start(updates)
    await quietFor(updates, policy.idleMs + 500)
    expect(notice(updates)).toMatchObject({ kind: 'countdown', version: A })
    platform.failSnapshots = true // no further word from the host: nothing has replaced B
    await updates.command({ type: 'update-postpone', version: B })
    await untilInstalled(updates)
    await quietFor(updates, 30_000)
    expect(notice(updates)).toBeNull()
    expect(platform.autos()).toEqual([])
    // The host then shows A still staged: it holds no B, so that choice is over and A gets a new countdown.
    platform.failSnapshots = false
    await quietFor(updates, 40_000)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })
})

describe('F6 a newer host answer withdraws the permission while the install is being decided', () => {
  it.each<[string, () => BoxPlatformSnapshot]>([
    ['the policy is now confirm', () => staged(A, { policy: { ...policy, install: 'confirm' } })],
    ['the version is postponed', () => postponed()],
    ['the version is blocked as failed', () => staged(A, { blocked: { version: A, reason: 'failed-version' } })],
    ['an uncleared error is shown', () => staged(A, { error: { code: 'low-disk', message: 'x', version: A, at: Date.now() } as BoxUpdateInfo['error'] })],
    ['another version is staged', () => staged(B)]
  ])('%s', async (_label, veto) => {
    platform.value = staged()
    platform.preflightDelay = 3000
    const updates = await agent()
    await start(updates)
    await quietFor(updates, policy.idleMs + policy.countdownMs + 200)
    expect(platform.autoStarted).toBe(1)
    platform.value = veto()
    await quietFor(updates, 1100)
    await updates.snapshot(false) // a newer answer, while the older preflight is still on its way
    await quietFor(updates, 2500)
    expect(platform.autos()).toEqual([])
  })

  it('NC: with no newer answer the same slow decision installs', async () => {
    platform.value = staged()
    platform.preflightDelay = 3000
    const updates = await agent()
    await start(updates)
    await quietFor(updates, policy.idleMs + policy.countdownMs + 3800)
    expect(platform.autos()).toEqual([A])
  })
})

describe('F7 an answer that cannot be read does not end the trial', () => {
  it('two minutes of corrupt polls: the trial stays up and the heartbeat keeps its 10 s pace', async () => {
    platform.value = trial()
    let stopBeats: (() => void) | undefined
    const seen: boolean[] = []
    let updates!: Agent
    // The renderer's effect: beat while the state says trial, stop when it does not.
    updates = await agent({
      onPush: (state) => {
        seen.push(state.trial)
        if (state.trial && !stopBeats) stopBeats = startHeartbeat({ reportAlive: () => updates.alive() })
        if (!state.trial && stopBeats) { stopBeats(); stopBeats = undefined }
      }
    })
    await start(updates)
    platform.invalidSnapshots = true
    await quietFor(updates, 121_000)
    expect(seen.slice(seen.indexOf(true))).not.toContain(false)
    const beats = platform.reports('alive').map(call => call.at)
    expect(beats.length).toBeGreaterThanOrEqual(12)
    expect(beats.length, 'no restart on every bad answer').toBeLessThanOrEqual(15)
    stopBeats?.()
  })

  // Round 9 decision 1: ready is sent once and never restated; the heartbeat needs no discovery of the trial.
  it('installing at ready, then every poll fails: ready is sent once, the heartbeat is wanted at once, the new app is not locked', async () => {
    platform.value = installing()
    const updates = await agent({ appVersion: A }) // the new version's app
    await start(updates)
    expect(updates.state().trial).toBe(true)
    expect(updates.state().committed, 'the app that is the version being installed is not the one being replaced').toBeNull()
    platform.failSnapshots = true
    platform.value = trial()
    await quietFor(updates, 30_000)
    expect(platform.reports('ready')).toHaveLength(1)
    expect(updates.state().trial).toBe(true)
  })

  it('the version being replaced never restates ready', async () => {
    platform.value = installing()
    const updates = await agent() // 0.26.1, while 0.27.0 is being installed
    await start(updates)
    platform.failSnapshots = true
    await quietFor(updates, 20_000)
    expect(platform.reports('ready')).toHaveLength(1)
  })

  it('NC: a renderer that is gone is not spoken for', async () => {
    platform.value = installing()
    const updates = await agent({ appVersion: A })
    await start(updates)
    updates.rendererGone()
    platform.failSnapshots = true
    await quietFor(updates, 20_000)
    expect(platform.reports('ready')).toHaveLength(1)
  })
})

const agentState = (patch: Partial<BoxUpdateAgentState>): BoxUpdateAgentState => ({
  seq: 1, trial: false, notice: null, rollbackAttention: null, committed: null, viewRetired: false, postponeError: null,
  manualInstall: { ok: true }, ...patch
})

describe('F8 the screen gets the trial state even when a push is missed or a read is old', () => {
  const rig = (reads: Array<() => Promise<unknown>>) => {
    let push: (state: unknown) => void = () => undefined
    let asked = 0
    const shown: BoxUpdateAgentState[] = []
    const stop = watchAgentState({
      updateAgentState: () => reads[Math.min(asked++, reads.length - 1)]!() as ReturnType<BoxAPI['updateAgentState']>,
      onUpdateAgentState: (callback) => { push = callback as (state: unknown) => void; return () => undefined }
    }, state => shown.push(state))
    return { shown, push: (state: unknown) => push(state), stop }
  }
  const value = (patch: Partial<BoxUpdateAgentState>) => async () => ({ ok: true, value: agentState(patch) })

  it('a first read that comes back after a newer push is dropped', async () => {
    let answer!: (result: unknown) => void
    const r = rig([() => new Promise(resolve => { answer = resolve })])
    r.push(agentState({ seq: 5, trial: true }))
    answer({ ok: true, value: agentState({ seq: 3, trial: false }) })
    await settle(10)
    expect(r.shown.at(-1)).toMatchObject({ trial: true })
    r.stop()
  })

  it.each<[string, () => Promise<unknown>]>([
    ['was rejected', async () => { throw new Error('gone') }],
    ['never settles', () => new Promise(() => undefined)],
    ['answers null', async () => null],
    ['answers a null state', async () => ({ ok: true, value: null })]
  ])('the first read %s and no push arrives: a later read brings the trial', async (_label, broken) => {
    const r = rig([broken, value({ seq: 2, trial: true })])
    await settle(11_000)
    expect(r.shown.at(-1)).toMatchObject({ trial: true })
    r.stop()
  })

  it('a null push is ignored', async () => {
    const r = rig([value({ seq: 2, trial: true })])
    await settle(10)
    expect(() => r.push(null)).not.toThrow()
    expect(r.shown.at(-1)).toMatchObject({ trial: true })
    r.stop()
  })
})

describe('F9 nothing installs without the screen\'s own word', () => {
  it('no acknowledgement that the notice is up: no countdown, however long it waits', async () => {
    platform.value = staged()
    const updates = await agent({ screen: { ack: false } })
    await start(updates)
    await quietFor(updates, 120_000)
    expect(notice(updates)).toMatchObject({ kind: 'countdown' })
    expect(platform.autoStarted).toBe(0)
  })

  it('a slow first paint: the countdown starts when the notice is up, not when it was sent', async () => {
    platform.value = staged()
    const updates = await agent({ screen: { ackAfterMs: 20_000 } })
    await start(updates)
    await quietFor(updates, policy.idleMs + 20_000 + policy.countdownMs - 1000)
    expect(platform.autoStarted).toBe(0)
    await quietFor(updates, 3000)
    expect(platform.autos()).toEqual([A])
  })

  it.each<[string, () => Promise<boolean>]>([
    ['says it was touched', async () => false],
    ['does not answer', () => new Promise<boolean>(() => undefined)],
    ['fails', async () => { throw new Error('gone') }]
  ])('the screen %s at the end of the countdown: nothing is installed', async (_label, quiet) => {
    platform.value = staged()
    const updates = await agent({ screen: { quiet } })
    await start(updates)
    await quietFor(updates, policy.idleMs + policy.countdownMs + 3000)
    expect(platform.autoStarted).toBeGreaterThanOrEqual(1)
    expect(platform.autos()).toEqual([])
  })

  it('a touched screen counts as input: the next countdown waits the whole idle time again', async () => {
    platform.value = staged()
    let asked = 0
    const updates = await agent({ screen: { quiet: async () => ++asked > 1 } })
    await start(updates)
    await quietFor(updates, policy.idleMs + policy.countdownMs + 300)
    expect(updates.idle.idleMs()).toBeLessThan(1000)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })

  it('a cache removal the screen has not reported yet holds the install', async () => {
    platform.value = staged()
    let removing = true
    const updates = await agent({ localBusy: () => removing })
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autoStarted).toBe(0)
    removing = false
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })

  it('the screen\'s witness vouches only for an untouched, unchanged screen showing that very notice', () => {
    const answers: boolean[] = []
    let activity: Parameters<Parameters<typeof createNoticeWitness>[1] extends () => infer T ? (a: T) => void : never>[0] = calm
    const witness = createNoticeWitness({ noticeShown: () => undefined, answerQuietCheck: (_request, quiet) => answers.push(quiet) }, () => activity)
    witness.asked(1, 7) // never painted
    witness.painted(7)
    witness.asked(2, 7)
    witness.asked(3, 8) // another notice
    noteScreenInput() // 10 ms before the end; its report to main may still be on the way
    witness.asked(4, 7)
    witness.painted(9)
    activity = { ...calm, screen: true }
    witness.asked(5, 9)
    expect(answers).toEqual([false, true, false, false, false])
  })
})

describe('F10 a choice made on an old notice does nothing to the new one, and no call waits for ever', () => {
  it.each(['later', 'install-now'] as const)('%s for A arriving after B\'s notice opened leaves B alone', async (action) => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    platform.value = staged(B)
    await quietFor(updates, policy.idleMs + 1500)
    expect(notice(updates)).toMatchObject({ version: B })
    await updates.noticeAction(action, A)
    expect(platform.commands('update-postpone')).toEqual([])
    expect(platform.commands('update-install')).toEqual([])
    expect(notice(updates)).toMatchObject({ version: B })
  })

  it('NC: the same actions with B\'s version act on B', async () => {
    platform.value = staged(B)
    const updates = await agent()
    await start(updates)
    await quietFor(updates, policy.idleMs + 500)
    await updates.noticeAction('later', B)
    expect(platform.commands('update-postpone')).toMatchObject([{ version: B }])
  })

  it('a countdown Later that gets no answer is surfaced and sent again until main answers', async () => {
    let calls = 0
    const settled: boolean[] = []
    const stop = sendNoticeAction({
      updateNoticeAction: () => ++calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve({ ok: true, value: null })
    }, 'later', A, answered => settled.push(answered))
    await settle(20_000)
    expect(calls).toBe(2)
    expect(settled).toEqual([false, true])
    stop()
  })

  it('an unanswered install-now is surfaced and never repeated', async () => {
    let calls = 0
    const settled: boolean[] = []
    const stop = sendNoticeAction({ updateNoticeAction: () => { calls++; return new Promise<never>(() => undefined) } },
      'install-now', A, answered => settled.push(answered))
    await settle(60_000)
    expect(calls).toBe(1)
    expect(settled).toEqual([false])
    stop()
  })

  // Round 9 N2: the screen shows the existing localized failure when Install now did not go through.
  it('Install now that gets no answer, or a refusal, has a localized line to show; an accepted one has none', async () => {
    const shown: Array<string | null> = []
    const run = async (answer: () => Promise<BoxResult<null>>) => {
      const stop = sendNoticeAction({ updateNoticeAction: answer }, 'install-now', A, (answered, failure) => shown.push(installFailureText(answered, failure)))
      await settle(20_000)
      stop()
    }
    await run(() => new Promise<never>(() => undefined))
    await run(async () => ({ ok: false, error: 'busy', code: 'playback-active' }))
    await run(async () => ({ ok: true, value: null }))
    expect(shown).toEqual([requestCodeText('platform-timeout'), requestCodeText('playback-active'), null])
    // The words come from the dictionaries the i18n completeness test already pins in EN, RU and ZH.
    expect(shown[0]).not.toMatch(/platform-timeout/)
  })

  it('an S23 Later that gets no answer returns a failure to show and is sent again until main records it', async () => {
    let calls = 0
    let result: BoxResult<BoxPlatformSnapshot> | undefined
    void requestPlatformCommand({
      platformSnapshot: async () => ({ ok: true, value: staged() }),
      platformCommand: () => ++calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve({ ok: true, value: postponed() })
    }, { type: 'update-postpone', version: A }, () => false, () => undefined).then(value => { result = value })
    await settle(20_000)
    expect(result).toMatchObject({ ok: false, code: 'platform-timeout' })
    expect(calls).toBe(2)
    await settle(60_000)
    expect(calls, 'recorded: no more retries').toBe(2)
  })

  it('an S23 Later that main answered with platform-timeout is not sent again by the screen (main retries it itself)', async () => {
    let calls = 0
    let result: BoxResult<BoxPlatformSnapshot> | undefined
    void requestPlatformCommand({
      platformSnapshot: async () => ({ ok: true, value: staged() }),
      platformCommand: async () => { calls++; return { ok: false, error: 'The updater did not answer in time.', code: 'platform-timeout' } }
    }, { type: 'update-postpone', version: A }, () => false, () => undefined).then(value => { result = value })
    await settle(60_000)
    expect(result).toMatchObject({ ok: false, code: 'platform-timeout' })
    expect(calls, 'main had the choice: one send, no resend').toBe(1)
  })

  it('any other command that gets no answer fails instead of hanging', async () => {
    let result: BoxResult<BoxPlatformSnapshot> | undefined
    void requestPlatformCommand({
      platformSnapshot: async () => ({ ok: true, value: staged(A, { blocked: { version: A, reason: 'failed-version' } }) }),
      platformCommand: () => new Promise<never>(() => undefined)
    }, { type: 'update-retry', version: A }, () => false, () => undefined).then(value => { result = value })
    await settle(20_000)
    expect(result).toMatchObject({ ok: false, code: 'platform-timeout' })
  })
})

describe('F11 the health reports keep going whatever a call returns', () => {
  it('ready: a null answer, then one that never settles, then accepted', async () => {
    let calls = 0
    let accepted = 0
    const answers: Array<() => Promise<unknown>> = [
      async () => null, () => new Promise(() => undefined), async () => { throw new Error('gone') },
      async () => ({ ok: true, value: { accepted: true } })
    ]
    const stop = startReadyReports({ reportReady: () => answers[Math.min(calls++, 3)]!() as ReturnType<BoxAPI['reportReady']> },
      'catalog', () => { accepted++ })
    await settle(60_000)
    expect(calls).toBe(4)
    expect(accepted).toBe(1)
    stop()
  })

  it.each<[string, () => Promise<unknown>]>([
    ['never settles', () => new Promise(() => undefined)],
    ['answers null', async () => null]
  ])('alive: a second beat that %s is retried inside the 20 s limit', async (_label, broken) => {
    let calls = 0
    const accepted: number[] = []
    const stop = startHeartbeat({
      reportAlive: () => {
        if (++calls === 2) return broken() as ReturnType<BoxAPI['reportAlive']>
        accepted.push(Date.now())
        return Promise.resolve({ ok: true as const, value: null })
      }
    })
    await settle(45_000)
    expect(Math.max(...accepted.slice(1).map((at, index) => at - accepted[index]!))).toBeLessThan(20_000)
    expect(ALIVE_INVOKE_MS).toBeLessThan(10_000)
    stop()
  })
})

describe('F15 and F14: a source that cannot be read, or a number that is not one, is busy', () => {
  const sources: Array<[string, Partial<BoxUpdateAgentOptions>]> = [
    ['a sync phase the app does not know', { syncPhase: () => 'resyncing' as never }],
    ['a sync provider that throws', { syncPhase: () => { throw new Error('scheduler gone') } }],
    ['a pairing provider that throws', { pairingPending: () => { throw new Error('phone gone') } }],
    ['a pairing answer that is not yes or no', { pairingPending: () => undefined as never }],
    ['a cache provider that throws', { localBusy: () => { throw new Error('storage gone') } }]
  ]
  it.each(sources)('%s', async (_label, options) => {
    platform.value = staged()
    const updates = await agent(options)
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autoStarted).toBe(0)
  })

  it('a policy or idle time that is not a number is never idle', () => {
    const input = { now: 1_000_000, lastInputAt: 0, context: calm, contextAt: 1_000_000, pairingPending: false }
    expect(evaluateIdle({ ...input, policy }).idle).toBe(true)
    expect(evaluateIdle({ ...input, policy: { ...policy, idleMs: Number.NaN } }).idle).toBe(false)
    expect(evaluateIdle({ ...input, policy: { ...policy, pausedIdleMs: Number.NaN } }).idle).toBe(false)
    expect(evaluateIdle({ ...input, policy, lastInputAt: Number.NaN }).idle).toBe(false)
  })
})

// ---- Round 9 ------------------------------------------------------------------------------------------------------------

describe('round 9 B1 a postponement file that is not exactly valid is an unknown hold, not a recovered one', () => {
  // The records name B while A is staged: a file that is taken at its word for a record that is not exactly valid would
  // leave A free to install, a file that fails closed does not.
  const hold = (extra: Record<string, unknown> = {}) => ({ version: B, until: Date.now() + 86_400_000, pending: true, ...extra })
  const variants: Array<[string, string]> = [
    ['an unknown key on a hold', JSON.stringify({ holds: [hold({ extra: 1 })] })],
    ['an unknown top-level key', JSON.stringify({ holds: [hold()], note: 'x' })],
    ['a version the host parser would refuse', JSON.stringify({ holds: [hold({ version: 'not a version\n' })] })],
    ['an empty version', JSON.stringify({ holds: [hold({ version: '' })] })],
    ['a negative deadline', JSON.stringify({ holds: [hold({ until: -1 })] })],
    ['a fractional deadline', JSON.stringify({ holds: [hold({ until: 1.5 })] })],
    ['a deadline beyond the safe integers', JSON.stringify({ holds: [hold({ until: 2 ** 60 })] })],
    ['the same version twice', JSON.stringify({ holds: [hold(), hold()] })],
    ['pending that is not a boolean', JSON.stringify({ holds: [hold({ pending: 'yes' })] })],
    ['a legacy record with an extra key', JSON.stringify({ version: B, until: Date.now() + 86_400_000, extra: true })],
    ['a list that is not a list', JSON.stringify({ holds: { version: B } })]
  ]
  it.each(variants)('%s: nothing installs by itself, the screen says so, Install now still works', async (_label, text) => {
    const dir = await newDir()
    seed(dir, text)
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    await untilInstalled(updates)
    await quietFor(updates, 90_000)
    expect(platform.autos()).toEqual([])
    expect((await updates.command({ type: 'update-install', version: A })).ok).toBe(true)
  })
  it('NC: the legacy single record and the current shape, exactly valid, are read as holds (no warning, and still no install)', async () => {
    for (const text of [
      JSON.stringify({ version: A, until: Date.now() + 86_400_000 }),
      JSON.stringify({ holds: [hold()] })
    ]) {
      platform = new FakePlatform()
      platform.value = postponed() // the host confirmed the Later this file remembers
      const dir = await newDir()
      seed(dir, text.replaceAll(B, A))
      const updates = await agent({ dir })
      await start(updates)
      await untilInstalled(updates)
      expect(updates.state().postponeError, text).toBeNull()
      expect(platform.autos(), text).toEqual([])
    }
  })
})

describe('round 9 B2 a temporary file left by a cut write means the hold state is unknown', () => {
  const tempName = 'update-postpone.json.4242.tmp'
  it('a leftover temp file next to a valid file: no automatic install, the screen says so', async () => {
    const dir = await newDir()
    seed(dir, JSON.stringify({ holds: [] }))
    writeFileSync(join(dir, tempName), JSON.stringify({ holds: [{ version: A, until: 1, pending: true }] }))
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ dir })
    await start(updates)
    expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([])
  })
  it('the temp file is never parsed: a valid hold inside it changes nothing, only removal after a successful save does', async () => {
    const dir = await newDir()
    writeFileSync(join(dir, tempName), pendingFile(B))
    platform.value = staged()
    const updates = await agent({ dir })
    await start(updates)
    expect(updates.state().postponeError).toEqual({ version: A, unreadable: true })
    platform.commandValue = postponed()
    await updates.noticeAction('later', A) // the person chooses Later: the host confirms and the file is written afresh
    platform.value = postponed()
    await settle(3000)
    expect(updates.state().postponeError).toBeNull()
    expect(readdirSync(dir).filter(name => name.startsWith('update-postpone.json.') && name.endsWith('.tmp')), 'the next successful save removes the stale temp file').toEqual([])
  })
  it('NC: with no temp file and no postponement file the hold state is known and empty', async () => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    expect(updates.state().postponeError).toBeNull()
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })
})

describe('round 9 B3 a refusal that carries the host\'s state is the newest word, learned at once', () => {
  it('invalid-state with "installing" attached: the screen is locked at once, with polls failing there is no other source', async () => {
    platform.value = staged()
    platform.autoRefusal = { code: 'invalid-state', snapshot: installing() }
    const updates = await agent({ screen: { quiet: async () => { platform.failSnapshots = true; return true } } })
    await start(updates)
    await untilInstalled(updates)
    expect(updates.state().committed, 'the refusal\'s snapshot was applied').toBe('installing')
    expect(platform.autos()).toEqual([])
  })
})

describe('round 9 B4 the newest policy decides, not the one the countdown started with', () => {
  it('a policy that raised the idle threshold while the screen was being asked stops the install', async () => {
    let updates!: Agent
    platform.value = staged()
    updates = await agent({
      screen: {
        quiet: async () => {
          // The host's newest word, learned while the install was being decided: the same version, a much longer idle time.
          platform.value = staged(A, { policy: { ...policy, idleMs: 600_000 } })
          await (updates as unknown as { send(fields: { event: 'idle' }): Promise<unknown> }).send({ event: 'idle' })
          return true
        }
      }
    })
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([])
  })
  it('NC: with the same policy the same rig installs', async () => {
    platform.value = staged()
    const updates = await agent({ screen: { quiet: async () => true } })
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })
})

describe('round 9 B5 health: ready once per start, then alive in every phase, no discovery of the trial', () => {
  it('alive is accepted in idle, staged, installing and trial answers alike, and ready is never restated', async () => {
    platform.value = snapshotOf({})
    const updates = await agent()
    await start(updates)
    const phases = [snapshotOf({}), staged(), installing(), trial()]
    for (const phase of phases) {
      platform.value = phase
      await settle(31_000)
      expect(await updates.alive(), phase.update.state).toMatchObject({ ok: true })
    }
    expect(platform.reports('ready')).toHaveLength(1)
    expect(platform.reports('alive')).toHaveLength(phases.length)
  })
  it('a poll that fails across the ready does not stop the heartbeat from being wanted', async () => {
    platform.failSnapshots = true
    platform.value = installing()
    const updates = await agent({ appVersion: A })
    await start(updates)
    expect(updates.state().trial).toBe(true)
    await settle(60_000)
    expect(platform.reports('ready')).toHaveLength(1)
    expect(updates.state().trial).toBe(true)
  })
})

describe('round 9 a countdown opens only when playback is known now', () => {
  it('an audio host that stopped answering gets no notice out of an older answer, and the install never starts', async () => {
    let silent = false
    platform.value = staged()
    const updates = await agent({ audioSnapshot: async () => silent ? new Promise<never>(() => undefined) : { epoch: 'epoch-1', playback: null } })
    await start(updates)
    silent = true // the answer in hand is a moment old, well inside the time after which it counts as unknown
    updates.input()
    for (let passed = 0; passed < policy.idleMs + 6000; passed += 500) { updates.context(calm); await settle(500); expect(notice(updates), `at ${passed} ms`).toBeNull() }
    expect(platform.autos()).toEqual([])
  })
  it('NC: an audio host that answers gets its countdown', async () => {
    platform.value = staged()
    const updates = await agent()
    await start(updates)
    await untilInstalled(updates)
    expect(platform.autos()).toEqual([A])
  })
})

// ---- Round 10 item 2: one committed lock, owned by main, with no age bound while the updater answers ----------------------

describe('the committed lock: stays while the updater says installing or rollback, ends after a minute without a valid answer', () => {
  it('a normal install stays locked throughout, however long it takes, and ends when the host leaves installing', async () => {
    platform.value = installing()
    const updates = await agent()
    await start(updates)
    expect(updates.state().committed).toBe('installing')
    const mark = pushed.length
    for (let minute = 1; minute <= 6; minute++) { await settle(60_000); expect(updates.state().committed, `after ${minute} min`).toBe('installing') }
    // Not even for an instant: no state published in those six minutes let go of the lock.
    expect(pushed.slice(mark).filter(state => state.committed !== 'installing'), 'a published state without the lock').toEqual([])
    platform.value = trial()
    await settle(2000)
    expect(updates.state().committed).toBeNull()
  })

  it('a rollback is locked the same way', async () => {
    platform.value = snapshotOf({ state: 'rollback', currentVersion: '0.26.0', previous: { version: '0.26.0', keepsState: true }, progress: { step: 'restore' } })
    const updates = await agent()
    await start(updates)
    await settle(3 * 60_000)
    expect(updates.state().committed).toBe('rollback')
  })

  it('the updater dies after answering installing: the lock holds for the first minute of silence and ends after it', async () => {
    platform.value = installing()
    const updates = await agent()
    await start(updates)
    expect(updates.state().committed).toBe('installing')
    platform.failSnapshots = true
    await settle(55_000)
    expect(updates.state().committed, 'still inside the minute').toBe('installing')
    await settle(10_000)
    expect(updates.state().committed, 'a minute with no valid answer').toBeNull()
  })

  it('malformed answers are no valid answers: the lock ends a minute after the last good one', async () => {
    platform.value = installing()
    const updates = await agent()
    await start(updates)
    platform.invalidSnapshots = true
    await settle(50_000)
    expect(updates.state().committed).toBe('installing')
    await settle(20_000)
    expect(updates.state().committed).toBeNull()
  })

  it('every valid answer pushes the end out again', async () => {
    platform.value = installing()
    const updates = await agent()
    await start(updates)
    platform.failSnapshots = true
    await settle(50_000)
    platform.failSnapshots = false // the updater answers again, still installing
    await settle(5000)
    platform.failSnapshots = true
    await settle(50_000)
    expect(updates.state().committed, '55 s of silence since the last valid answer').toBe('installing')
  })

  it('the new app, with every poll failing, is never locked', async () => {
    platform.value = installing()
    const updates = await agent({ appVersion: A })
    await start(updates)
    expect(updates.state().committed, 'it is the version being installed').toBeNull()
    platform.failSnapshots = true
    for (let step = 0; step < 4; step++) { await settle(30_000); expect(updates.state().committed).toBeNull() }
  })
})

// ---- Round 10 item 5: nothing is left running or remembered after it has done its job -------------------------------------

describe('cleanup', () => {
  it('a single audio sample does not keep its timeout alive', async () => {
    const updates = await agent()
    const before = vi.getTimerCount()
    await (updates as unknown as { sampleAudio(): Promise<void> }).sampleAudio()
    expect(vi.getTimerCount(), 'the sample added no timer that outlives it').toBe(before)
    await updates.dispose()
  })

  it('the screen forgets the stop function of an action main has answered, and of an install-now once it settled', async () => {
    const stops = new Set<() => void>()
    const answered = { updateNoticeAction: () => Promise.resolve({ ok: true as const, value: null }) }
    sendTracked(stops, answered, 'later', A, () => undefined)
    sendTracked(stops, answered, 'install-now', A, () => undefined)
    expect(stops.size, 'both sent').toBe(2)
    await settle(1000)
    expect(stops.size, 'both answered').toBe(0)
    // A Later that gets no answer keeps its stop while it is still being retried.
    sendTracked(stops, { updateNoticeAction: () => new Promise<never>(() => undefined) }, 'later', A, () => undefined)
    await settle(20_000)
    expect(stops.size).toBe(1)
    for (const stop of stops) stop()
  })
})
