import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as realDelay } from 'node:timers/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** Lets one test hold a file removal open (the removal waits for `gate.rm`); every other test sees the real file system. */
const fsGate = vi.hoisted(() => ({ rm: null as Promise<void> | null }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, rm: async (...args: Parameters<typeof actual.rm>) => { if (fsGate.rm) await fsGate.rm; return actual.rm(...args) } }
})
import { BoxIdleTracker } from '../../src/main/box/idle'
import type { PostponeStorage } from '../../src/main/box/update-agent'
import type { BoxPlatformService, BoxReport, InstallConfirm, InstallGate } from '../../src/main/box/platform'
import { privateAddress } from '../../src/main/box/platform'
import { parsePlatformAnswer } from '../../src/main/box/platform-parse'
import {
  AUTO_RETRY_MS, BoxUpdateAgent, compareVersions, LEASE_RENEW_MS, LEASE_TTL_MS, POLL_FAST_MS, POLL_SLOW_MS, READY_AUDIO_TIMEOUT_MS
} from '../../src/main/box/update-agent'
import { requestPlatformCommand } from '../../src/renderer/src/box/journeys/platform-command'
import { inputSourceFor } from '../../src/renderer/src/box/update-client'
import { intakeKey } from '../../src/renderer/src/box/key-intake'
import { RemoteKeyGate } from '../../src/renderer/src/box/remote'
import type { BoxAPI, BoxPlatformSnapshot, BoxResult, BoxUpdateAgentState, BoxUpdateInfo } from '../../src/shared/box-contract'

const policy = { install: 'auto' as const, idleMs: 2000, pausedIdleMs: 10_000, countdownMs: 5000 }
const snapshotOf = (update: Partial<BoxUpdateInfo>, contract = 2): BoxPlatformSnapshot => ({
  contract,
  available: true,
  capabilities: { wifi: false, updates: true, reboot: false, reset: false },
  connectivity: { interfaces: [], internet: 'unknown' },
  network: { state: 'unavailable' },
  update: { state: 'idle', currentVersion: '0.26.1', channel: 'stable', policy, ...update }
})
const staged = (extra: Partial<BoxUpdateInfo> = {}): BoxPlatformSnapshot =>
  snapshotOf({ state: 'staged', version: '0.27.0', previous: { version: '0.26.0', keepsState: true }, ...extra })
const trial = (): BoxPlatformSnapshot =>
  snapshotOf({ state: 'trial', currentVersion: '0.27.0', version: '0.27.0', trial: { version: '0.27.0', readyBy: Date.now() + 300_000, ready: false } })

type Call = { kind: 'snapshot' } | { kind: 'command'; command: unknown } | { kind: 'auto'; version: string; idleMs: number } | { kind: 'report'; report: BoxReport }

class FakePlatform {
  calls: Call[] = []
  value: BoxPlatformSnapshot = snapshotOf({})
  failSnapshots = false
  failReports = false
  failAuto = false
  readyFailures: string[] = []
  acceptedReady = 0
  commandValue: BoxPlatformSnapshot | null = null
  commandFailures: Record<string, string> = {}
  snapshotDelay = 0
  invalidSnapshots = false
  socket = true
  levelValue: number | null = 2
  /** When set, the answer to a report claims this contract level (a level 1 host answering a level 2 report). */
  reportContract: number | null = null
  commandDelay = 0
  configured = (): boolean => this.socket
  level = (): number | null => this.levelValue
  async snapshot(): Promise<BoxResult<BoxPlatformSnapshot>> {
    this.calls.push({ kind: 'snapshot' })
    if (this.invalidSnapshots) return { ok: false, error: 'Box platform snapshot failed schema validation.', code: 'invalid-response' }
    const value = this.value
    if (this.snapshotDelay > 0) await new Promise(resolve => setTimeout(resolve, this.snapshotDelay))
    return this.failSnapshots ? { ok: false, error: 'timed out', code: 'platform-timeout' } : { ok: true, value }
  }
  gate: InstallGate | null = null
  setInstallGate(gate: InstallGate | null): void { this.gate = gate }
  confirm: InstallConfirm | null = null
  setInstallConfirm(confirm: InstallConfirm | null): void { this.confirm = confirm }
  async command(command: unknown): Promise<BoxResult<BoxPlatformSnapshot>> {
    const typed = command as { type: string; version?: string }
    if (typed.type === 'update-install' && this.gate) {
      const verdict = this.gate({ source: 'user', version: typed.version ?? '' }, this.value)
      if (!verdict.ok) return { ok: false, error: verdict.error, code: verdict.code }
    }
    this.calls.push({ kind: 'command', command })
    // What the host says is decided when the command arrives; only the answer's travel takes `commandDelay`.
    const code = this.commandFailures[(command as { type: string }).type]
    const value = this.commandValue ?? this.value
    if (this.commandDelay > 0) await new Promise(resolve => setTimeout(resolve, this.commandDelay))
    if (code) return { ok: false, error: 'refused', code }
    return { ok: true, value }
  }
  async autoInstall(version: string, idleMs: number): Promise<BoxResult<BoxPlatformSnapshot>> {
    if (this.gate) {
      const verdict = this.gate({ source: 'auto', version }, this.value)
      if (!verdict.ok) return { ok: false, error: verdict.error, code: verdict.code }
      idleMs = verdict.idleMs
    }
    // Like the real service: the screen's final word between the read and the write, then the decision again at the write.
    if (this.confirm) {
      const quiet = await this.confirm()
      if (quiet !== true) return { ok: false, error: 'not confirmed', code: quiet === false ? 'not-quiet' : 'no-answer' }
    }
    if (this.gate) {
      const verdict = this.gate({ source: 'auto', version }, this.value)
      if (!verdict.ok) return { ok: false, error: verdict.error, code: verdict.code }
      idleMs = verdict.idleMs
    }
    this.calls.push({ kind: 'auto', version, idleMs })
    return this.failAuto ? { ok: false, error: 'busy', code: 'not-idle' } : { ok: true, value: snapshotOf({ state: 'installing', version }) }
  }
  async report(report: BoxReport): Promise<BoxResult<BoxPlatformSnapshot>> {
    this.calls.push({ kind: 'report', report })
    if (report.event === 'ready' && this.readyFailures.length > 0) return { ok: false, error: 'refused', code: this.readyFailures.shift() }
    if (this.failReports) return { ok: false, error: 'down', code: 'platform-error' }
    if (report.event === 'ready') this.acceptedReady++
    return { ok: true, value: this.reportContract !== null ? { ...this.value, contract: this.reportContract } : this.value }
  }
  reports = (event?: string): BoxReport[] =>
    this.calls.flatMap(call => call.kind === 'report' && (!event || call.report.event === event) ? [call.report] : [])
  count = (kind: Call['kind']): number => this.calls.filter(call => call.kind === kind).length
}

const dirs: string[] = []
let platform: FakePlatform
let idle: BoxIdleTracker
let pushed: BoxUpdateAgentState[]
let audio = true
let pairing = false
let hostPlayback: { generation: string; state: string; transportState: string } | null = null
let syncPhase: 'off' | 'idle' | 'pending' | 'syncing' | 'retrying' | 'blocked' = 'idle'
/** While set, every audio-host read waits for it (a read that is still outstanding). */
let audioHold: Promise<void> | null = null
/**
 * The real file system, done synchronously: the holds gate the automatic install, and real asynchronous I/O does not move
 * with fake timers. A test can still hold a removal open (`fsGate.rm`).
 */
const disk: PostponeStorage = {
  read: async path => readFileSync(path, 'utf8'),
  mkdir: async path => mkdirSync(path, { recursive: true }),
  write: async (path, data) => writeFileSync(path, data),
  rename: async (from, to) => renameSync(from, to),
  remove: async path => { if (fsGate.rm) await fsGate.rm; rmSync(path, { force: true }) },
  list: async dir => readdirSync(dir)
}
let storage: PostponeStorage = disk
/** The screen's side of the countdown: it says the notice is up, and at the end that nothing touched it. */
let screenAcks = true
let screenQuiet: () => Promise<boolean> = async () => true
/** Acknowledges a countdown notice the way the renderer does, one turn after it is pushed. */
const screen = (updates: () => BoxUpdateAgent) => (state: BoxUpdateAgentState): void => {
  const notice = state.notice
  if (screenAcks && notice?.kind === 'countdown' && !notice.engaged) queueMicrotask(() => updates().noticeShown(notice.id))
}

async function agent(options: { audioReady?: boolean; userData?: string } = {}) {
  const userDataDir = options.userData ?? await mkdtemp(join(tmpdir(), 'box-agent-state-'))
  if (!options.userData) dirs.push(userDataDir)
  const acknowledge = screen(() => updates)
  const updates: BoxUpdateAgent = new BoxUpdateAgent({
    confirmQuiet: () => screenQuiet(),
    storage,
    platform: platform as unknown as BoxPlatformService, idle, appVersion: '0.26.1', userDataDir,
    // `audioReady` is the name the unfixed code reads; `audioSnapshot` is the current one.
    ...({
      audioReady: options.audioReady === false ? undefined : async () => audio,
      audioSnapshot: options.audioReady === false ? undefined : async () => {
        if (audioHold) await audioHold
        if (!audio) throw new Error('audio host is not answering')
        return { epoch: 'epoch-1', playback: hostPlayback }
      },
      syncPhase: () => syncPhase
    } as Record<string, unknown>),
    pairingPending: () => pairing, push: state => { pushed.push(state); acknowledge(state) }, instance: 'instance-1', now: () => Date.now()
  } as ConstructorParameters<typeof BoxUpdateAgent>[0])
  return updates
}
const calm = { session: 'none' as const, screen: false, background: false }
const settle = async (ms = 0): Promise<void> => { await vi.advanceTimersByTimeAsync(ms) }

beforeEach(() => {
  vi.useFakeTimers({ now: 1_766_000_000_000 })
  platform = new FakePlatform()
  idle = new BoxIdleTracker(() => Date.now())
  pushed = []
  audio = true
  pairing = false
  hostPlayback = null
  syncPhase = 'idle'
  audioHold = null
  screenAcks = true
  screenQuiet = async () => true
  storage = disk
})
afterEach(async () => {
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

describe('versions', () => {
  it('orders a.b.c and test builds like interface A.5', () => {
    expect(compareVersions('0.26.1', '0.27.0')).toBe(-1)
    expect(compareVersions('0.27.0', '0.27.0')).toBe(0)
    expect(compareVersions('0.27.0-test3', '0.27.0')).toBe(-1)
    expect(compareVersions('0.27.0-test3', '0.27.0-test10')).toBe(-1)
    expect(compareVersions('0.27', '0.27.0')).toBeNull()
  })
})

describe('H M2 2.5 ready', () => {
  it('is sent once, with the catalog surface, after the audio host answered', async () => {
    const updates = await agent()
    updates.start()
    expect(updates.ready('catalog')).toMatchObject({ ok: true })
    await settle(10)
    expect(platform.reports('ready')).toEqual([{ event: 'ready', surface: 'catalog', audio: true, instance: 'instance-1', version: '0.26.1' }])
    expect(updates.ready('catalog')).toMatchObject({ ok: true })
    await settle(10_000)
    expect(platform.reports('ready')).toHaveLength(1)
    updates.dispose()
  })

  it('waits for the audio host: nothing is sent while it does not answer, then once it does', async () => {
    audio = false
    const updates = await agent()
    updates.ready('setup')
    await settle(6000)
    expect(platform.reports()).toEqual([])
    audio = true
    await settle(2100)
    expect(platform.reports('ready')).toMatchObject([{ surface: 'setup' }])
    updates.dispose()
  })

  it('does not wait for ever on an audio host that never answers: it asks again and sends ready once one does', async () => {
    let calls = 0
    const updates = new BoxUpdateAgent({
      platform: platform as unknown as BoxPlatformService, idle, appVersion: '0.26.1', userDataDir: await mkdtemp(join(tmpdir(), 'box-agent-state-')),
      audioSnapshot: () => (++calls === 1 ? new Promise<never>(() => undefined) : Promise.resolve({ epoch: 'epoch-1', playback: null })),
      pairingPending: () => false, push: () => undefined, instance: 'instance-1', now: () => Date.now()
    })
    updates.ready('catalog')
    await settle(4000)
    expect(platform.reports('ready')).toEqual([])
    await settle(READY_AUDIO_TIMEOUT_MS)
    expect(calls).toBeGreaterThanOrEqual(2)
    expect(platform.reports('ready')).toHaveLength(1)
    updates.dispose()
  })

  it('is never sent without an audio host (Desktop, tests) or without a platform socket', async () => {
    const without = await agent({ audioReady: false })
    expect(without.ready('catalog')).toMatchObject({ ok: false, code: 'unavailable' })
    platform.socket = false
    const noSocket = await agent()
    expect(noSocket.ready('catalog')).toMatchObject({ ok: false, code: 'unavailable' })
    await settle(10_000)
    expect(platform.calls).toEqual([])
    without.dispose(); noSocket.dispose()
  })

  it('retries after a transport failure and keeps retrying a refusal (round 3 B4)', async () => {
    platform.failReports = true
    const updates = await agent()
    updates.ready('catalog')
    await settle(4100)
    expect(platform.reports('ready').length).toBeGreaterThanOrEqual(2)
    platform.failReports = false
    await settle(30_000)
    expect(platform.acceptedReady).toBe(1)
    updates.dispose()
  })
})

describe('H M2 2.5 alive', () => {
  // Round 9 decision 1: `alive` goes out in every phase once the updater accepted `ready` (it counts it only in a trial).
  it('is refused until the updater accepted ready, then numbered from 1 in every phase', async () => {
    const updates = await agent()
    updates.start(); updates.context(calm)
    await settle(10)
    expect(updates.state().trial, 'no heartbeat is wanted before ready was accepted').toBe(false)
    expect(await updates.alive()).toMatchObject({ ok: false })
    expect(platform.reports('alive')).toEqual([])
    updates.ready('catalog')
    await settle(50)
    expect(updates.state().trial).toBe(true)
    expect(await updates.alive()).toMatchObject({ ok: true })
    expect(await updates.alive()).toMatchObject({ ok: true })
    expect(platform.reports('alive').map(report => (report as { seq: number }).seq)).toEqual([1, 2])
    updates.dispose()
  })

  it('still goes out after one failed poll in the middle of a trial, and polling stays fast', async () => {
    platform.value = trial()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(50)
    expect(updates.state().trial).toBe(true)
    platform.failSnapshots = true
    await settle(POLL_FAST_MS + 10)
    expect(updates.state().trial).toBe(true)
    expect(await updates.alive()).toMatchObject({ ok: true })
    const before = platform.count('snapshot')
    await settle(3 * POLL_FAST_MS)
    expect(platform.count('snapshot')).toBeGreaterThan(before + 1)
    updates.dispose()
  })

  it('a good answer without a trial block does not stop it: the updater ignores a beat outside a trial', async () => {
    platform.value = trial()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(50)
    platform.value = snapshotOf({ state: 'idle', currentVersion: '0.27.0' })
    await settle(POLL_FAST_MS + 10)
    expect(updates.state().trial).toBe(true)
    expect(await updates.alive()).toMatchObject({ ok: true })
    updates.dispose()
  })
})

describe('H M2 2.6 busy lease', () => {
  const settled = async () => {
    const updates = await agent()
    updates.start()
    await settle(10)
    return updates
  }

  it('sends busy when a song loads, renews it every 5 minutes and sends idle when it unloads', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'paused' })
    await settle(10)
    expect(platform.reports('busy')).toEqual([{ event: 'busy', reason: 'session', ttlMs: LEASE_TTL_MS, instance: 'instance-1', version: '0.26.1' }])
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    expect(platform.reports('busy')).toHaveLength(1)
    await settle(LEASE_RENEW_MS - 20)
    idle.input()
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    expect(platform.reports('busy')).toHaveLength(2)
    updates.context(calm)
    await settle(10)
    expect(platform.reports('idle')).toHaveLength(1)
    updates.context(calm)
    await settle(10)
    expect(platform.reports('idle')).toHaveLength(1)
    updates.dispose()
  })

  it('a paused session with recent input keeps the lease', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'paused' })
    await settle(10)
    await settle(policy.pausedIdleMs - 2000)
    updates.context({ ...calm, session: 'paused' })
    await settle(10)
    expect(platform.reports('idle')).toEqual([])
    expect(platform.reports('busy')).toHaveLength(1)
    updates.dispose()
  })

  it('after pausedIdleMs of pause with no input it stops holding the Box and sends idle; any input sends busy again', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'paused' })
    await settle(10)
    expect(platform.reports('busy')).toHaveLength(1)
    await settle(policy.pausedIdleMs + 1000)
    updates.context({ ...calm, session: 'paused' })
    await settle(10)
    expect(platform.reports('idle')).toHaveLength(1)
    updates.input()
    await settle(10)
    expect(platform.reports('busy')).toHaveLength(2)
    updates.dispose()
  })

  it('a playing session never lets go, however long without input', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'playing' })
    await settle(policy.pausedIdleMs * 3)
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    expect(platform.reports('idle')).toEqual([])
    updates.dispose()
  })

  it('holds a download lease while only background work runs', async () => {
    const updates = await settled()
    updates.context({ ...calm, background: true })
    await settle(10)
    expect(platform.reports('busy')).toMatchObject([{ reason: 'download' }])
    updates.context(calm)
    await settle(10)
    expect(platform.reports('idle')).toHaveLength(1)
    updates.dispose()
  })

  it('touches nothing on a level 1 host', async () => {
    platform.levelValue = 1
    const updates = await settled()
    updates.context({ ...calm, session: 'playing' })
    await settle(60_000)
    expect(platform.reports()).toEqual([])
    updates.dispose()
  })

  it('touches nothing while the screen has not said what it shows (a hung renderer)', async () => {
    const updates = await settled()
    await settle(60_000)
    expect(platform.reports()).toEqual([])
    updates.dispose()
  })

  it('negative control: the same fixture with a level 2 host and a reported session does send busy', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    expect(platform.reports('busy')).toHaveLength(1)
    updates.dispose()
  })
})

describe('H M2 polling', () => {
  it('does nothing without a platform socket', async () => {
    platform.socket = false
    const updates = await agent()
    updates.start()
    await settle(120_000)
    expect(platform.calls).toEqual([])
    updates.dispose()
  })

  it('reads every 30 s by default, once a second while the System page is watched, and never more than once a second', async () => {
    const updates = await agent()
    updates.start()
    await settle(10)
    expect(platform.count('snapshot')).toBe(1)
    await settle(2 * POLL_SLOW_MS)
    expect(platform.count('snapshot')).toBe(3)
    updates.watch(true)
    const start = platform.count('snapshot')
    // The renderer also reads once a second: the two sources share one gate.
    expect(POLL_FAST_MS).toBe(1000) // the contract: at most once a second
    for (let i = 0; i < 10; i++) {
      void updates.snapshot(false)
      await settle(500)
    }
    const reads = platform.count('snapshot') - start
    expect(reads).toBeGreaterThanOrEqual(4)
    expect(reads).toBeLessThanOrEqual(6)
    updates.watch(false)
    const before = platform.count('snapshot')
    await settle(10_000)
    expect(platform.count('snapshot') - before).toBe(0)
    updates.dispose()
  })

  it('a renderer that went away (reload) takes its watch with it', async () => {
    const updates = await agent()
    updates.start()
    updates.watch(true)
    updates.rendererGone()
    await settle(100)
    const before = platform.count('snapshot')
    await settle(10_000)
    expect(platform.count('snapshot') - before).toBe(0)
    updates.dispose()
  })

  it('background renderer reads are served from the cache for 30 s', async () => {
    const updates = await agent()
    updates.start()
    await settle(10)
    const before = platform.count('snapshot')
    for (let i = 0; i < 5; i++) { await updates.snapshot(true); await settle(2000) }
    expect(platform.count('snapshot')).toBe(before)
    await settle(POLL_SLOW_MS)
    await updates.snapshot(true)
    expect(platform.count('snapshot')).toBeGreaterThan(before)
    updates.dispose()
  })

  it('a failed read does not replace the last good answer', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start()
    await settle(10)
    platform.failSnapshots = true
    await settle(POLL_SLOW_MS + 10)
    const failed = await updates.snapshot(false)
    expect(failed.ok).toBe(false)
    expect(updates.state().trial).toBe(false)
    platform.failSnapshots = false
    // Inside the one-second gate even the failure is reused: no second request.
    const gated = platform.count('snapshot')
    expect((await updates.snapshot(false)).ok).toBe(false)
    expect(platform.count('snapshot')).toBe(gated)
    await settle(POLL_FAST_MS + 10)
    expect((await updates.snapshot(false)).ok).toBe(true)
    updates.dispose()
  })
})

describe('H M2 2.7 notice and automatic install', () => {
  async function ready(update: BoxPlatformSnapshot = staged()) {
    platform.value = update
    const updates = await agent()
    updates.start()
    updates.context(calm)
    updates.ready('catalog')
    await settle(10)
    return updates
  }
  const noticeOf = (updates: BoxUpdateAgent) => updates.state().notice

  it('opens the 60 s notice only when staged, policy auto, idle and the app is ready', async () => {
    const updates = await ready()
    expect(noticeOf(updates)).toBeNull()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)).toMatchObject({ kind: 'countdown', version: '0.27.0', countdownMs: policy.countdownMs })
    updates.dispose()
  })

  it.each([
    ['policy confirm', () => staged({ policy: { ...policy, install: 'confirm' }, deferred: { reason: 'confirm' } })],
    ['a deferred install', () => staged({ deferred: { reason: 'postponed' } })],
    ['a blocked version', () => staged({ blocked: { version: '0.27.0', reason: 'failed-version' } })],
    ['no staged version', () => snapshotOf({ state: 'available', version: '0.27.0' })]
  ])('shows no notice with %s', async (_name, build) => {
    const updates = await ready(build())
    await settle(policy.idleMs + policy.countdownMs + 5000)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  describe('after a rollback (the real wire shape: staged + blocked failed version + rollback block)', () => {
    const fixtureSnapshot = (name: string, patch?: (snapshot: BoxPlatformSnapshot) => void): BoxPlatformSnapshot => {
      const raw = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'box-platform', name), 'utf8')) as unknown
      const answer = parsePlatformAnswer(raw, { min: 1, max: 2 }, { now: 0, privateInterfaces: () => [], privateAddress })
      if (!answer.ok) throw new Error(`${name} did not parse`)
      patch?.(answer.snapshot)
      return answer.snapshot
    }
    /** Longer than idleMs + countdownMs of the fixture (30 min + 60 s), with the screen reporting as a live one does. */
    const quietFor = async (updates: BoxUpdateAgent, ms: number): Promise<void> => {
      for (let elapsed = 0; elapsed < ms; elapsed += 20_000) { await settle(20_000); updates.context(calm) }
      await settle(100)
    }

    it('opens no countdown and sends no update-install, with policy auto and every idle row satisfied', async () => {
      const snapshot = fixtureSnapshot('level2-rollback-block.json')
      expect(snapshot.update.policy).toMatchObject({ install: 'auto', idleMs: 1_800_000, countdownMs: 60_000 })
      const updates = await ready(snapshot)
      await quietFor(updates, snapshot.update.policy!.idleMs + snapshot.update.policy!.countdownMs + 120_000)
      expect(noticeOf(updates)).toBeNull()
      expect(pushed.some(state => state.notice?.kind === 'countdown')).toBe(false)
      expect(platform.count('auto')).toBe(0)
      expect(platform.calls.some(call => call.kind === 'command' && (call.command as { type?: string }).type === 'update-install')).toBe(false)
      // The recovery screen is still asked for: S25 opens once at the next input.
      expect(updates.state().rollbackAttention).toMatchObject({ failedVersion: '0.27.0' })
      updates.dispose()
    })

    it('NC: the same snapshot without the failed-version block opens the countdown and installs after it', async () => {
      const snapshot = fixtureSnapshot('level2-rollback-block.json', s => { delete s.update.blocked })
      const updates = await ready(snapshot)
      await quietFor(updates, snapshot.update.policy!.idleMs + 5_000)
      expect(noticeOf(updates)).toMatchObject({ kind: 'countdown', version: '0.27.0' })
      await quietFor(updates, snapshot.update.policy!.countdownMs + 5_000)
      expect(platform.count('auto')).toBe(1)
      updates.dispose()
    })

    it('a version found by a check that will not be staged (available + blocked) never opens a countdown either', async () => {
      const updates = await ready(fixtureSnapshot('level2-blocked.json'))
      await quietFor(updates, 1_800_000 + 60_000 + 120_000)
      expect(noticeOf(updates)).toBeNull()
      expect(platform.count('auto')).toBe(0)
      updates.dispose()
    })
  })

  it('shows no notice before ready was accepted (NC for the baseline in the first test)', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start()
    updates.context(calm)
    await settle(policy.idleMs + 5000)
    updates.context(calm)
    expect(noticeOf(updates)).toBeNull()
    updates.dispose()
  })

  it.each([
    ['a playing song', { ...calm, session: 'playing' as const }],
    ['a dialog or setup screen', { ...calm, screen: true }],
    ['background work', { ...calm, background: true }]
  ])('shows no notice during %s', async (_name, context) => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(context)
    await settle(policy.countdownMs + 100)
    expect(noticeOf(updates)).toBeNull()
    updates.dispose()
  })

  it('shows no notice while a pairing request waits', async () => {
    pairing = true
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)).toBeNull()
    updates.dispose()
  })

  it('Later sends update-postpone and restarts idle time', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)?.kind).toBe('countdown')
    expect(await updates.noticeAction('later')).toMatchObject({ ok: true })
    expect(platform.calls.filter(call => call.kind === 'command')).toEqual([{ kind: 'command', command: { type: 'update-postpone', version: '0.27.0' } }])
    expect(noticeOf(updates)).toBeNull()
    expect(idle.idleMs()).toBeLessThan(100)
    updates.dispose()
  })

  it('Install now sends update-install as a user action', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    await updates.noticeAction('install-now')
    expect(platform.calls.filter(call => call.kind === 'command')).toEqual([{ kind: 'command', command: { type: 'update-install', version: '0.27.0' } }])
    updates.dispose()
  })

  it('any other input closes the notice, resets idle and sends nothing', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)?.kind).toBe('countdown')
    updates.input()
    await settle(10)
    expect(noticeOf(updates)).toBeNull()
    await settle(policy.countdownMs + 1000)
    expect(platform.count('auto')).toBe(0)
    expect(platform.calls.some(call => call.kind === 'command')).toBe(false)
    updates.dispose()
  })

  it('after the countdown it re-reads the host, re-checks idle and sends update-install with source auto and the measured idle time', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    const snapshotsBefore = platform.count('snapshot')
    for (let i = 0; i < 6; i++) { updates.context(calm); await settle(1000) }
    expect(platform.count('snapshot')).toBeGreaterThan(snapshotsBefore)
    const autos = platform.calls.filter(call => call.kind === 'auto')
    expect(autos).toHaveLength(1)
    expect(autos[0]).toMatchObject({ kind: 'auto', version: '0.27.0' })
    expect((autos[0] as { idleMs: number }).idleMs).toBeGreaterThanOrEqual(policy.idleMs + policy.countdownMs)
    // The host accepted: no second attempt for the same version.
    platform.value = staged()
    await settle(60_000)
    expect(platform.count('auto')).toBe(1)
    updates.dispose()
  })

  it('does not send when the Box stopped being idle during the countdown (a song started)', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    updates.context({ ...calm, session: 'playing' })
    await settle(policy.countdownMs + 2000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('does not send when a pairing request arrives half a second before the countdown ends', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(noticeOf(updates)?.kind).toBe('countdown')
    // Half a second before the end, between two one-second reads: no event reaches the agent.
    await settle(policy.countdownMs - 500)
    pairing = true
    await settle(2000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('does not send when the host changed its mind while the countdown ran (postponed elsewhere)', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    platform.value = staged({ deferred: { reason: 'postponed' } })
    for (let i = 0; i < 7; i++) { updates.context(calm); await settle(1000) }
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('a refused automatic install waits AUTO_RETRY_MS before the next countdown instead of asking again at once', async () => {
    platform.failAuto = true
    const updates = await ready()
    await settle(policy.idleMs + 100)
    for (let i = 0; i < 8; i++) { updates.context(calm); await settle(1000) }
    expect(platform.count('auto')).toBe(1)
    expect(noticeOf(updates)).toBeNull()
    await settle(AUTO_RETRY_MS)
    platform.failAuto = false
    for (let i = 0; i < 8; i++) { updates.context(calm); await settle(1000) }
    expect(platform.count('auto')).toBe(2)
    updates.dispose()
  })

  it('opens no second countdown while the first one fires', async () => {
    const updates = await ready()
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(policy.countdownMs + 50)
    updates.context(calm)
    await settle(2000)
    const notices = pushed.filter(state => state.notice?.kind === 'countdown')
    const endings = new Set(notices.map(state => (state.notice as { endsAt: number }).endsAt))
    expect(endings.size).toBe(1)
    updates.dispose()
  })
})

describe('H M2 2.8 recovery and "Updated to version X"', () => {
  const rolledBack = (acknowledged = false) => snapshotOf({
    state: 'idle', previous: { version: '0.26.0', keepsState: true },
    rollback: { failedVersion: '0.27.0', restoredVersion: '0.26.1', reason: 'heartbeat-lost', at: 1_765_999_000_000, automatic: true, stateRestored: false, acknowledged }
  })

  it('asks for attention to an unacknowledged rollback until it was shown or acknowledged', async () => {
    platform.value = rolledBack()
    const updates = await agent()
    updates.start()
    await settle(10)
    expect(updates.state().rollbackAttention).toMatchObject({ failedVersion: '0.27.0' })
    await updates.noticeAction('rollback-shown')
    expect(updates.state().rollbackAttention).toBeNull()
    updates.dispose()
  })

  it('asks for nothing once acknowledged (NC for the first test)', async () => {
    platform.value = rolledBack(true)
    const updates = await agent()
    updates.start()
    await settle(10)
    expect(updates.state().rollbackAttention).toBeNull()
    updates.dispose()
  })

  it('shows "Updated to version X" once after the version changed, never on first start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
    dirs.push(dir)
    platform.value = snapshotOf({ currentVersion: '0.26.1' })
    const first = await agent({ userData: dir })
    first.start()
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'update-seen.json'), 'utf8'))).toEqual({ version: '0.26.1' })
    }, { timeout: 2000, interval: 10 })
    expect(first.state().notice).toBeNull()
    first.dispose()

    platform.value = snapshotOf({ currentVersion: '0.27.0' })
    const second = await agent({ userData: dir })
    second.start()
    await vi.waitFor(() => expect(second.state().notice).toEqual({ kind: 'updated', version: '0.27.0' }), { timeout: 2000, interval: 10 })
    // Recorded when shown, not when dismissed: a restart before it was dismissed does not show it again.
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'update-seen.json'), 'utf8'))).toEqual({ version: '0.27.0' })
    }, { timeout: 2000, interval: 10 })
    await second.noticeAction('seen')
    expect(second.state().notice).toBeNull()
    second.dispose()

    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'update-seen.json'), 'utf8'))).toEqual({ version: '0.27.0' })
    }, { timeout: 2000, interval: 10 })
    const third = await agent({ userData: dir })
    third.start()
    // The marker check reads a real file: wait until it ran before asserting that it announced nothing.
    await vi.waitFor(() => expect((third as unknown as { seenMarkerChecked: boolean }).seenMarkerChecked).toBe(true), { timeout: 2000, interval: 10 })
    expect(third.state().notice).toBeNull()
    third.dispose()
  })

  it('does not announce during a trial, after a rollback, or on a downgrade', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
    dirs.push(dir)
    await writeFile(join(dir, 'update-seen.json'), '{"version":"0.26.1"}\n')
    platform.value = trial()
    const during = await agent({ userData: dir })
    during.start()
    await settle(50)
    expect(during.state().notice).toBeNull()
    expect((during as unknown as { seenMarkerChecked: boolean }).seenMarkerChecked).toBe(false)
    during.dispose()

    platform.value = snapshotOf({ currentVersion: '0.25.0' })
    const downgrade = await agent({ userData: dir })
    downgrade.start()
    await vi.waitFor(() => expect((downgrade as unknown as { seenMarkerChecked: boolean }).seenMarkerChecked).toBe(true), { timeout: 2000, interval: 10 })
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(join(dir, 'update-seen.json'), 'utf8'))).toEqual({ version: '0.25.0' })
    }, { timeout: 2000, interval: 10 })
    expect(downgrade.state().notice).toBeNull()
    downgrade.dispose()
  })
})

// ---- round 3 (independent review) -------------------------------------------------------------------------------

describe('round 3 B4 ready is retried until the updater accepts it', () => {
  it('a first refusal (app-not-ready), then another (internal), then success: exactly one accepted ready', async () => {
    platform.readyFailures = ['app-not-ready', 'internal']
    const updates = await agent()
    updates.start()
    updates.ready('catalog')
    await settle(120_000)
    expect(platform.reports('ready')).toHaveLength(3)
    expect(platform.acceptedReady).toBe(1)
    await settle(120_000)
    expect(platform.reports('ready')).toHaveLength(3)
    updates.dispose()
  })

  it('does not give up after ten minutes of refusals while the app runs', async () => {
    platform.readyFailures = Array.from({ length: 80 }, () => 'app-not-ready')
    const updates = await agent()
    updates.start()
    updates.ready('catalog')
    await settle(11 * 60_000)
    expect(platform.acceptedReady).toBe(0)
    expect(platform.reports('ready').length).toBeGreaterThan(10)
    platform.readyFailures = []
    await settle(60_000)
    expect(platform.acceptedReady).toBe(1)
    updates.dispose()
  })

  it('backs off: the gap between attempts grows and is capped', async () => {
    platform.readyFailures = Array.from({ length: 80 }, () => 'internal')
    const updates = await agent()
    updates.start()
    updates.ready('catalog')
    const times: number[] = []
    let seen = 0
    for (let i = 0; i < 700; i++) {
      await settle(1000)
      const count = platform.reports('ready').length
      if (count > seen) { times.push(i); seen = count }
    }
    const gaps = times.slice(1).map((time, index) => time - times[index]!)
    expect(gaps[gaps.length - 1]).toBeGreaterThan(gaps[0]!)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(65)
    updates.dispose()
  })

  it('pauses for a known level 1 host and sends once it upgrades', async () => {
    platform.levelValue = 1
    const updates = await agent()
    updates.start()
    updates.ready('catalog')
    await settle(5 * 60_000)
    expect(platform.reports('ready')).toEqual([])
    platform.levelValue = 2
    await settle(90_000)
    expect(platform.acceptedReady).toBe(1)
    updates.dispose()
  })

  it('tells the renderer whether readiness was accepted, so its one-shot flag follows acceptance', async () => {
    platform.readyFailures = ['app-not-ready']
    const updates = await agent()
    updates.start()
    expect(updates.ready('catalog')).toMatchObject({ ok: true, value: { accepted: false } })
    await settle(60_000)
    expect(updates.ready('catalog')).toMatchObject({ ok: true, value: { accepted: true } })
    updates.dispose()
  })
})

describe('round 3 R4 the latest valid reply wins', () => {
  it('a read right after a command is served the command reply, inside the rate limit', async () => {
    platform.value = snapshotOf({ state: 'available', version: '0.27.0' })
    const updates = await agent()
    updates.start()
    await settle(10)
    await updates.snapshot(false)
    platform.commandValue = snapshotOf({ state: 'staging', version: '0.27.0', progress: { step: 'download', doneBytes: 0, totalBytes: 10 } })
    expect((await updates.command({ type: 'update-stage', version: '0.27.0' })).ok).toBe(true)
    const read = await updates.snapshot(false)
    expect(read.ok && read.value.update.state).toBe('staging')
    updates.dispose()
  })

  it('an older read that finishes after a newer command reply cannot overwrite it', async () => {
    platform.value = snapshotOf({ state: 'available', version: '0.27.0' })
    platform.snapshotDelay = 500
    const updates = await agent()
    const slow = updates.snapshot(false)
    await settle(50)
    platform.commandValue = snapshotOf({ state: 'staging', version: '0.27.0', progress: { step: 'download', doneBytes: 1, totalBytes: 10 } })
    await updates.command({ type: 'update-stage', version: '0.27.0' })
    await settle(600)
    await slow
    platform.snapshotDelay = 0
    const read = await updates.snapshot(false)
    expect(read.ok && read.value.update.state).toBe('staging')
    updates.dispose()
  })

  it('NC: with no command in between, a read inside the rate limit returns the earlier read unchanged', async () => {
    platform.value = snapshotOf({ state: 'available', version: '0.27.0' })
    const updates = await agent()
    updates.start()
    await settle(10)
    const first = await updates.snapshot(false)
    platform.value = snapshotOf({ state: 'staging', version: '0.27.0' })
    const second = await updates.snapshot(false)
    expect(first.ok && first.value.update.state).toBe('available')
    expect(second.ok && second.value.update.state).toBe('available')
    updates.dispose()
  })
})

describe('round 3 R5 an invalid reply retires the actionable view', () => {
  it('cancels an open notice and sends no install until a valid answer returns', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start()
    updates.context(calm)
    updates.ready('catalog')
    await settle(10)
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    platform.invalidSnapshots = true
    await settle(2500)
    updates.context(calm)
    expect(updates.state().notice).toBeNull()
    const read = await updates.snapshot(false)
    expect(read).toMatchObject({ ok: false, code: 'invalid-response' })
    await settle(policy.countdownMs + 5000)
    updates.context(calm)
    await settle(10)
    expect(platform.count('auto')).toBe(0)
    platform.invalidSnapshots = false
    await settle(3000)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })

  it('a rejected command reply that is invalid also retires the view', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start()
    await settle(10)
    platform.invalidSnapshots = true
    await settle(3000)
    expect(await updates.snapshot(false)).toMatchObject({ ok: false, code: 'invalid-response' })
    expect(updates.state().viewRetired).toBe(true)
    platform.invalidSnapshots = false
    await settle(3000)
    expect(updates.state().viewRetired).toBe(false)
    updates.dispose()
  })
})

describe('round 3 R2 a rejected Later is not forgotten', () => {
  async function countdownOpen() {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent()
    updates.start()
    updates.context(calm)
    updates.ready('catalog')
    await settle(10)
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    return updates
  }

  it('keeps the version inhibited, shows an error with a retry action, and does not install', async () => {
    const updates = await countdownOpen()
    await updates.noticeAction('later')
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    for (let i = 0; i < 40; i++) { await settle(60_000); updates.context(calm) }
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('retry delivers the postponement and clears the error; the host deferral then takes over', async () => {
    const updates = await countdownOpen()
    await updates.noticeAction('later')
    delete platform.commandFailures['update-postpone']
    platform.value = staged({ deferred: { reason: 'postponed', until: Date.now() + 86_400_000 } })
    expect(await updates.noticeAction('retry-later')).toMatchObject({ ok: true })
    expect(updates.state().postponeError ?? null).toBeNull()
    expect(platform.calls.filter(call => call.kind === 'command' && (call.command as { type: string }).type === 'update-postpone').length).toBeGreaterThanOrEqual(2)
    updates.dispose()
  })

  // Round 6 B2 changed this test on purpose: it used to expect a Later the host never confirmed to lapse after 24 h of local time,
  // which is exactly the loss the review reproduced (the Box installed on its own). A pending choice now stays until the host
  // confirms it or another version is staged; only a confirmed one has the host's day.
  it('survives an app restart, stays past a day while the host has not confirmed it, and has the host\'s day once confirmed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
    dirs.push(dir)
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const first = await agent({ userData: dir })
    first.start(); first.context(calm); first.ready('catalog')
    await settle(10); await settle(policy.idleMs + 100); first.context(calm); await settle(10)
    await first.noticeAction('later')
    first.dispose()
    const second = await agent({ userData: dir })
    second.start(); second.context(calm); second.ready('catalog')
    for (let i = 0; i < 60; i++) { await settle(60_000); second.context(calm) }
    expect(second.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    await settle(24 * 3_600_000)
    second.context(calm)
    await settle(10)
    expect(second.state().notice, 'a day of refusals is not a confirmation').toBeNull()
    expect(platform.count('auto')).toBe(0)
    platform.commandFailures = {} // the host accepts the postponement at last
    await settle(11 * 60_000)
    expect(second.state().postponeError).toBeNull()
    second.context(calm); await settle(10)
    expect(second.state().notice, 'confirmed: the host\'s day has just begun').toBeNull()
    await settle(24 * 3_600_000 + 1000)
    second.context(calm)
    await settle(10)
    expect(second.state().notice).toMatchObject({ kind: 'countdown' })
    second.dispose()
  })

  it('NC: a postpone the host accepts leaves no error and no local inhibition beyond the host deferral', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(10); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    await updates.noticeAction('later')
    expect(updates.state().postponeError ?? null).toBeNull()
    updates.dispose()
  })
})

describe('round 3 B1 playback retained by the audio host after a restart', () => {
  const live = { generation: '7', state: 'running', transportState: 'playing' }

  it('holds the busy lease from the first snapshot and never opens the notice while the host plays, whatever the screen says', async () => {
    hostPlayback = live
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(20)
    expect(platform.reports('busy')).toMatchObject([{ reason: 'session' }])
    await settle(policy.idleMs + policy.countdownMs + 10_000)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('an unreadable audio host is "not idle": no notice, and a manual install is refused', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(20)
    audio = false
    await settle(60_000)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toBeNull()
    expect((await updates.command({ type: 'update-install', version: '0.27.0' })).ok).toBe(false)
    expect(platform.calls.some(call => call.kind === 'command')).toBe(false)
    updates.dispose()
  })

  it('an explicit stop releases the lease, and the notice may open after the idle time', async () => {
    hostPlayback = live
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(20)
    expect(platform.reports('busy')).toHaveLength(1)
    hostPlayback = { generation: '7', state: 'stopped', transportState: 'stopped' }
    await settle(5100) // the audio host is asked every 5 s
    updates.context(calm)
    await settle(10)
    expect(platform.reports('idle').length).toBeGreaterThanOrEqual(1)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })

  it('a paused retained session follows the paused-idle rule: recent input holds it', async () => {
    hostPlayback = { generation: '7', state: 'running', transportState: 'paused' }
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 500)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toBeNull()
    await settle(policy.pausedIdleMs + 1000)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })
})

describe('round 3 B3 Drive sync is part of F.1', () => {
  it('no notice while a sync runs; it opens once the sync ends and the scheduler reports it', async () => {
    syncPhase = 'syncing'
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 2000)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toBeNull()
    syncPhase = 'idle'
    ;(updates as unknown as { syncChanged: () => void }).syncChanged()
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })

  it('a sync that starts during the countdown closes it, and one that ends after the original deadline does not install at once', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    await settle(1000)
    syncPhase = 'syncing'
    ;(updates as unknown as { syncChanged: () => void }).syncChanged()
    await settle(10)
    expect(updates.state().notice).toBeNull()
    await settle(policy.countdownMs + 3000)
    updates.context(calm)
    expect(platform.count('auto')).toBe(0)
    syncPhase = 'idle'
    ;(updates as unknown as { syncChanged: () => void }).syncChanged()
    await settle(10)
    expect(platform.count('auto')).toBe(0)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    await settle(policy.countdownMs + 500)
    expect(platform.count('auto')).toBe(1)
    updates.dispose()
  })

  it('NC: retrying and blocked scheduler phases do not hold the install back', async () => {
    syncPhase = 'retrying'
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 100)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })
})

describe('round 3 R3 the busy lease renews on a monotonic schedule', () => {
  const settled = async () => {
    const updates = await agent()
    updates.start()
    await settle(10)
    return updates
  }

  it('keeps renewing when the wall clock steps back an hour', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    vi.setSystemTime(Date.now() - 3_600_000)
    for (let i = 0; i < 64; i++) { await settle(15_000); updates.context({ ...calm, session: 'playing' }) }
    const busy = platform.reports('busy')
    expect(busy.length).toBeGreaterThanOrEqual(4)
    updates.dispose()
  })

  it('reasserts a needed lease at once after a suspend/resume', async () => {
    const updates = await settled()
    updates.context({ ...calm, session: 'playing' })
    await settle(10)
    const before = platform.reports('busy').length
    ;(updates as unknown as { resumed: () => void }).resumed()
    await settle(50)
    expect(platform.reports('busy').length).toBe(before + 1)
    updates.dispose()
  })
})

describe('round 3 an accepted install that failed before anything stopped (staged + update.error)', () => {
  const failed = (code: string, at = 1_765_999_000_000) => staged({ error: { code, at, version: '0.27.0' }, lastCheck: { at: at - 1000, result: 'update' } })
  it.each(['low-disk', 'snapshot-too-large', 'internal', 'load-failed'])('%s: no countdown and no automatic install while the error names the version; a newer successful check brings the notice back', async (code) => {
    platform.value = failed(code)
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(10)
    for (let i = 0; i < 6; i++) { await settle(policy.idleMs + policy.countdownMs + 1000); updates.context(calm) }
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    // A check newer than the error, and the host no longer reports the error: the ordinary countdown returns.
    platform.value = staged({ lastCheck: { at: 1_766_000_100_000, result: 'update' } })
    let opened = false
    for (let i = 0; i < 40 && !opened; i++) { await settle(1000); updates.context(calm); opened = updates.state().notice?.kind === 'countdown' }
    expect(opened).toBe(true)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })

  it('a newer successful check that still shows the error does clear the hold (the check is the owner of the decision)', async () => {
    platform.value = staged({ error: { code: 'low-disk', at: 1_765_999_000_000, version: '0.27.0' }, lastCheck: { at: 1_766_000_100_000, result: 'update' } })
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 200)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })

  it('NC: an error that names another version does not hold this one', async () => {
    platform.value = staged({ error: { code: 'low-disk', at: 1_765_999_000_000, version: '0.26.9' } })
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(policy.idleMs + 200)
    updates.context(calm)
    await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })

  it('the owner can still install by hand', async () => {
    platform.value = failed('low-disk')
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(20)
    expect((await updates.command({ type: 'update-install', version: '0.27.0' })).ok).toBe(true)
    expect(platform.calls.some(call => call.kind === 'command')).toBe(true)
    updates.dispose()
  })
})

// ---- round 4: the re-review's blockers -------------------------------------------------------------------------------------

/** The countdown is open for `staged()` with the audio host answering "nothing playing". */
async function countdownOpen(updates: BoxUpdateAgent): Promise<void> {
  updates.start(); updates.context(calm); updates.ready('catalog')
  await settle(10); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
  expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
}
const playing = { generation: '1', state: 'running', transportState: 'playing' }
const starting = { generation: '1', state: 'preparing', transportState: 'stopped' }

describe('round 4 B1 an outstanding audio read cannot hide playback at the install', () => {
  const held = async (finish: () => void): Promise<number> => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    // The host starts something while the countdown runs. The read that will say so is outstanding at the deadline.
    let release!: () => void
    audioHold = new Promise<void>((resolve) => { release = resolve })
    await settle(policy.countdownMs - 100)
    await settle(400)
    expect(platform.count('auto'), 'nothing is sent while the read is unresolved').toBe(0)
    finish()
    release()
    await settle(50)
    const sent = platform.count('auto')
    updates.dispose()
    return sent
  }
  it('a pending read that resolves to a playing song: no install', async () => {
    expect(await held(() => { hostPlayback = playing })).toBe(0)
  })
  it('a pending read that resolves to a starting song: no install', async () => {
    expect(await held(() => { hostPlayback = starting })).toBe(0)
  })
  it('a pending read that fails: no install', async () => {
    expect(await held(() => { audio = false })).toBe(0)
  })
  it('control: a pending read that resolves to nothing playing installs once', async () => {
    expect(await held(() => { /* the host stayed idle */ })).toBe(1)
  })
  it('an answer taken before the attempt does not count: a playing host seen only by the fresh read stops the install', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    hostPlayback = playing // the cached answer (nothing playing) is still well inside its 15 s life
    await settle(policy.countdownMs + 200)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  it('a manual install also reads playback fresh first', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    hostPlayback = playing
    const reply = await updates.command({ type: 'update-install', version: '0.27.0' })
    expect(reply.ok).toBe(false)
    expect(platform.calls.some(call => call.kind === 'command')).toBe(false)
    updates.dispose()
  })
})

describe('round 4 B2 moving inside the notice is input', () => {
  it('direction keys without OK keep the prompt but never install by themselves', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(2000)
    updates.input(true) // ArrowRight / Tab / a press inside the notice
    expect(updates.state().notice).toMatchObject({ kind: 'countdown', engaged: true })
    await settle(policy.countdownMs) // well past the original deadline
    expect(platform.count('auto')).toBe(0)
    expect(platform.count('command')).toBe(0)
    updates.dispose()
  })
  it('the prompt goes away by itself after one countdown without input, and counts idle time afresh', async () => {
    // An idle threshold longer than the prompt itself: with the shorter fixture one the idle time can be over again by the moment
    // the prompt closes, and a second evaluation reopens a fresh countdown (the intermittent failure the review saw).
    platform.value = staged({ policy: { ...policy, idleMs: 12_000 } })
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(10); await settle(12_100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.input(true)
    await settle(policy.countdownMs + 100)
    expect(updates.state().notice, 'the prompt was dismissed').toBeNull()
    expect(platform.count('auto'), 'and nothing was installed before the TV is idle again').toBe(0)
    await settle(12_000); updates.context(calm); await settle(10)
    expect(updates.state().notice, 'idle time was counted afresh from the last input').toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })
  it('OK on Install now after moving there is a user install', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    updates.input(true)
    expect((await updates.noticeAction('install-now')).ok).toBe(true)
    expect(platform.calls.filter(call => call.kind === 'command' && (call.command as { type: string }).type === 'update-install')).toHaveLength(1)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  it('Later stays reachable after moving', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    updates.input(true)
    await updates.noticeAction('later')
    expect(platform.calls.some(call => call.kind === 'command' && (call.command as { type: string }).type === 'update-postpone')).toBe(true)
    expect(updates.state().notice).toBeNull()
    updates.dispose()
  })
  it('NC: a plain key (not navigation) closes the notice as before', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    updates.input()
    await settle(10)
    expect(updates.state().notice).toBeNull()
    updates.dispose()
  })
})

describe('round 4 B3 Later is one operation for S23 and the countdown', () => {
  const quietFor = async (updates: BoxUpdateAgent, ms: number): Promise<void> => {
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) { await settle(1000); updates.context(calm) }
  }
  it('S23 Later with an internal refusal still holds the version', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    const reply = await updates.command({ type: 'update-postpone', version: '0.27.0' })
    expect(reply.ok).toBe(false)
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    await quietFor(updates, policy.idleMs + policy.countdownMs + 4000)
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  it('S23 Later takes effect before the host answers: nothing installs while the postpone is still on its way', async () => {
    platform.value = staged()
    platform.commandDelay = 30_000
    const updates = await agent()
    await countdownOpen(updates)
    void updates.command({ type: 'update-postpone', version: '0.27.0' })
    await settle(policy.countdownMs + 2000)
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  it('a countdown Later refused with invalid-state does not forget the version', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'invalid-state'
    const updates = await agent()
    await countdownOpen(updates)
    await updates.noticeAction('later')
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    await quietFor(updates, policy.idleMs + policy.countdownMs + 4000)
    expect(platform.count('auto')).toBe(0)
    expect(updates.state().notice).toBeNull()
    updates.dispose()
  })
  it('an unconfirmed hold does not move with the wall clock', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    vi.setSystemTime(Date.now() + 48 * 3_600_000)
    await quietFor(updates, policy.idleMs + policy.countdownMs + 4000)
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  // Round 8 (F17): while any Later is unconfirmed nothing installs, so this is about a Later the host accepted.
  it('a confirmed Later for another version does not hold this one', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.26.9' })
    await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown', version: '0.27.0' })
    updates.dispose()
  })
  it('only a snapshot with another staged version ends the hold', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'invalid-state'
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    platform.value = snapshotOf({ state: 'staged', version: '0.27.1', previous: { version: '0.26.0', keepsState: true } })
    await settle(31_000)
    await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().postponeError).toBeNull()
    expect(updates.state().notice).toMatchObject({ kind: 'countdown', version: '0.27.1' })
    updates.dispose()
  })
})

describe('round 4 B4 a sync that outlives the account keeps the install away', () => {
  it('a held scheduler run, account disabled mid-run: no notice and no install until the run settles', async () => {
    const { SyncScheduler, effectiveSyncPhase } = await import('../../src/main/sync-scheduler')
    let enabled = true
    let finish!: () => void
    const run = new Promise<{ ok: true; uploaded: number; unchanged: number; projects: number }>((resolve) => {
      finish = () => resolve({ ok: true, uploaded: 0, unchanged: 0, projects: 0 })
    })
    let phaseChanged = (): void => undefined
    const scheduler = new SyncScheduler({
      run: () => run, enabled: () => enabled,
      dirty: { seq: () => 0, isDirty: () => false, count: () => 0, clear: () => undefined, remark: () => undefined },
      lastSync: () => null, now: () => Date.now(),
      timer: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) },
      onStatus: () => phaseChanged(), onProgress: () => undefined
    } as ConstructorParameters<typeof SyncScheduler>[0])
    platform.value = staged()
    const updates = await agent()
    ;(updates as unknown as { options: { syncPhase: () => string } }).options.syncPhase = () => effectiveSyncPhase(scheduler)
    phaseChanged = () => updates.syncChanged()
    updates.start(); updates.context(calm); updates.ready('catalog')
    void scheduler.syncNow()
    await settle(10)
    expect(effectiveSyncPhase(scheduler)).toBe('syncing')
    enabled = false // signed out while the run is still moving files
    expect(scheduler.status().phase).toBe('off')
    expect(effectiveSyncPhase(scheduler), 'the gate still sees the run').toBe('syncing')
    for (let i = 0; i < 12; i++) { await settle(1000); updates.context(calm) }
    expect(updates.state().notice).toBeNull()
    expect(platform.count('auto')).toBe(0)
    finish()
    await settle(50)
    expect(effectiveSyncPhase(scheduler)).toBe('off')
    await settle(policy.idleMs + 200); updates.context(calm); await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })
})

describe('round 4 B5 a level 1 answer is no acknowledgement of a level 2 ready', () => {
  it('unknown-level race: a level 1 reply to the first ready, then level 2: ready is sent again before any install', async () => {
    platform.value = staged()
    platform.reportContract = 1
    platform.levelValue = null
    const updates = await agent()
    updates.start(); updates.context(calm)
    // The first evaluation waits for the saved postponements to be read (real file I/O, which fake timers do not advance).
    await updates.postponeFileSettled()
    updates.ready('catalog')
    await settle(100)
    expect(platform.reports('ready')).toHaveLength(1)
    platform.levelValue = 1 // the service has now learned the host speaks level 1
    await settle(20_000)
    expect(platform.reports('ready'), 'a level 1 host is not sent another ready').toHaveLength(1)
    expect(updates.state().manualInstall).toEqual({ ok: false, code: 'not-ready' })
    // The host is upgraded under the running app.
    platform.reportContract = null
    platform.levelValue = 2
    await settle(READY_LEVEL_WAIT)
    expect(platform.reports('ready').length).toBeGreaterThanOrEqual(2)
    expect(updates.state().manualInstall).toEqual({ ok: true })
    await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    await settle(policy.countdownMs + 100)
    expect(platform.count('auto')).toBe(1)
    const firstAuto = platform.calls.findIndex(call => call.kind === 'auto')
    const lastReady = platform.calls.map((call, index) => call.kind === 'report' && call.report.event === 'ready' ? index : -1).reduce((a, b) => Math.max(a, b), -1)
    expect(lastReady).toBeLessThan(firstAuto)
    updates.dispose()
  })
  it('a known level 1 host never gets a ready and never an install', async () => {
    platform.value = snapshotOf({ state: 'staged', version: '0.27.0' }, 1)
    platform.levelValue = 1
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(60_000)
    expect(platform.reports('ready')).toHaveLength(0)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
})
const READY_LEVEL_WAIT = 6000

// Round 9 decision 1: the heartbeat no longer depends on learning that a trial began, so an `installing` answer to `ready`
// needs neither a restated ready nor a quick poll: the screen is told to beat the moment ready was accepted.
describe('round 4 B6 an early accepted ready still gets a heartbeat inside its window', () => {
  it('installing on the ready reply: the heartbeat is wanted at once, ready is never restated', async () => {
    platform.value = snapshotOf({ state: 'installing', version: '0.27.0', previous: { version: '0.26.0', keepsState: true }, progress: { step: 'start' } })
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    expect(platform.reports('ready')).toHaveLength(1)
    expect(updates.state().trial, 'the screen beats from the moment ready was accepted').toBe(true)
    expect(updates.state().committed).toBe('installing')
    platform.value = trial()
    await settle(30_000)
    expect(platform.reports('ready'), 'never restated').toHaveLength(1)
    expect(updates.state().trial).toBe(true)
    updates.dispose()
  })
  it('a slow timer is rescheduled the moment a reply enters a trial', async () => {
    platform.value = snapshotOf({})
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100) // idle: the next poll is 30 s away
    platform.value = trial()
    // A reply that shows the trial arrives through a command (not a read): only a rescheduled timer can make the next read happen.
    platform.commandValue = trial()
    void updates.command({ type: 'update-check' })
    await settle(100)
    const reads = platform.count('snapshot')
    await settle(2500) // the slow timer would be 30 s away
    expect(platform.count('snapshot'), 'a polling read followed the reply that entered the trial').toBeGreaterThan(reads)
    expect(updates.state().trial).toBe(true)
    updates.dispose()
  })
})

describe('round 4 R-a an accepted install that fails before it stops anything can be asked for again', () => {
  const later = (at: number, extra: Partial<BoxUpdateInfo> = {}): BoxPlatformSnapshot =>
    staged({ error: { code: 'low-disk', at, version: '0.27.0' }, lastCheck: { at: at - 1000, result: 'update' }, ...extra })
  it('auto: accepted, then staged + a new error: held until a newer successful check, then the notice returns', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs + 100)
    expect(platform.count('auto')).toBe(1)
    const at = Date.now() + 10_000
    platform.value = later(at)
    await settle(31_000)
    for (let i = 0; i < 4; i++) { await settle(policy.idleMs + policy.countdownMs + 1000); updates.context(calm) }
    expect(platform.count('auto'), 'held while the error names the version').toBe(1)
    platform.value = staged({ lastCheck: { at: at + 5000, result: 'update' } })
    for (let i = 0; i < 40 && updates.state().notice === null; i++) { await settle(1000); updates.context(calm) }
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    await settle(policy.countdownMs + 200)
    expect(platform.count('auto')).toBe(2)
    updates.dispose()
  })
  it('NC: the error that was already there when the install was accepted does not release the latch', async () => {
    const at = Date.now() - 5000
    platform.value = staged({ error: { code: 'low-disk', at, version: '0.27.0' }, lastCheck: { at: at + 1000, result: 'update' } })
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs + 100)
    expect(platform.count('auto')).toBe(1)
    await settle(31_000)
    for (let i = 0; i < 4; i++) { await settle(policy.idleMs + policy.countdownMs + 1000); updates.context(calm) }
    expect(platform.count('auto')).toBe(1)
    updates.dispose()
  })
})

describe('round 4 R-b a malformed reply keeps the committed lock', () => {
  it('installing, then malformed answers: committed stays; a valid non-committed answer lifts it', async () => {
    platform.value = snapshotOf({ state: 'installing', version: '0.27.0', previous: { version: '0.26.0', keepsState: true }, progress: { step: 'stop' } })
    const updates = await agent()
    updates.start(); updates.context(calm)
    await settle(100)
    expect(updates.state().committed).toBe('installing')
    platform.invalidSnapshots = true
    await settle(2500)
    expect(updates.state().viewRetired).toBe(true)
    expect(updates.state().committed).toBe('installing')
    platform.invalidSnapshots = false
    platform.value = snapshotOf({ state: 'trial', currentVersion: '0.27.0', version: '0.27.0', trial: { version: '0.27.0', readyBy: Date.now() + 300_000, ready: false } })
    await settle(2500)
    expect(updates.state().viewRetired).toBe(false)
    expect(updates.state().committed).toBeNull()
    updates.dispose()
  })
  it('an older success still on its way cannot restore the actions after a malformed answer', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm)
    await settle(100)
    platform.commandDelay = 3000
    const slow = updates.command({ type: 'update-check' }) // started first, answers last
    await settle(500)
    platform.invalidSnapshots = true
    await settle(1200)
    await updates.snapshot(false) // the screen's own read: malformed, and newer than the command that is still on its way
    expect(updates.state().viewRetired).toBe(true)
    await settle(3000)
    await slow
    expect(updates.state().viewRetired, 'the older success is not applied over the newer malformed answer').toBe(true)
    updates.dispose()
  })
})

describe('round 4 R-e what main would accept, mirrored for S23', () => {
  it('not-ready until the updater accepted ready; playback-active while the host plays; ok when calm', async () => {
    platform.value = staged()
    platform.reportContract = 1
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog')
    await settle(100)
    expect(updates.state().manualInstall).toEqual({ ok: false, code: 'not-ready' })
    platform.reportContract = null
    platform.levelValue = 2
    await settle(20_000)
    expect(updates.state().manualInstall).toEqual({ ok: true })
    hostPlayback = playing
    await settle(AUDIO_POLL_WAIT)
    expect(updates.state().manualInstall).toEqual({ ok: false, code: 'playback-active' })
    updates.dispose()
  })
})
const AUDIO_POLL_WAIT = 6000

describe('round 4 R-d a malformed activity report cancels the countdown', () => {
  it('invalidContext closes an open countdown and makes the session unknown until a valid report', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    updates.invalidContext()
    expect(updates.state().notice).toBeNull()
    expect(idle.session()).toBe('unknown')
    await settle(policy.countdownMs + 1000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
})

// ---- round 5: the second re-review ------------------------------------------------------------------------------------------

const postponesSent = (): Array<{ type: string; version?: string; requestId?: string }> =>
  platform.calls.flatMap(call => call.kind === 'command' && (call.command as { type: string }).type === 'update-postpone'
    ? [call.command as { type: string; version?: string; requestId?: string }] : [])
/** After a Later: calm TV, idle time over, and the staged version still there: does a countdown or an install follow? */
async function noInstallFollows(updates: BoxUpdateAgent): Promise<void> {
  await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
  expect(updates.state().notice).toBeNull()
  await settle(policy.countdownMs + 2000); updates.context(calm); await settle(10)
  expect(platform.count('auto')).toBe(0)
}

describe('round 5 B1 S23 Later reaches main before any renderer preflight read', () => {
  const api = (updates: BoxUpdateAgent, read: () => Promise<BoxResult<BoxPlatformSnapshot>>): Pick<BoxAPI, 'platformSnapshot' | 'platformCommand'> => ({
    platformSnapshot: read as BoxAPI['platformSnapshot'],
    platformCommand: ((command: unknown) => updates.command(command)) as BoxAPI['platformCommand']
  })
  it('a preflight read that times out: main still receives the choice and no install follows', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    platform.commandFailures['update-postpone'] = 'internal'
    const reply = await requestPlatformCommand(
      api(updates, async () => ({ ok: false, error: 'timed out', code: 'platform-timeout' })),
      { type: 'update-postpone', version: '0.27.0' }, () => false, () => undefined)
    expect(reply.ok).toBe(false) // the host refused; the choice is held all the same
    expect(postponesSent().length).toBeGreaterThan(0)
    await noInstallFollows(updates)
    updates.dispose()
  })
  it('a preflight read that sees checking: the same', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    platform.commandFailures['update-postpone'] = 'internal'
    await requestPlatformCommand(
      api(updates, async () => ({ ok: true, value: snapshotOf({ state: 'checking' }) })),
      { type: 'update-postpone', version: '0.27.0' }, () => false, () => undefined)
    expect(postponesSent().length).toBeGreaterThan(0)
    await noInstallFollows(updates)
    updates.dispose()
  })
  it('NC: another command still gets its preflight read', async () => {
    platform.value = staged()
    const updates = await agent()
    let reads = 0
    await requestPlatformCommand(
      api(updates, async () => { reads++; return { ok: true, value: staged() } }),
      { type: 'update-check' }, () => false, () => undefined)
    expect(reads).toBe(1)
    updates.dispose()
  })
})

describe('round 5 B2 an unconfirmed Later survives everything but a confirmed postponement or a replacement of the staged version', () => {
  const refuse = (code: string): void => { platform.commandFailures['update-postpone'] = code }
  it('a local loss of the capability (unsupported) does not end it', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    refuse('unsupported')
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    await noInstallFollows(updates)
    updates.dispose()
  })
  it('a snapshot that only offers another version as available (blocked, never staged) does not end it', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    refuse('internal')
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    platform.value = snapshotOf({ state: 'available', version: '0.28.0', blocked: { version: '0.28.0', reason: 'contract-level' } })
    await settle(31_000)
    platform.value = staged() // the old image is staged again
    await settle(31_000)
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    await noInstallFollows(updates)
    updates.dispose()
  })
  it('a second Later for another version does not replace the first, and a malformed one touches nothing', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    refuse('internal')
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    await updates.command({ type: 'update-postpone', version: '0.26.9' })
    await updates.command({ type: 'update-postpone', version: '0.30.0', extra: true }) // malformed: no side effect here
    await updates.command({ type: 'update-postpone', version: 42 })
    expect(updates.state().postponeError, 'the malformed ones left no hold of their own').toEqual({ version: '0.26.9' })
    await noInstallFollows(updates) // the first version is still held
    updates.dispose()
  })
  it('control: the host confirming the postponement, and a really different staged version, still end it', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    refuse('internal')
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    platform.commandFailures = {}
    platform.value = snapshotOf({ state: 'staged', version: '0.27.0', deferred: { reason: 'postponed', until: Date.now() + 3_600_000 }, previous: { version: '0.26.0', keepsState: true } } as Partial<BoxUpdateInfo>)
    await settle(31_000)
    expect(updates.state().postponeError).toBeNull()
    updates.dispose()
  })
  it('the caller\'s own requestId goes out on the first delivery', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.27.0', requestId: 'caller-1' })
    expect(postponesSent()[0]).toMatchObject({ version: '0.27.0', requestId: 'caller-1' })
    updates.dispose()
  })
})

describe('round 5 B3 OK that does nothing is still input', () => {
  it('every key of the notice, OK included, is reported as notice interaction; others are ordinary input', () => {
    for (const key of ['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'Tab']) expect(inputSourceFor(true, key), key).toBe('notice')
    expect(inputSourceFor(true, 'Escape')).toBeUndefined()
    expect(inputSourceFor(false, 'Enter')).toBeUndefined()
  })
  it('an OK repeat the remote gate consumes without a click still stops the automatic install at expiry', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs - 1000)
    const gate = new RemoteKeyGate()
    const repeat = gate.keyDown('Enter', true, false) // a repeat whose first press was never seen
    expect(repeat).toMatchObject({ consumed: true, allowAction: false })
    updates.input(inputSourceFor(true, 'Enter') === 'notice') // what App reports before it looks at the gate
    await settle(policy.countdownMs + 2000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
  it('control: with nothing reported the same countdown does install', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs + 2000)
    expect(platform.count('auto')).toBe(1)
    updates.dispose()
  })
  it('an engaged prompt is closed by ordinary input (F.3), so a later OK cannot send an install', async () => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    updates.input(true)
    expect(updates.state().notice).toMatchObject({ engaged: true })
    updates.input() // Escape-style ordinary input
    await settle(10)
    expect(updates.state().notice).toBeNull()
    await updates.noticeAction('install-now')
    expect(platform.calls.some(call => call.kind === 'command' && (call.command as { type: string }).type === 'update-install')).toBe(false)
    updates.dispose()
  })
})

describe('round 5 R-b the waiting caller gets the newest word, even a failed one', () => {
  it('a slow staged read overtaken by a malformed answer returns the malformed answer', async () => {
    platform.value = staged()
    const updates = await agent()
    platform.snapshotDelay = 2000
    const slow = updates.snapshot(false)
    await settle(100)
    platform.commandFailures['update-check'] = 'invalid-response'
    await updates.command({ type: 'update-check' })
    await settle(2500)
    const reply = await slow
    expect(reply.ok, 'the older success is not handed to the waiting caller').toBe(false)
    expect(updates.state().viewRetired).toBe(true)
    updates.dispose()
  })
})

// ---- round 6: the third re-review -------------------------------------------------------------------------------------------

const DAY = 86_400_000

describe('round 6 B1 a stale delivery reply for A cannot erase the newer Later for B', () => {
  it("the reviewer's sequence ends with B's hold intact and no automatic install of B", async () => {
    platform.value = staged() // A = 0.27.0
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    platform.commandFailures['update-postpone'] = 'internal'
    await updates.command({ type: 'update-postpone', version: '0.27.0' }) // Later A, refused
    // A's retry succeeds on the host, but its reply (staged, postponed A) is slow to come back.
    platform.commandFailures = {}
    platform.commandValue = staged({ deferred: { reason: 'postponed', until: Date.now() + DAY } } as Partial<BoxUpdateInfo>)
    platform.commandDelay = 15_000
    await settle(31_000)
    expect(postponesSent().length).toBeGreaterThanOrEqual(2) // the retry is on its way
    // Meanwhile the host stages B, and newer replies say so.
    platform.value = staged({ version: '0.27.1' })
    platform.commandDelay = 0
    platform.commandValue = null
    await updates.snapshot(false)
    updates.context(calm); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown', version: '0.27.1' })
    // The owner chooses Later for B; the host refuses it.
    platform.commandFailures['update-postpone'] = 'internal'
    await updates.noticeAction('later')
    expect(updates.state().postponeError).toEqual({ version: '0.27.1' })
    // A's old reply arrives now (it was sent about 33 s in and takes 15 s).
    await settle(20_000)
    expect(updates.state().postponeError, "B's hold survived the stale reply").toEqual({ version: '0.27.1' })
    updates.context(calm); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toBeNull()
    await settle(policy.countdownMs + 2000); updates.context(calm); await settle(10)
    expect(platform.calls.filter(call => call.kind === 'auto' && call.version === '0.27.1')).toHaveLength(0)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
})

describe('round 6 B2 a Later the host has not confirmed never expires on the app\'s own clock', () => {
  it('refusals across a day and a millisecond, then the same version staged again: no automatic install', async () => {
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.27.0' })
    for (let elapsed = 0; elapsed < DAY + 1; elapsed += 600_000) { await settle(Math.min(600_000, DAY + 1 - elapsed)); updates.context(calm) }
    platform.value = snapshotOf({ state: 'available', version: '0.28.0', blocked: { version: '0.28.0', reason: 'contract-level' } })
    await settle(31_000)
    platform.value = staged() // staged again
    await settle(31_000)
    updates.context(calm); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toBeNull()
    await settle(policy.countdownMs + 2000); updates.context(calm); await settle(10)
    expect(platform.count('auto')).toBe(0)
    expect(updates.state().postponeError).toEqual({ version: '0.27.0' })
    updates.dispose()
  })
  it('a restart with the wall clock moved forward 48 h keeps the hold, and so does the file the previous round wrote', async () => {
    for (const previousFormat of [false, true]) {
      platform.calls.length = 0
      const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
      dirs.push(dir)
      platform.value = staged()
      if (!previousFormat) {
        platform.commandFailures['update-postpone'] = 'internal'
        const first = await agent({ userData: dir })
        first.start(); first.context(calm); first.ready('catalog'); await settle(100)
        await first.command({ type: 'update-postpone', version: '0.27.0' })
        first.dispose()
      } else {
        platform.commandFailures['update-postpone'] = 'internal'
        await writeFile(join(dir, 'update-postpone.json'), `${JSON.stringify({ holds: [{ version: '0.27.0', until: Date.now() - 1000 }] })}\n`)
      }
      vi.setSystemTime(Date.now() + 2 * DAY)
      const second = await agent({ userData: dir })
      second.start(); second.context(calm); second.ready('catalog'); await settle(100)
      await vi.waitFor(() => expect(second.state().postponeError, `previousFormat=${previousFormat}`).toEqual({ version: '0.27.0' }), { timeout: 3000 })
      second.context(calm); await settle(policy.idleMs + 100); second.context(calm); await settle(10)
      expect(second.state().notice).toBeNull()
      await settle(policy.countdownMs + 2000); second.context(calm); await settle(10)
      expect(platform.count('auto'), `previousFormat=${previousFormat}`).toBe(0)
      second.dispose()
    }
  })
  it('control: once the host confirms it, the choice ends with the host\'s deferral', async () => {
    platform.value = staged()
    const updates = await agent()
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    await updates.command({ type: 'update-postpone', version: '0.27.0' }) // accepted
    expect(updates.state().postponeError).toBeNull()
    platform.value = staged({ deferred: { reason: 'postponed', until: Date.now() + DAY } } as Partial<BoxUpdateInfo>)
    await settle(31_000)
    platform.value = staged() // the host's day is over
    await settle(DAY + 31_000)
    updates.context(calm); await settle(policy.idleMs + 100); updates.context(calm); await settle(10)
    expect(updates.state().notice).toMatchObject({ kind: 'countdown' })
    updates.dispose()
  })
})

describe('round 6 a malformed Later never touches the ticket order or the read cache', () => {
  it('invalid-input at once, no command on the wire, and the next read is still the last valid snapshot', async () => {
    platform.value = staged()
    const updates = await agent()
    const first = await updates.snapshot(false)
    expect(first.ok).toBe(true)
    const reads = platform.count('snapshot')
    const refused = await updates.command({ type: 'update-postpone', version: '0.27.0', extra: true })
    expect(refused).toMatchObject({ ok: false, code: 'invalid-input' })
    expect(platform.count('command')).toBe(0)
    const again = await updates.snapshot(false)
    expect(again.ok).toBe(true)
    expect(platform.count('snapshot'), 'served from the cache, not read again').toBe(reads)
    updates.dispose()
  })
})

describe('round 6 R-b the newest read result wins, even when it is a plain failure', () => {
  it('a newer platform-timeout is not followed by an older success for the waiting caller', async () => {
    platform.value = staged()
    const updates = await agent()
    platform.snapshotDelay = 2000
    const slow = updates.snapshot(false)
    await settle(100)
    platform.commandFailures['update-check'] = 'platform-timeout'
    await updates.command({ type: 'update-check' })
    await settle(2500)
    const reply = await slow
    expect(reply.ok, 'the older success is not handed over').toBe(false)
    expect(reply.ok === false && reply.code).toBe('platform-timeout')
    updates.dispose()
  })
})

describe('round 6 nit: repeat coverage goes through the real classification', () => {
  // The same two steps App's key handler takes: classify and report first, then ask the gate.
  const press = (gate: RemoteKeyGate, key: string, repeat: boolean, enabledTarget: boolean) => {
    const source = inputSourceFor(true, key)
    const result = gate.keyDown(key, repeat, false)
    return { source, result, acted: result.allowAction && enabledTarget }
  }
  it.each([
    ['a consumed OK repeat (the gate allows no action)', () => press(new RemoteKeyGate(), 'Enter', true, true)],
    ['an OK with no enabled target', () => press(new RemoteKeyGate(), ' ', false, false)]
  ])('%s is reported before any early return and stops the automatic install at expiry', async (_name, make) => {
    const pressed = make()
    expect(pressed.acted, 'the press chose nothing').toBe(false)
    expect(pressed.source).toBe('notice')
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs - 1000)
    updates.input(pressed.source === 'notice')
    await settle(policy.countdownMs + 2000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
})

describe('round 7 the postponement file is changed in order', () => {
  const holdsOnDisk = async (dir: string): Promise<Array<{ version: string; pending: boolean }>> =>
    (JSON.parse(await readFile(join(dir, 'update-postpone.json'), 'utf8')) as { holds: Array<{ version: string; pending: boolean }> }).holds
  afterEach(() => { fsGate.rm = null })

  it("a removal for A held open while B is chosen cannot delete B's saved Later; the restart still holds B", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
    dirs.push(dir)
    platform.value = staged() // A = 0.27.0
    platform.commandFailures['update-postpone'] = 'internal'
    const first = await agent({ userData: dir })
    first.start(); first.context(calm); first.ready('catalog'); await settle(100)
    await first.command({ type: 'update-postpone', version: '0.27.0' }) // Later A, refused; saved
    // A's replacement: clearing the last hold starts a removal, and the file system holds it open.
    let release!: () => void
    fsGate.rm = new Promise<void>(resolve => { release = resolve })
    platform.value = staged({ version: '0.27.1' }) // B
    await settle(1100) // past the one-second read cache
    await first.snapshot(false)
    expect(first.state().postponeError).toBeNull()
    // The owner chooses Later for B; its save queues behind the removal. Round 8 (F3): until the removal lands there is no
    // countdown to choose it from, so the choice comes from S23.
    first.context(calm); await settle(policy.idleMs + 100); first.context(calm); await settle(10)
    expect(first.state().notice).toBeNull()
    const chosen = first.command({ type: 'update-postpone', version: '0.27.1' })
    await settle(300)
    await realDelay(150) // real file I/O: without an ordering the save of B is on disk before the removal is let go
    release(); fsGate.rm = null
    await chosen
    await first.postponeFileSettled()
    await realDelay(150) // real file I/O: whatever is still running (an unordered removal) has finished by now
    expect(await holdsOnDisk(dir)).toEqual([expect.objectContaining({ version: '0.27.1', pending: true })])
    first.dispose()
    // Restart: B is staged, the host never postponed anything. The intended idle time and countdown, and a screen that
    // reports more often than a report stays fresh (45 s).
    platform.calls.length = 0
    platform.value = staged({ version: '0.27.1', policy: { install: 'auto', idleMs: 30 * 60_000, pausedIdleMs: 60 * 60_000, countdownMs: 60_000 } })
    const second = await agent({ userData: dir })
    second.start(); second.context(calm); second.ready('catalog'); await settle(100)
    await vi.waitFor(() => expect(second.state().postponeError).toEqual({ version: '0.27.1' }), { timeout: 3000 })
    for (let step = 0; step < 100; step++) { await settle(20_000); second.context(calm) } // past 30 min idle + 60 s countdown
    await settle(10)
    expect(second.state().notice).toBeNull()
    expect(platform.calls.filter(call => call.kind === 'auto' || (call.kind === 'command' && (call.command as { type: string }).type === 'update-install'))).toHaveLength(0)
    second.dispose()
  })

  it('two saves in a row leave the newest map on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'box-agent-state-'))
    dirs.push(dir)
    platform.value = staged()
    platform.commandFailures['update-postpone'] = 'internal'
    const updates = await agent({ userData: dir })
    updates.start(); updates.context(calm); updates.ready('catalog'); await settle(100)
    await Promise.all([
      updates.command({ type: 'update-postpone', version: '0.27.0' }),
      updates.command({ type: 'update-postpone', version: '0.26.9' })
    ])
    await updates.postponeFileSettled()
    expect((await holdsOnDisk(dir)).map(hold => hold.version).sort()).toEqual(['0.26.9', '0.27.0'])
    updates.dispose()
  })
})

describe('round 7 nit: the real key intake reports before it returns early', () => {
  const press = (state: { noticeOpen: boolean; committed: boolean }, key: string) => {
    const reports: Array<'notice' | undefined> = []
    const prevented: string[] = []
    const verdict = intakeKey({ ...state, report: source => { reports.push(source) } },
      { key, preventDefault: () => { prevented.push('default') }, stopPropagation: () => { prevented.push('stop') } })
    return { reports, prevented, verdict }
  }
  it('OK on the notice is reported as notice interaction and goes on to the gate (which may consume it)', () => {
    for (const key of ['Enter', ' ']) {
      expect(press({ noticeOpen: true, committed: false }, key)).toEqual({ reports: ['notice'], prevented: [], verdict: 'continue' })
    }
  })
  it('while the host installs the key is reported first and then consumed', () => {
    expect(press({ noticeOpen: true, committed: true }, 'Enter')).toEqual({ reports: ['notice'], prevented: ['default', 'stop'], verdict: 'blocked' })
    expect(press({ noticeOpen: false, committed: true }, 'Enter')).toEqual({ reports: [undefined], prevented: ['default', 'stop'], verdict: 'blocked' })
  })
  it('another key with the notice open is ordinary input, reported, then consumed', () => {
    expect(press({ noticeOpen: true, committed: false }, 'Escape')).toEqual({ reports: [undefined], prevented: ['default', 'stop'], verdict: 'blocked' })
  })
  it.each([['Enter', true, true], [' ', false, false]] as const)('a consumed repeat or a press with no enabled target (%j) reaches main through this same path, and no install follows', async (key, repeat, enabledTarget) => {
    platform.value = staged()
    const updates = await agent()
    await countdownOpen(updates)
    await settle(policy.countdownMs - 1000)
    const gate = new RemoteKeyGate()
    const seen = press({ noticeOpen: true, committed: false }, key)
    const result = gate.keyDown(key, repeat, false)
    expect(result.allowAction && enabledTarget, 'the press chose nothing').toBe(false)
    for (const source of seen.reports) updates.input(source === 'notice') // what the preload sends to main
    await settle(policy.countdownMs + 2000)
    expect(platform.count('auto')).toBe(0)
    updates.dispose()
  })
})
