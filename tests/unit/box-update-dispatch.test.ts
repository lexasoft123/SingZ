import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BoxIdleTracker } from '../../src/main/box/idle'
import { BoxPlatformService } from '../../src/main/box/platform'
import { BoxUpdateAgent } from '../../src/main/box/update-agent'
import type { BoxUpdateAgentState } from '../../src/shared/box-contract'

/**
 * Round 3 review B2/R1/R3/latch: the real agent, the real idle tracker and the real platform service together against a
 * socket, with real timers. Only the host's answers are scripted. The evidence is the request log of the fake host.
 */
const policy = { install: 'auto', idleMs: 250, pausedIdleMs: 2000, countdownMs: 700 }
const level2 = (update: Record<string, unknown>): Record<string, unknown> => ({
  ok: true, contract: 2,
  snapshot: {
    available: true, capabilities: { wifi: false, updates: true, reboot: false, reset: false },
    connectivity: { interfaces: [], internet: 'unknown' }, network: { state: 'unavailable' },
    update: { currentVersion: '0.26.1', channel: 'stable', policy, state: 'staged', version: '0.27.0', previous: { version: '0.26.0', keepsState: true }, ...update }
  }
})
const staged = (): Record<string, unknown> => level2({})
const installing = (): Record<string, unknown> => level2({ state: 'installing', progress: { step: 'stop' } })

type Rig = {
  path: string
  requests: Array<Record<string, unknown>>
  commands: (type?: string) => Array<Record<string, unknown>>
  /** Called for each snapshot request that arrives while an automatic install is being decided: the platform service's own last read. */
  onInstallRead: (index: number) => unknown | undefined
  answer: (request: Record<string, unknown>) => unknown
  /** True while `platform.autoInstall` is in flight. */
  installing: boolean
  reads: number
  /** Connections that are open and have not sent a byte yet: a client that has connected and is still deciding what to write. */
  silent: () => number
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function host(): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), 'box-dispatch-'))
  const path = join(dir, 'platform.sock')
  const requests: Array<Record<string, unknown>> = []
  const sockets = new Set<Socket>()
  const heard = new WeakSet<Socket>()
  const rig: Rig = {
    path, requests, installing: false, reads: 0, silent: () => [...sockets].filter(socket => !heard.has(socket)).length,
    commands: type => requests.filter(item => item.type === 'command' && (!type || (item.command as { type?: string }).type === type)),
    onInstallRead: () => undefined,
    answer: (request) => request.type === 'command' ? installing() : staged()
  }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    let input = ''
    socket.on('data', (chunk) => {
      heard.add(socket)
      input += chunk
      if (!input.includes('\n')) return
      const request = JSON.parse(input.slice(0, input.indexOf('\n'))) as Record<string, unknown>
      input = ''
      requests.push(request)
      let reply: unknown
      // Every read made while an install is being decided is injected: a poll that lands in between must not hide the race.
      if (request.type === 'snapshot' && rig.installing) reply = rig.onInstallRead(++rig.reads)
      // A promise holds this answer back: something else can reach the host and be answered first.
      // `answer` may hold its reply back too.
      void Promise.resolve(reply).then(value => value ?? rig.answer(request)).then(value => { socket.end(`${JSON.stringify(value)}\n`) })
    })
  })
  await new Promise<void>(resolve => server.listen(path, resolve))
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  return rig
}

const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const calm = { session: 'none' as const, screen: false, background: false }
// Legacy and current names of the audio option, so one test file runs on both; unknown keys are ignored.
const audioOptions = (read?: () => Promise<unknown>): Record<string, unknown> => ({
  audioReady: async () => true,
  audioSnapshot: read ?? (async () => ({ epoch: 'epoch-1', playback: null }))
})

async function rig(options: { epochOffset?: () => number; audioSnapshot?: () => Promise<unknown>; quiet?: () => Promise<boolean>; idleMs?: () => number } = {}) {
  const rigHost = await host()
  const idle = new BoxIdleTracker()
  const pairing = { pending: false }
  const states: BoxUpdateAgentState[] = []
  const dir = await mkdtemp(join(tmpdir(), 'box-dispatch-state-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const platform = new BoxPlatformService({
    socketPath: rigHost.path, currentVersion: '0.26.1', session: () => idle.session(), idleMs: () => idle.idleMs()
  })
  if (options.idleMs) idle.idleMs = options.idleMs
  const epoch = options.epochOffset
  const updates = new BoxUpdateAgent({
    platform, idle, appVersion: '0.26.1', userDataDir: dir, pairingPending: () => pairing.pending,
    // The screen's side of the countdown, as the renderer does it: the notice is up, and nothing touched it.
    confirmQuiet: options.quiet ?? (async () => true),
    push: state => {
      states.push(state)
      const notice = state.notice
      if (notice?.kind === 'countdown' && !notice.engaged) queueMicrotask(() => updates.noticeShown(notice.id))
    }, instance: 'instance-1',
    ...(epoch ? { now: () => Date.now() + epoch() } : {}),
    ...audioOptions(options.audioSnapshot)
  } as ConstructorParameters<typeof BoxUpdateAgent>[0])
  cleanups.push(() => updates.dispose())
  // The platform service's automatic install is observable from outside: the read it makes is the last one before the write.
  const originalAuto = platform.autoInstall.bind(platform)
  platform.autoInstall = async (version: string, idleMs?: number) => {
    rigHost.installing = true
    try { return await originalAuto(version, idleMs) } finally { rigHost.installing = false }
  }
  const screen = setInterval(() => updates.context(calm), 80)
  cleanups.push(() => clearInterval(screen))
  updates.start()
  updates.ready('catalog')
  const countdown = (): BoxUpdateAgentState['notice'] => [...states].reverse().find(state => state.notice !== undefined)?.notice ?? null
  const untilCountdown = async (): Promise<void> => {
    const stopAt = Date.now() + 8000
    for (;;) {
      const notice = updates.state().notice
      if (notice?.kind === 'countdown') return
      if (Date.now() > stopAt) throw new Error(`no countdown notice opened (${rigHost.requests.length} requests)`)
      await wait(40)
    }
  }
  return { host: rigHost, idle, pairing, updates, states, platform, untilCountdown, countdown, stopScreen: () => clearInterval(screen) }
}

/** The injected condition holds for every read made while the install is in flight, so the service's own last read always sees it. */
const READ = (index: number): boolean => index >= 1

describe('B2 the last host read owns the whole decision', () => {
  it('a key pressed while the last read is in flight stops the install', async () => {
    const r = await rig()
    r.host.onInstallRead = (index) => { if (READ(index)) r.updates.input(); return undefined }
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toEqual([])
    expect(r.host.reads).toBeGreaterThanOrEqual(1)
  })

  it('a pairing request that arrives while the last read is in flight stops the install', async () => {
    const r = await rig()
    r.host.onInstallRead = (index) => { if (READ(index)) r.pairing.pending = true; return undefined }
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toEqual([])
  })

  it('Later during the last read cancels the install and still reaches the host as a postpone', async () => {
    const r = await rig()
    r.host.onInstallRead = (index) => { if (READ(index)) void r.updates.noticeAction('later'); return undefined }
    await r.untilCountdown()
    await wait(policy.countdownMs + 1200)
    expect(r.host.commands('update-install')).toEqual([])
    expect(r.host.commands('update-postpone')).toHaveLength(1)
  })

  it('a host reply in the last read that is already deferred stops the install', async () => {
    const r = await rig()
    r.host.onInstallRead = (index) => READ(index) ? level2({ deferred: { reason: 'postponed', until: Date.now() + 86_400_000 } }) : undefined
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toEqual([])
  })

  it('NC: with nothing injected the same rig does install, once, as source auto', async () => {
    const r = await rig()
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    const installs = r.host.commands('update-install')
    expect(installs).toHaveLength(1)
    expect((installs[0]!.command as { source?: string }).source).toBe('auto')
  })
})

describe('R3 clocks and renderer loss', () => {
  it('a wall-clock jump forward does not shorten the visible countdown', async () => {
    let offset = 0
    const r = await rig({ epochOffset: () => offset })
    await r.untilCountdown()
    await wait(150)
    offset += 30_000 // the epoch clock steps forward past the whole countdown
    await wait(250)
    expect(r.host.commands('update-install')).toEqual([])
    await wait(policy.countdownMs + 600)
    expect(r.host.commands('update-install')).toHaveLength(1)
  })

  it('losing the renderer cancels the notice at once and the install does not follow', async () => {
    const r = await rig()
    await r.untilCountdown()
    await wait(200)
    r.stopScreen() // the screen is gone: it reports nothing more
    r.updates.rendererGone()
    expect(r.updates.state().notice).toBeNull()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toEqual([])
  })
})

describe('R1 and the accepted-install latch', () => {
  it('a manual install is refused until readiness was accepted', async () => {
    const rigHost = await host()
    const idle = new BoxIdleTracker()
    const dir = await mkdtemp(join(tmpdir(), 'box-dispatch-state-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const platform = new BoxPlatformService({ socketPath: rigHost.path, currentVersion: '0.26.1', session: () => idle.session(), idleMs: () => idle.idleMs() })
    const updates = new BoxUpdateAgent({ platform, idle, appVersion: '0.26.1', userDataDir: dir, pairingPending: () => false, push: () => undefined, instance: 'i', ...audioOptions() } as ConstructorParameters<typeof BoxUpdateAgent>[0])
    cleanups.push(() => updates.dispose())
    updates.context(calm)
    const result = await updates.command({ type: 'update-install', version: '0.27.0' })
    expect(result.ok).toBe(false)
    expect(rigHost.commands('update-install')).toEqual([])
  })

  it('a manual install is refused while a song is paused with recent input, and goes out once nothing is loaded', async () => {
    const r = await rig()
    await wait(400) // ready accepted
    // The rig's own timer restates a calm screen every 80 ms; a manual install now reads playback first (an await), so the
    // paused context under test must not be overwritten while it does.
    r.stopScreen()
    r.updates.context({ session: 'paused', screen: false, background: false })
    r.updates.input()
    const refused = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(refused.ok).toBe(false)
    expect(r.host.commands('update-install')).toEqual([])
    r.updates.context(calm)
    const accepted = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(accepted.ok).toBe(true)
    expect(r.host.commands('update-install')).toHaveLength(1)
    expect((r.host.commands('update-install')[0]!.command as { source?: string }).source).toBe('user')
  })

  it('an accepted install of a version is never repeated, by either path, even if the host still says staged', async () => {
    const r = await rig()
    await wait(400)
    r.host.answer = (request) => request.type === 'command' ? staged() : staged() // a host that accepts and stays staged
    r.updates.context(calm)
    expect((await r.updates.command({ type: 'update-install', version: '0.27.0' })).ok).toBe(true)
    await r.untilCountdown().catch(() => undefined)
    await wait(policy.countdownMs + 1500)
    r.updates.context(calm)
    const second = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(second.ok).toBe(false)
    expect(r.host.commands('update-install')).toHaveLength(1)
  })
})

describe('round 4 B1 a read of the audio host that starts during the last host read supersedes the answer in hand', () => {
  it('no install is written while a newer audio read is still outstanding', async () => {
    let slow = false
    const r = await rig({ audioSnapshot: async () => { if (slow) await wait(600); return { epoch: 'epoch-1', playback: null } } })
    const refresh = (r.updates as unknown as { refreshAudio: () => Promise<void> }).refreshAudio.bind(r.updates)
    r.host.onInstallRead = (index) => { if (READ(index)) { slow = true; void refresh() } return undefined }
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toEqual([])
    expect(r.host.reads).toBeGreaterThanOrEqual(1)
  })
  it('control: with no newer read the same install is written', async () => {
    const r = await rig()
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toHaveLength(1)
  })
})

describe('round 4 R-a an accepted install that failed before it stopped anything can be installed by hand', () => {
  it('accepted, then staged + a new update.error: the owner\'s Install goes on the wire again', async () => {
    const r = await rig()
    let failedAt: number | null = null
    r.host.answer = (request) => {
      if (request.type === 'command') return installing()
      return failedAt === null ? staged() : level2({ error: { code: 'low-disk', at: failedAt, version: '0.27.0' } })
    }
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(r.host.commands('update-install')).toHaveLength(1)
    // Before the failure shows, a second request is refused as already handed over.
    const refused = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(refused.ok === false && refused.code).toBe('already-requested')
    failedAt = Date.now()
    await r.updates.snapshot(false)
    await wait(1100)
    await r.updates.snapshot(false)
    const manual = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(manual.ok).toBe(true)
    expect(r.host.commands('update-install')).toHaveLength(2)
  })
  it('NC: the error already shown when the install was accepted does not release the latch', async () => {
    const r = await rig()
    const at = Date.now() - 100_000
    r.host.answer = (request) => request.type === 'command' ? level2({ error: { code: 'low-disk', at, version: '0.27.0' } }) : level2({ error: { code: 'low-disk', at, version: '0.27.0' }, lastCheck: { at: at + 1000, result: 'update' } })
    await r.untilCountdown().catch(() => undefined)
    const first = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(first.ok).toBe(true)
    await r.updates.snapshot(false)
    const again = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(again.ok === false && again.code).toBe('already-requested')
  })
})

describe('round 8 on the real socket: the last word before the write', () => {
  it('F9: a screen that says it was touched puts no install on the wire, although the host read was fine', async () => {
    let asked = 0
    const r = await rig({ quiet: async () => { asked++; return false } })
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(asked).toBe(1)
    expect(r.host.reads, 'the check comes after the service\'s own read').toBeGreaterThanOrEqual(1)
    expect(r.host.commands('update-install')).toEqual([])
  })

  it('F6: a report answered with a deferral while the last read is still in flight stops the install', async () => {
    const r = await rig()
    const vetoed = (): Record<string, unknown> => level2({ deferred: { reason: 'postponed', until: Date.now() + 86_400_000 } })
    let veto = false
    const answer = r.host.answer
    r.host.answer = request => request.type === 'report' && veto ? vetoed() : answer(request)
    r.host.onInstallRead = () => {
      veto = true
      // The stale, still-staged answer to this read is held until the report's newer one has arrived.
      return (async () => {
        await (r.updates as unknown as { send(fields: { event: 'idle' }): Promise<unknown> }).send({ event: 'idle' })
        return staged()
      })()
    }
    await r.untilCountdown()
    await wait(policy.countdownMs + 1200)
    expect(r.host.reads).toBeGreaterThanOrEqual(1)
    expect(r.host.commands('update-install')).toEqual([])
  })

  it('F14: an idle time that is not a number is never written', async () => {
    // The automatic path takes its number from the idle verdict (never idle on a non-number); this is the user's Install.
    const r = await rig({ idleMs: () => Number.NaN, quiet: async () => false })
    await wait(400)
    const manual = await r.updates.command({ type: 'update-install', version: '0.27.0' })
    expect(manual).toMatchObject({ ok: false, code: 'not-idle' })
    expect(r.host.commands('update-install')).toEqual([])
  })
})

describe('round 9 B6 the screen is asked for its last word with the socket already open, and the write follows at once', () => {
  it('the question is asked after the connection exists and before any request is written; a quiet answer is written in the same task', async () => {
    const seen: { silent: number; requests: number }[] = []
    let rigRef: Awaited<ReturnType<typeof rig>> | undefined
    const r = await rig({ quiet: async () => {
      seen.push({ silent: rigRef!.host.silent(), requests: rigRef!.host.commands('update-install').length })
      await wait(60) // the screen takes a moment to answer; nothing may be written meanwhile
      seen.push({ silent: rigRef!.host.silent(), requests: rigRef!.host.commands('update-install').length })
      return true
    } })
    rigRef = r
    await r.untilCountdown()
    await wait(policy.countdownMs + 900)
    expect(seen).toHaveLength(2)
    expect(seen[0]!.silent, 'the client had connected and not yet written when the screen was asked').toBeGreaterThanOrEqual(1)
    expect(seen[1]!.silent).toBeGreaterThanOrEqual(1)
    expect(seen[0]!.requests).toBe(0)
    expect(seen[1]!.requests, 'nothing written while the screen was still answering').toBe(0)
    expect(r.host.commands('update-install')).toHaveLength(1)
  })
  it('a screen that does not answer within the bound: nothing is written and the socket is not left waiting', async () => {
    const r = await rig({ quiet: () => new Promise<boolean>(() => undefined) })
    await r.untilCountdown()
    await wait(policy.countdownMs + 1200)
    expect(r.host.commands('update-install')).toEqual([])
  })
})

describe('round 9 B3 the platform service hands a refusal\'s snapshot to its caller', () => {
  it('invalid-state with the host\'s state attached comes back with that snapshot, and a refusal without one does not invent one', async () => {
    const r = await rig({ quiet: async () => true })
    await wait(300) // ready accepted
    const refusal = (extra: Record<string, unknown>): Record<string, unknown> => ({ ok: false, contract: 2, code: 'invalid-state', error: 'Not staged.', ...extra })
    const withState = staged() as { snapshot: Record<string, unknown> }
    r.host.answer = request => request.type === 'command' ? refusal({ snapshot: withState.snapshot }) : staged()
    r.stopScreen()
    const attached = await r.platform.command({ type: 'update-install', version: '0.27.0' })
    expect(attached.ok).toBe(false)
    expect((attached as { snapshot?: { update: { state: string } } }).snapshot?.update.state, 'the snapshot rode along').toBe('staged')
    r.host.answer = request => request.type === 'command' ? refusal({}) : staged()
    const bare = await r.platform.command({ type: 'update-install', version: '0.27.0' })
    expect(bare.ok).toBe(false)
    expect((bare as { snapshot?: unknown }).snapshot).toBeUndefined()
  })
})

// ---- Round 11 B1: an accepted manual install or rollback is newer than anything asked before the host took it -----------------

describe('round 11 B1 a heartbeat started before the host accepted a command can neither suppress nor lift its lock', () => {
  const confirm = { install: 'confirm', idleMs: 250, pausedIdleMs: 2000, countdownMs: 700 }
  const manual = (update: Record<string, unknown> = {}): Record<string, unknown> => level2({ policy: confirm, ...update })
  const accepted = {
    installing: () => manual({ state: 'installing', progress: { step: 'stop' } }),
    rollback: () => manual({ state: 'rollback', version: undefined, progress: { step: 'restore' } })
  }
  const commands = {
    installing: { type: 'update-install', version: '0.27.0', requestId: 'req-install' },
    rollback: { type: 'rollback', version: '0.26.0', requestId: 'req-rollback' }
  }
  const stagedInRefusal = (): Record<string, unknown> => ({ ok: false, contract: 2, code: 'invalid-state', error: 'Not now.', snapshot: (manual() as { snapshot: unknown }).snapshot })
  const heartbeats = {
    'a report answered before the command answer': { reply: manual, early: true },
    'a report answered after the command answer': { reply: manual, early: false },
    'a refusal that carries staged, answered after the command answer': { reply: stagedInRefusal, early: false },
    'a refusal that carries staged, answered before the command answer': { reply: stagedInRefusal, early: true },
    'a malformed report answered before the command answer': { reply: (): Record<string, unknown> => ({ ok: true, contract: 2 }), early: true }
  }

  for (const kind of ['installing', 'rollback'] as const) {
    for (const [name, heartbeat] of Object.entries(heartbeats)) {
      it(`${kind}: ${name}`, async () => {
        const r = await rig()
        let phase = manual
        let holdPreflight: ((value: unknown) => void) | undefined
        let preflightAsked: (() => void) | undefined
        let holdReport: ((value: unknown) => void) | undefined
        let armed = false
        let beat = false
        // What the screen had been told when the host took the command: everything after it follows the acceptance.
        let taken = 0
        r.host.answer = request => {
          if (request.type === 'command') { taken = r.states.length; phase = accepted[kind]; return accepted[kind]() }
          if (request.type === 'report') {
            if (!beat || (request.report as { event?: string }).event !== 'alive') return phase()
            beat = false
            // The host captures its state now, before it has taken the command; only the delivery may be late.
            const captured = heartbeat.reply()
            return heartbeat.early ? captured : new Promise(resolve => { holdReport = () => resolve(captured) })
          }
          if (armed) {
            armed = false
            const captured = phase()
            preflightAsked?.()
            return new Promise(resolve => { holdPreflight = () => resolve(captured) })
          }
          return phase()
        }
        // Heartbeats are wanted once ready was accepted; a manual install also needs the screen's report and an audio answer.
        const settled = (): boolean => r.updates.state().trial && r.updates.state().manualInstall.ok
        for (const stopAt = Date.now() + 8000; !settled() && Date.now() < stopAt;) await wait(20)
        expect(settled(), 'ready accepted and a manual install would be taken').toBe(true)
        expect(r.updates.state().committed).toBeNull()

        const asked = new Promise<void>(resolve => { preflightAsked = resolve })
        armed = true
        const command = r.updates.command(commands[kind])
        await asked
        beat = true
        const report = r.updates.alive()
        if (heartbeat.early) await report
        else await wait(150)
        holdPreflight?.(undefined)
        await expect(command).resolves.toMatchObject({ ok: true })
        if (!heartbeat.early) { holdReport?.(undefined); await report }
        await wait(100)

        const locks: Array<string | null> = [null]
        for (const state of r.states) if (state.committed !== locks[locks.length - 1]) locks.push(state.committed)
        expect(locks.slice(1), 'every lock the screen was told, first publication included').toEqual([kind])
        const after = r.states.slice(taken).map(state => state.committed)
        expect(after.length, 'something was published after the host took the command').toBeGreaterThan(0)
        expect(after, 'every publication from the acceptance on, unfiltered').toEqual(after.map(() => kind))
        expect(r.updates.state().committed).toBe(kind)
      })
    }
  }
})
