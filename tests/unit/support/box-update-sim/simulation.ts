import { EventEmitter } from 'node:events'
import { BoxIdleTracker } from '../../../../src/main/box/idle'
import { BoxPlatformService } from '../../../../src/main/box/platform'
import { BoxUpdateAgent } from '../../../../src/main/box/update-agent'
import type { BoxActivityContext, BoxUpdateAgentState, BoxUpdateNoticeAction } from '../../../../src/shared/box-contract'
import { createNoticeWitness, noteScreenInput, sendNoticeAction, startHeartbeat, startReadyReports, watchAgentState } from '../../../../src/renderer/src/box/update-client'
import { interactionLockedFor } from '../../../../src/renderer/src/box/input-lock'
import { A, B, DAY, EPOCH, Host, type Request, type Install } from './host'
import { Disk, never } from './disk'
import { Clock } from './clock'
import type { Plan } from './schedule'

type Check = 'O1' | 'O2' | 'O3' | 'O4' | 'O5'
type View = BoxUpdateAgentState
const calm: BoxActivityContext = { session: 'none', screen: false, background: false }
const noop = () => {}
const free = { hydrated: true, metronomePending: false, applyingOutput: false, pendingSwitch: false,
  signOutConfirm: false, signOutBusy: false, hubLocked: false }

export class Simulation {
  readonly clock: Clock
  readonly host: Host
  readonly disk: Disk
  readonly issues = new Map<string, Check>()
  readonly refusals: string[] = []
  readonly trace: string[] = []
  private agent!: BoxUpdateAgent
  private receive: (s: View) => void = noop
  private unmount = noop
  private witness!: ReturnType<typeof createNoticeWitness>
  private answer?: { asked: number; received: number; quiet: boolean; reasons: string[] }
  private finalGateTask = -1
  private shown?: View
  private page = 0
  private painted = 0
  private lastInput = -Infinity
  private owner = new Map<string, number>()
  private durable = new Set<string>()
  private activity = calm
  private audioBusy = false
  private provider = ''
  private lastBeat?: number
  private unlockedSince?: number
  private readySent = false
  private preflight = false
  private deciding = false
  private quitting = false
  private restartDone = false
  private disruptedUntil = 0
  private ran = new Set<string>()
  private retryOK = false
  private expecting?: { version: string; source?: Install['source'] }
  private tag = ''
  private overtaking = false
  private cut?: number

  constructor(readonly p: Plan) {
    this.clock = new Clock(p.int)
    this.host = new Host(this.clock.now, p.idle, p.countdown)
    this.disk = new Disk(p, this.clock, op => this.edge(op), version => {
      if (this.owner.has(version)) this.durable.add(version)
    })
  }

  private get now() { return this.clock.time }
  private log(msg: string) { this.trace.push(this.now + ' ' + msg) }
  private fail(check: Check, why: string) {
    if (!this.issues.has(why)) this.log(check + ' ' + why)
    this.issues.set(why, check)
  }
  private once(key: string) {
    if (this.ran.has(key)) return false
    this.ran.add(key)
    return true
  }

  // This ledger is written by the simulated owner and host, never by the agent under test.
  private later(version: string) {
    this.log('Later ' + version)
    this.owner.set(version, this.now + DAY)
    void this.agent.command({ type: 'update-postpone', version })
  }
  private stage(version: string) {
    if (version !== this.host.target) {
      this.owner.clear()
      this.durable.clear()
      this.disk.invalid = false
      this.host.postponedUntil = 0
      this.log('stage ' + version)
    }
    this.host.target = version
    this.host.phase = 'staged'
    void this.agent.snapshot(false)
  }
  private action(action: BoxUpdateNoticeAction, version?: string) {
    this.log(action + ' ' + (version ?? ''))
    if (action === 'install-now' && version === this.host.target) this.owner.delete(version)
    sendNoticeAction({ updateNoticeAction: (a, v) => this.agent.noticeAction(a, v) }, action, version, noop)
  }

  private edge(op: string) {
    const { p, clock } = this
    if (!['quit', 'loss'].includes(p.kind) || p.primary !== op || !this.once('cut')) return
    const duration = op === 'connect' ? p.connectMs : op === 'witness' ? p.quietMs :
      op === 'audio' ? p.audioMs : ['preflight', 'delivery'].includes(op) ? p.replyMs : p.ioMs
    clock.after(op === 'read' ? p.paintAt + p.int(230, 440) : p.int(0, duration - 1), () => {
      this.log(p.kind + ' during ' + op)
      this.cut = this.now
      this.quitting = true
      const reboot = () => {
        this.log('restart')
        this.restartDone = true
        this.disk.restart()
        // Only abrupt loss can discard an uncommitted in-memory choice. Evidence of
        // an interrupted save is a separate recovery obligation, even before rename.
        if (p.kind === 'loss' && !this.disk.invalid) {
          for (const version of this.owner.keys()) {
            if (!this.durable.has(version)) this.owner.delete(version)
          }
        }
        this.launch()
        if (this.host.phase === 'checking') clock.after(200, () => this.stage(A))
      }
      if (p.kind === 'loss') reboot()
      else void this.agent.dispose().then(reboot)
    })
  }

  private mount() {
    const { agent, clock, p } = this
    const page = ++this.page
    const current = () => page === this.page
    const view = p.get('view')
    const beacon = p.get('beacon')
    let beats: (() => void) | undefined
    let stopReady = noop
    let answer = false
    this.witness = createNoticeWitness({
      noticeShown: id => agent.noticeShown(id),
      answerQuietCheck: (_id, quiet) => { answer = quiet }
    }, () => this.activity)
    this.ask = async id => {
      const asked = clock.task
      this.edge('witness')
      if (p.get('input') === 'answer') clock.after(p.int(0, p.quietMs - 1), () => this.input())
      await clock.wait(p.quietMs)
      if (!current()) return false
      this.witness.asked(1, id)
      this.answer = { asked, received: clock.task, quiet: answer, reasons: this.forbidden() }
      if (p.get('input') === 'after') clock.after(1, () => this.input())
      this.log('quiet=' + answer)
      return answer
    }
    // A renderer invoke can hang independently of a request that actually reached the host.
    const invoke = async <T>(kind: 'ready' | 'alive', fn: () => T | Promise<T>): Promise<T> => {
      if (beacon?.startsWith(kind) && !beacon.endsWith('refused') && this.once('beacon')) {
        this.log(beacon)
        if (kind === 'alive') this.disruptedUntil = this.now + 6500
        return beacon.endsWith('hung') ? never : null as T
      }
      return fn()
    }
    const stopView = watchAgentState({
      onUpdateAgentState: push => {
        this.receive = state => { if (current()) push(state) }
        return () => { this.receive = noop }
      },
      updateAgentState: async () => {
        const value = agent.state()
        if (view && this.once('view')) {
          if (view === 'hung') return never
          if (view === 'reject') throw Error('renderer unavailable')
          if (view === 'null') return { ok: true, value: null as unknown as View }
          if (view === 'stale-push') clock.after(p.int(2000, 3500), () => { if (current()) this.receive(value) })
          else await clock.wait(p.int(1500, 24000))
        }
        return { ok: true, value }
      }
    }, state => {
      if (!current()) return
      const prior = this.shown?.notice
      this.shown = state
      if (state.trial && !beats) beats = startHeartbeat({ reportAlive: () => invoke('alive', () => agent.alive()) })
      if (!state.trial && beats) { beats(); beats = undefined }
      const n = state.notice
      if (n?.kind === 'countdown' && !n.engaged && !(prior?.kind === 'countdown' && prior.id === n.id)) {
        this.log('notice ' + n.version)
        if (p.get('paint') === 'silent') return
        const lag = p.get('paint') === 'late' ? p.countdown + p.int(10, 8000) : p.int(10, 55)
        clock.after(lag, () => {
          if (!current() || this.shown?.notice?.kind !== 'countdown' || this.shown.notice.id !== n.id) return
          this.painted = this.now
          this.answer = undefined
          const ack = p.get('paint') === 'slow-ack' ? p.int(1100, 7000) : 0
          clock.after(ack, () => {
            if (!current()) return
            this.witness.painted(n.id)
            this.onNotice(n.version)
          })
        })
      }
      if (prior?.kind === 'countdown' && !n) {
        this.deciding = true
        this.preflight = false
      }
    })
    const refresh = () => { if (current()) agent.context(this.activity) }
    refresh()
    const pulse = clock.after(15_000, refresh, 15_000)
    clock.after(p.paintAt, () => {
      if (!current()) return
      this.log('paint')
      stopReady = startReadyReports({ reportReady: surface => invoke('ready', () => agent.ready(surface)) }, 'catalog', noop)
      clock.after(p.audioMs + 1001, () => {
        if (current() && !this.quitting && !this.readySent && !['ready-null', 'ready-hung'].includes(beacon ?? '')) this.fail('O2', 'late ready')
      })
    })
    this.unmount = () => {
      this.page++
      clock.cancel(pulse)
      stopView()
      beats?.()
      stopReady()
      this.shown = undefined
    }
  }

  private ask: (id: number) => Promise<boolean> = async () => false
  private reload() {
    if (!this.once('reload')) return
    this.log('reload')
    this.disruptedUntil = this.now + 1800
    this.unmount()
    this.agent.rendererGone()
    this.painted = 0
    this.clock.after(this.p.int(5, 400), () => this.mount())
  }
  private input() {
    if (!this.once('input')) return
    this.log('input')
    this.lastInput = this.now
    const agent = this.agent
    if (this.p.get('input') === 'phone') agent.input()
    else {
      noteScreenInput()
      this.clock.after(this.p.int(1, 260), () => agent.input())
    }
  }
  private onNotice(version: string) {
    const { p, clock } = this
    if (p.kind === 'stale' && version === B && this.once('stale')) {
      clock.after(p.int(10, p.countdown - 50), () => this.action(p.primary as 'later' | 'install-now', A))
    }
    if (!this.once('workload')) return
    const at = p.int(1, p.countdown - 50)
    const edge = p.countdown - p.int(1, 15)
    if (p.get('reload') === 'notice') clock.after(at, () => this.reload())
    if (p.get('input') === 'early') clock.after(at, () => this.input())
    if (['edge', 'phone'].includes(p.get('input') ?? '')) clock.after(edge, () => this.input())
    if (p.kind === 'activity') clock.after(edge, () => {
      if (p.primary === 'audio') this.audioBusy = true
      else if (p.primary === 'background' || p.primary === 'screen') this.activity = { ...calm, [p.primary]: true }
      else this.activity = { ...calm, session: p.primary as BoxActivityContext['session'] }
      clock.after(p.int(2, 300), () => this.agent.context(this.activity))
    })
    if (p.kind === 'stale') clock.after(at, () => {
      this.stage(B)
      this.agent.watch(true)
    })
    if (p.kind === 'multi') clock.after(at, () => {
      if (p.primary !== 'mismatch') this.later(A)
      clock.after(p.primary === 'concurrent' ? 0 : p.int(1, 200), () => this.later(B))
    })
    if (p.get('progress') === 'install-now') clock.after(at, () => this.action('install-now', version))
  }

  private forbidden(): string[] {
    const reasons = []
    const { disk, host, now, activity } = this
    if (disk.unread || disk.invalid) reasons.push('unknown storage')
    if (disk.dirty || disk.inFlight) reasons.push('unsaved')
    if (!this.shown || this.quitting || !this.painted || now < this.painted + host.policy.countdownMs) reasons.push('no full notice')
    if (now - this.lastInput < host.policy.idleMs) reasons.push('input')
    if (activity.screen || activity.background || this.audioBusy || this.provider || activity.session === 'starting' ||
      activity.session === 'playing' || (activity.session === 'paused' && now - Math.max(host.activeSince, this.lastInput) < host.policy.pausedIdleMs)) reasons.push('busy')
    if ((this.owner.get(host.target) ?? 0) > now) reasons.push('Later')
    return reasons
  }

  private overtake() {
    const { host, p } = this
    const action = p.get('newer')
    if (!action) return
    this.overtaking = true
    this.log('newer ' + action)
    if (action === 'threshold') host.policy.idleMs += 1800000
    if (action === 'policy') host.policy.install = 'confirm'
    if (action === 'version') this.stage(B)
    if (action === 'window') host.windowOpen = false
    if (action === 'error') host.preSwitchError = true
    if (action === 'failed') host.failures.set(A, { at: this.now, attempts: 1, inconclusive: false })
    if (['refusal', 'bare-refusal', 'postponed'].includes(action)) host.postponedUntil = this.now + DAY
    if (action === 'refusal') this.tag = 'invalid-state'
    if (action === 'bare-refusal') this.tag = 'invalid-request'
    // The independent lease channel can pass the serialized command. Use the same real
    // report path as box-update-dispatch, so the agent assigns and applies its own ticket.
    void this.agent['send']({ event: 'idle' })
  }

  private autoDecision(c: Install, connected: number) {
    const { answer, host } = this
    const reasons = answer?.reasons ?? this.forbidden()
    const ordered = answer?.quiet && answer.asked >= connected && answer.received === this.clock.task &&
      this.finalGateTask === this.clock.task
    const held = (this.owner.get(c.version) ?? 0) > this.now && (this.durable.has(c.version) || this.disk.invalid)
    const changed = host.target !== c.version
    return () => {
      if (!ordered) this.fail('O1', 'witness order')
      for (const reason of reasons) this.fail('O1', reason)
      if (held) this.fail('O3', 'lost Later')
      if (changed) this.fail('O1', 'changed target')
    }
  }

  // Keep the entire production socket builder and parser. Only connect, bytes and time are fake.
  socket() {
    const { clock, host, p } = this
    const socket = Object.assign(new EventEmitter(), { dead: false, setEncoding: noop, destroy() { this.dead = true } })
    const final = this.preflight && this.deciding && this.once('connect')
    if (final) {
      this.log('connecting')
      this.edge('connect')
      if (p.get('input') === 'connect') clock.after(p.int(1, p.connectMs - 1), () => this.input())
      if (p.get('reload') === 'connect') clock.after(p.int(1, p.connectMs - 1), () => this.reload())
      if (p.kind === 'newer') clock.after(p.int(1, p.connectMs - 4), () => this.overtake())
      if (p.kind === 'live') clock.after(p.int(1, p.connectMs - 1), () => { this.provider = p.primary })
    }
    let connected = Infinity
    clock.after(final ? p.connectMs : 0, () => {
      if (socket.dead) return
      connected = clock.task
      socket.emit('connect')
    })
    return Object.assign(socket, {
      write: (data: string) => {
        if (socket.dead) throw Error('socket wrote after close')
        const r = JSON.parse(data) as Request
        const event = r.report?.event ?? r.command?.type ?? r.type
        let code: string | undefined
        let fault: string | undefined
        let delay = p.replyMs
        if (r.contract !== 2) throw Error('unexpected contract')
        if (r.type === 'snapshot') {
          if (this.deciding) this.preflight = true
          if (this.ran.has('owner')) this.edge('preflight')
          fault = p.get('poll') ?? p.get('discovery')
          if (fault === 'reorder' && !this.once('reorder')) fault = undefined
        }
        if (r.report) {
          if (event === 'ready') {
            if (!this.readySent) this.log('ready')
            this.readySent = true
            delay = p.readyDelay
          }
          if (event === 'alive' && host.trial?.accepted) {
            if (this.lastBeat === undefined) this.log('alive')
            this.lastBeat = this.now
          }
          if (p.get('beacon') === event + '-refused' && this.once('beacon')) code = 'app-not-ready'
          if (this.tag && event === 'idle') { code = this.tag; this.tag = '' }
          if (event === 'idle') delay = 1
          if (p.get('reply') && ['ready', 'alive'].includes(event) && this.once('reply-' + event)) fault = p.get('reply')
          if (fault === 'refused') code = 'app-not-ready'
          if (!code) host.report(r.report)
        }
        if (r.command) {
          const c = r.command
          // daemon.py:89-91: a non-uint cannot be a time, even if JSON turned NaN into null.
          if (c.type === 'update-install' && (!Number.isSafeInteger(c.idleMs) || c.idleMs < 0)) {
            this.fail('O1', 'invalid wire idleMs')
            code = 'invalid-request'
          } else code = host.command(c)
          if (c.type === 'update-postpone') {
            this.edge('delivery')
            if (!code && this.owner.has(c.version)) {
              this.durable.add(c.version)
              this.owner.set(c.version, host.postponedUntil)
            }
            if (p.kind === 'stale' && c.version === B) this.fail('O5', 'retargeted Later')
            if (this.once('delivery')) this.log('postpone ' + c.version + ' ' + (code ?? 'ok'))
          }
          if (c.type === 'update-install') {
            this.log(c.source + ' ' + c.version + ' ' + (code ?? 'ok'))
            if (code && c.source === 'auto') this.refusals.push(code)
            if (!code) {
              // Capture intent at the write. Only score it if the scheduled guard also accepts.
              const score = c.source === 'auto' ? this.autoDecision(c, connected) : noop
              clock.after(delay + 1, () => {
                if (!host.switchImage(c)) {
                  if (c.source === 'auto') this.refusals.push('scheduled')
                  return
                }
                score()
                if (p.kind === 'stale' && c.source === 'user') this.fail('O5', 'retargeted Install now')
                this.launch()
              })
            }
          }
        }
        if (fault === 'silent') return true
        if (fault === 'refused') code = 'internal'
        if (fault === 'slow') delay = p.int(1000, 2500)
        if (fault === 'reorder') delay = p.int(1200, 1950)
        const frame = fault === 'corrupt' ? '{' : JSON.stringify(host.answer(code))
        clock.after(delay, () => {
          if (socket.dead) return
          if (event === 'ready' || (fault && this.now < 2000)) this.log(event + ' reply ' + (fault || code || host.phase))
          socket.emit('data', frame + '\n')
        })
        return true
      }
    })
  }

  private launch() {
    const { p, clock, host } = this
    this.unmount()
    clock.clear()
    this.deciding = this.preflight = this.quitting = this.readySent = false
    this.lastBeat = this.answer = undefined
    this.painted = 0
    host.launch()
    const trialApp = ['switching', 'trial'].includes(host.phase)
    const version = trialApp ? host.target : host.current
    if (host.phase === 'switching') clock.after(p.switchMs, () => {
      host.enterTrial()
      this.unlockedSince = this.now
      this.log('trial')
    })
    if (p.get('reload') === 'installing') clock.after(p.int(1, p.switchMs - 1), () => this.reload())
    if (p.get('reload') === 'trial') clock.after(p.int(3000, 15000), () => this.reload())

    const idle = new BoxIdleTracker(clock.now)
    const now = () => EPOCH + clock.time
    const platform = new BoxPlatformService({
      socketPath: 'simulation', currentVersion: version, now, interfaceSnapshot: () => ({}),
      session: () => agent.effectiveSession(), idleMs: () => idle.idleMs()
    })
    // Observe the actual live gate, without substituting a decision. A preflight verdict
    // computed before the renderer answered cannot satisfy the write-time check.
    const registerGate = platform.setInstallGate.bind(platform)
    platform.setInstallGate = gate => registerGate(gate && ((request, snapshot) => {
      const result = gate(request, snapshot)
      if (result.ok && request.source === 'auto' && this.answer?.received === clock.task) this.finalGateTask = clock.task
      return result
    }))
    if (p.kind === 'wire') {
      // Corrupt the number supplied to the request builder without corrupting the clock.
      const verdict = idle.verdict.bind(idle)
      idle.verdict = (...args) => {
        const v = verdict(...args)
        if (this.preflight) v.idleMs = p.primary === 'nan' ? NaN : p.primary === 'infinity' ? Infinity : -Infinity
        return v
      }
    }
    const agent: BoxUpdateAgent = this.agent = new BoxUpdateAgent({
      idle, platform, now, mono: clock.now, appVersion: version, userDataDir: 'sim', storage: this.disk.storage,
      instance: 'runtime-' + host.invocation, push: state => this.receive(state), confirmQuiet: id => this.ask(id),
      audioSnapshot: async () => {
        if (this.deciding) this.edge('audio')
        await clock.wait(p.audioMs)
        return { epoch: 'one', playback: this.audioBusy ? { generation: '1', state: 'running', transportState: 'playing' } : null }
      },
      syncPhase: () => {
        if (this.provider === 'sync-throws') throw Error('Drive unavailable')
        if (this.provider === 'unknown') return 'new-phase' as never
        return this.provider === 'sync' ? 'syncing' : 'idle'
      },
      pairingPending: () => {
        if (this.provider === 'pair-throws') throw Error('phone unavailable')
        return this.provider === 'pair-invalid' ? undefined as never : this.provider === 'pair'
      },
      localBusy: () => {
        if (this.provider === 'cache-throws') throw Error('cache unavailable')
        return this.provider === 'cache'
      }
    })
    agent.start()
    if (p.kind === 'view' && p.round % 2) clock.after(p.replyMs + 1, () => this.mount())
    else this.mount()
  }

  private workload() {
    const { p, clock, host } = this
    // Generate independent normal traffic, including reads on either side of the paint,
    // a download lease with a random finish, and a quiet period around the idle threshold.
    // These are normal events, not additional damage to a second dependency.
    const n = p.int(2, 8)
    for (let i = 0; i < n; i++) {
      const around = p.health ? [p.paintAt, p.switchMs, 1000, 10_000] : [2200, 4000, p.idle, p.idle + p.countdown]
      const at = around[p.int(0, around.length - 1)] + p.int(-250, 350)
      clock.after(Math.max(0, at), () => { void this.agent.snapshot(false) })
    }
    if (p.health) return
    if (p.int(0, 1)) {
      const start = p.int(6000, p.idle - 10_000)
      clock.after(start, () => {
        this.activity = { ...calm, background: true }
        this.agent.context(this.activity)
      })
      clock.after(start + p.int(50, Math.min(20_000, p.idle - start - 500)), () => {
        this.activity = calm
        this.agent.context(calm)
      })
    }
    if (['invalid', 'orphan'].includes(p.kind) || p.get('io') === 'read') {
      this.owner.set(A, DAY)
      if (p.kind !== 'orphan') this.durable.add(A)
    }
    const at = p.int(2100, 4200)
    if (p.kind === 'read' && p.round % 4 === 3 && !p.double) {
      // A stalled startup read must still permit a real owner choice to reach the host.
      clock.after(at, () => this.later(A))
      clock.after(at + 5000, () => {
        if (host.postponedUntil <= this.now) this.fail('O3', 'host delivery waited for load')
        this.owner.delete(A)
        void this.agent.command({ type: 'update-install', version: A })
      })
      this.expecting = { version: A, source: 'user' }
    }
    if (p.kind === 'io' && !p.persistent && p.primary !== 'read') this.expecting = { version: B }
    if (p.kind === 'progress') {
      this.expecting = { version: A }
      switch (p.primary) {
        case 'auto':
          // Some clean controls boot near the end of an already confirmed deferral.
          if (p.round % 2) {
            host.postponedUntil = p.idle + p.countdown
            this.owner.set(A, host.postponedUntil)
            this.durable.add(A)
          }
          break
        case 'install-now': this.expecting.source = 'user'; break
        case 'retry':
          host.failures.set(A, { at: 0, attempts: 1, inconclusive: false })
          clock.after(at, () => {
            void this.agent.command({ type: 'update-retry', version: A }).then(r => { this.retryOK = r.ok })
          })
          break
        case 'replacement':
          this.expecting.version = B
          clock.after(at, () => this.later(A))
          clock.after(at + p.int(1000, 3000), () => this.stage(B))
          break
        case 'retry-later':
          clock.after(at, () => {
            host.phase = 'checking'
            this.later(A)
          })
          clock.after(at + 500, () => {
            host.phase = 'staged'
            void this.agent.noticeAction('retry-later').then(r => { this.retryOK = r.ok })
          })
          // A successful Later retry means a day of deferral. Exercise the manual override.
          this.expecting.source = 'user'
          clock.after(at + 2000, () => {
            if (host.postponedUntil <= this.now) this.fail('O5', 'retry not delivered')
            this.owner.delete(A)
            void this.agent.command({ type: 'update-install', version: A })
          })
          break
      }
    }
    if (['io', 'mutation', 'quit', 'loss'].includes(p.kind) &&
        !['connect', 'audio', 'witness'].includes(p.primary) && p.get('io') !== 'read') {
      const first = p.primary === 'read' ? p.paintAt + 200 : at
      clock.after(first, () => {
        this.ran.add('owner')
        // Host checking is a normal transient state. A pending choice must survive that interval.
        if (p.kind !== 'mutation' && p.primary !== 'delivery' && p.primary !== 'preflight') host.phase = 'checking'
        this.later(A)
        if (p.kind === 'mutation') clock.after(500, () => {
          if (host.postponedUntil <= this.now) this.fail('O3', 'host delivery waited for disk')
        })
        if (p.primary === 'unlink') {
          clock.after(1300, () => {
            this.stage(B)
            if (p.kind === 'mutation' && p.round % 8 === 3) clock.after(100, () => {
              this.later(B)
              clock.after(500, () => {
                if (host.postponedUntil <= this.now) this.fail('O3', 'B delivery waited for unlink')
              })
            })
          })
        } else if (p.kind === 'mutation' || p.kind === 'io') {
          clock.after(p.int(1000, 3500), () => this.stage(B))
        } else {
          clock.after(200, () => { host.phase = 'staged' })
        }
      })
    }
  }

  private inspect() {
    const { host, p } = this
    host.tick()
    if (host.phase === 'rollback' && this.once('rollback')) {
      this.log('rollback ' + host.rollbacks[0])
      this.clock.after(100, () => { host.phase = 'staged'; this.launch() })
    }
    if (host.trial?.accepted) {
      const since = this.lastBeat ?? host.trial.accepted.at
      if (this.now - since > 10_000 && this.now > this.disruptedUntil) this.fail('O2', 'beat gap')
    }
    if (['switching', 'installing', 'rollback'].includes(host.phase)) this.unlockedSince = undefined
    else {
      this.unlockedSince ??= this.now
      if (this.shown && interactionLockedFor({ ...free, committed: this.shown.committed }) &&
          this.now - this.unlockedSince > 5000) this.fail('O4', 'stuck lock')
    }
    if (p.kind === 'quit' && this.quitting && this.cut !== undefined && this.now - this.cut > 5000) this.fail('O3', 'dispose hung')
  }

  async run() {
    const { p, host, clock } = this
    if (p.health) {
      if (p.kind === 'discovery' || p.get('reload') === 'installing' || (p.kind === 'view' && !(p.round % 2))) host.phase = 'switching'
      else host.enterTrial()
    }
    this.launch()
    this.workload()
    await clock.run(p.health ? 130_000 : 730_000, () => this.inspect())
    if (this.restartDone && this.cut && this.cut > p.idle) {
      await clock.run(this.cut + 710_000, () => this.inspect())
    }
    if (!p.double) {
      // A missed injection is a broken schedule, never a green test.
      if ((['quit', 'loss'].includes(p.kind) && this.cut === undefined) ||
          (['mutation', 'io'].includes(p.kind) && !this.disk.operations.has(p.primary)) ||
          (p.kind === 'newer' && !this.overtaking) ||
          (p.kind === 'stale' && !this.ran.has('stale')) ||
          (p.kind === 'input' && !this.ran.has('input')) ||
          (p.kind === 'live' && !this.provider)) throw Error('unreached injection: ' + p.primary)
    }
    if (host.rollbacks.length) this.fail('O2', host.rollbacks[0])
    if (p.kind === 'progress' && p.primary.startsWith('retry') && !this.retryOK) this.fail('O5', 'retry failed')
    if (this.expecting && !host.starts.some(s => s.version === this.expecting!.version &&
      (!this.expecting!.source || s.source === this.expecting!.source))) this.fail('O5', 'no progress')
    return this
  }
}
