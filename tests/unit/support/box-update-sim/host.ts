import type { BoxReport } from '../../../../src/main/box/platform'

export const A = '0.27.0'
export const B = '0.27.1'
export const DAY = 86_400_000
export const EPOCH = 1_800_000_000_000
export type Install = { type: 'update-install'; source: 'auto' | 'user'; version: string; idleMs: number }
export type Command = Install | { type: 'update-postpone' | 'update-retry'; version: string }
export type Request = { contract: number; type: 'snapshot' | 'command' | 'report'; report?: BoxReport; command?: Command }
type Ready = Extract<BoxReport, { event: 'ready' }> & { at: number; invocation: number; restarts: number }
type Phase = 'idle' | 'checking' | 'staged' | 'installing' | 'switching' | 'trial' | 'rollback'

/**
 * Independent level-2 model of tools/updater. Times are boot milliseconds except on the wire.
 * One authenticated runtime peer per invocation, stable audio, no external package manager.
 * Each answer freezes the state at handling time, before transport delay or corruption.
 */
export class Host {
  current = '0.26.1'
  target = A
  phase: Phase = 'staged'
  windowOpen = true
  postponedUntil = 0
  preSwitchError = false
  failures = new Map<string, { at: number; attempts: number; inconclusive: boolean }>()
  activeSince = 0
  invocation = 0
  restarts = 0
  ready?: Ready
  buffered?: Ready
  lease?: { instance: string; until: number }
  trial?: { readyBy: number; startRestarts: number; accepted?: Ready; stableBy?: number; beat: number; seq: number }
  rollbacks: string[] = []
  starts: Install[] = []
  policy: { idleMs: number; pausedIdleMs: number; countdownMs: number; install: 'auto' | 'confirm' }

  constructor(readonly now: () => number, idleMs: number, countdownMs: number) {
    this.policy = { idleMs, pausedIdleMs: idleMs * 2, countdownMs, install: 'auto' }
  }

  // daemon.py:378-382 and transaction.py:59-64. A new process cannot inherit readiness.
  launch(): void {
    this.invocation++
    this.activeSince = this.now()
    this.ready = this.lease = undefined
  }

  // daemon.py:278-286. Only an inconclusive first failure gets another automatic trial after a day.
  blocked(version: string): boolean {
    const f = this.failures.get(version)
    return !!f && !(f.inconclusive && f.at + DAY <= this.now() && f.attempts < 2)
  }

  get busy(): boolean { return !!this.lease && this.lease.until > this.now() }

  // daemon.py:408-437,488-496. The scheduled job checks again before entering switching.
  guard(c: Install, scheduled = false): string | undefined {
    if (this.phase !== (scheduled ? 'installing' : 'staged')) return 'invalid-state'
    if (c.version !== this.target) return 'version-mismatch'
    if (this.busy) return 'not-idle'
    const auto = c.source === 'auto'
    if (auto) {
      if (c.idleMs < this.policy.idleMs) return 'not-idle'
      if (this.policy.install !== 'auto') return 'policy-confirm'
      if (this.postponedUntil > this.now() || !this.windowOpen) return 'postponed'
      if (this.preSwitchError) return 'low-disk'
    }
    const f = this.failures.get(c.version)
    if (f && (!auto || this.blocked(c.version) || f.attempts >= 2)) return 'failed-version'
    if (this.ready?.invocation !== this.invocation || this.ready.version !== this.current ||
      (auto && this.now() - this.activeSince < 600_000)) return 'app-not-ready'
  }

  // daemon.py:460-475,488-509. Try again on a failed image clears its failure.
  // Retrying a failed Later is instead another update-postpone and starts a full day.
  command(c: Command): string | undefined {
    if (this.phase !== 'staged') return 'invalid-state'
    if (c.type === 'update-install') {
      const error = this.guard(c)
      if (error) return error
      this.phase = 'installing'
      return
    }
    if (c.version !== this.target) return 'version-mismatch'
    if (c.type === 'update-postpone') this.postponedUntil = this.now() + DAY
    else {
      if (!this.failures.has(c.version) && !this.preSwitchError) return 'version-mismatch'
      this.failures.delete(c.version)
      this.preSwitchError = false
    }
  }

  // transaction.py:94-127. Process replacement happens only after the second guard.
  switchImage(c: Install): boolean {
    if (this.guard(c, true)) { this.phase = 'staged'; return false }
    this.starts.push(c)
    this.phase = 'switching'
    this.buffered = this.ready = this.lease = undefined
    return true
  }

  // transaction.py:12-14,134-145,213-219. A buffered report belongs to one unit invocation.
  enterTrial(): void {
    this.phase = 'trial'
    this.trial = { readyBy: this.now() + 120_000, startRestarts: this.restarts, beat: 0, seq: 0 }
    if (this.buffered?.invocation === this.invocation) this.accept(this.buffered)
  }

  // transaction.py:147-167. Repeating ready in trial does not move the stable window.
  private accept(r: Ready): void {
    const trial = this.trial
    if (!trial || this.phase !== 'trial') return
    if (r.version !== this.target) return this.rollback('wrong-version')
    if (trial.accepted) {
      if (trial.accepted.instance !== r.instance) this.rollback('app-restarts')
    } else if (r.at < trial.readyBy) {
      if (r.restarts >= trial.startRestarts + 3) return this.rollback('app-restarts')
      trial.accepted = r
      trial.stableBy = r.at + 60_000
      trial.beat = r.at
    }
  }

  // daemon.py:384-406, transaction.py:169-192. Ready also records outside a trial.
  report(r: BoxReport): void {
    if (r.event === 'ready') {
      this.ready = { ...r, at: this.now(), invocation: this.invocation, restarts: this.restarts }
      if (this.phase === 'switching') this.buffered = this.ready
      this.accept(this.ready)
    } else if (r.event === 'busy') this.lease = { instance: r.instance, until: this.now() + r.ttlMs }
    else if (r.event === 'idle') {
      if (this.lease?.instance === r.instance) this.lease = undefined
    } else {
      const trial = this.trial
      if (this.ready?.invocation !== this.invocation || !trial || trial.accepted?.instance !== r.instance ||
          r.version !== this.target || r.seq <= trial.seq) return
      if (this.now() - trial.beat > 20_000) return this.rollback('heartbeat-lost')
      trial.beat = this.now()
      trial.seq = r.seq
    }
  }

  // transaction.py:220-253. Check before handling an event, even when no requests arrive.
  tick(): void {
    const trial = this.trial
    if (!trial) return
    if (!trial.accepted) {
      if (this.restarts >= trial.startRestarts + 3) this.rollback('app-restarts')
      else if (this.now() >= trial.readyBy) this.rollback('not-ready')
    } else if (trial.accepted.restarts !== this.restarts) this.rollback('app-restarts')
    else if (this.now() - trial.beat > 20_000) this.rollback('heartbeat-lost')
    else if (this.now() >= trial.stableBy!) {
      this.current = this.target
      this.phase = 'idle'
      this.postponedUntil = 0
      this.trial = undefined
    }
  }

  // transaction.py:255-285. The runner restores the prior version after the rollback step.
  private rollback(reason: string): void {
    this.rollbacks.push(reason)
    this.phase = 'rollback'
    this.trial = undefined
    this.postponedUntil = 0
    this.failures.set(this.target, { at: this.now(), attempts: (this.failures.get(this.target)?.attempts ?? 0) + 1, inconclusive: false })
  }

  // daemon.py:288-376,576-587. A refusal other than invalid-request carries the current snapshot.
  answer(code?: string) {
    if (code === 'invalid-request') return { ok: false, contract: 2, code, error: 'refused' }
    const state = this.phase === 'switching' ? 'installing' : this.phase
    const update: Record<string, unknown> = {
      currentVersion: this.trial ? this.target : this.current, channel: 'stable', state, policy: { ...this.policy }
    }
    if (['staged', 'installing', 'trial'].includes(state)) update.version = this.target
    if (state === 'staged') {
      if (this.blocked(this.target)) update.blocked = { version: this.target, reason: 'failed-version' }
      if (this.busy) update.deferred = { reason: 'busy' }
      else if (this.policy.install === 'confirm') update.deferred = { reason: 'confirm' }
      else if (this.postponedUntil > this.now()) update.deferred = { reason: 'postponed', until: EPOCH + this.postponedUntil }
      else if (!this.windowOpen) update.deferred = { reason: 'window' }
      if (this.preSwitchError) update.error = { code: 'low-disk', at: EPOCH + this.now(), version: this.target }
    }
    if (state === 'installing' || state === 'rollback' || state === 'trial') {
      update.progress = { step: state === 'rollback' ? 'restore' : state === 'trial' ? 'health' : 'stop' }
    }
    if (this.trial) update.trial = {
      version: this.target, readyBy: EPOCH + this.trial.readyBy, ready: !!this.trial.accepted,
      ...(this.trial.stableBy ? { stableBy: EPOCH + this.trial.stableBy } : {})
    }
    return {
      ok: !code, contract: 2, ...(code ? { code, error: 'refused' } : {}),
      snapshot: {
        available: true, capabilities: { wifi: false, updates: true, reboot: false, reset: false },
        connectivity: { interfaces: [], internet: 'unknown' }, network: { state: 'unavailable' }, update
      }
    }
  }
}
