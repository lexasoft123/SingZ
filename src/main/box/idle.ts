import type { BoxActivityContext, BoxUpdateInfo } from '../../shared/box-contract'

/** Box idle policy, interface F.1. The thresholds come from the host snapshot; this file has no constants for them. */

/** A screen report older than this no longer describes the TV (a hung renderer must never look idle). */
export const CONTEXT_MAX_AGE_MS = 45_000

export type IdleBlocker = 'no-policy' | 'unknown-context' | 'session' | 'input' | 'screen' | 'background' | 'pairing' | 'sync'

/** Playback as the audio host reports it. `unknown` (no fresh answer from a host that is configured) is never idle. */
export type HostSession = 'none' | 'paused' | 'playing' | 'starting' | 'unknown'
export type IdleVerdict = { idle: true; idleMs: number } | { idle: false; idleMs: number; blocker: IdleBlocker }

export type IdleInputs = {
  now: number
  lastInputAt: number
  policy: BoxUpdateInfo['policy'] | undefined
  context: BoxActivityContext | null
  contextAt: number
  pairingPending: boolean
  /** The audio host's own view of playback; absent when there is no audio host. */
  host?: HostSession
  /** A Drive sync is running or about to run. */
  syncing?: boolean
  /** Work in the main process the screen may not have reported yet (a cache removal). */
  removing?: boolean
}

const RANK: Record<BoxActivityContext['session'], number> = { none: 0, paused: 1, starting: 2, playing: 3 }
/** The stricter of what the screen and the audio host say. */
export function strictestSession(screen: BoxActivityContext['session'] | 'unknown', host: HostSession | undefined): BoxActivityContext['session'] | 'unknown' {
  if (screen === 'unknown' || host === 'unknown') return 'unknown'
  const other = host ?? 'none'
  return RANK[screen] >= RANK[other] ? screen : other
}

export function evaluateIdle(input: IdleInputs): IdleVerdict {
  const idleMs = Math.max(0, Math.floor(input.now - input.lastInputAt))
  const { policy, context } = input
  // A number that is not a number compares false with everything: it must never read as "long enough".
  if (!policy || !Number.isFinite(policy.idleMs) || !Number.isFinite(policy.pausedIdleMs)) return { idle: false, idleMs, blocker: 'no-policy' }
  if (!Number.isFinite(idleMs)) return { idle: false, idleMs, blocker: 'input' }
  if (!context || input.now - input.contextAt > CONTEXT_MAX_AGE_MS || input.now < input.contextAt) {
    return { idle: false, idleMs, blocker: 'unknown-context' }
  }
  const session = strictestSession(context.session, input.host)
  if (session === 'unknown') return { idle: false, idleMs, blocker: 'unknown-context' }
  if (session === 'playing' || session === 'starting') return { idle: false, idleMs, blocker: 'session' }
  if (idleMs < policy.idleMs) return { idle: false, idleMs, blocker: 'input' }
  if (session === 'paused' && idleMs < policy.pausedIdleMs) return { idle: false, idleMs, blocker: 'session' }
  if (input.syncing) return { idle: false, idleMs, blocker: 'sync' }
  if (context.screen) return { idle: false, idleMs, blocker: 'screen' }
  if (context.background || input.removing) return { idle: false, idleMs, blocker: 'background' }
  if (input.pairingPending) return { idle: false, idleMs, blocker: 'pairing' }
  return { idle: true, idleMs }
}

/** Monotonic milliseconds: idle time must never follow the wall clock (a clock step would shorten or lengthen it). */
const monotonic = (): number => performance.now()

/** Last input time and last screen report. Inputs: remote/HID keys, CEC keys, pointer presses (all through the renderer's key and pointer path) and phone commands (main). */
export class BoxIdleTracker {
  private lastInputAt: number
  private context: BoxActivityContext | null = null
  private contextAt = 0

  constructor(private readonly now: () => number = monotonic) {
    this.lastInputAt = now()
  }

  /** A person did something. */
  input(): void {
    this.lastInputAt = this.now()
  }

  setContext(context: BoxActivityContext): void {
    this.context = { session: context.session, screen: context.screen, background: context.background }
    this.contextAt = this.now()
  }

  /** The screen is gone or unreliable (renderer loss, suspend): no report counts until a new one arrives. */
  invalidate(): void {
    this.context = null
    this.contextAt = 0
  }

  /** Playback as the screen last reported it; `unknown` when no fresh report exists. */
  session(): BoxActivityContext['session'] | 'unknown' {
    if (!this.context || this.now() - this.contextAt > CONTEXT_MAX_AGE_MS) return 'unknown'
    return this.context.session
  }

  background(): boolean {
    return this.context !== null && this.now() - this.contextAt <= CONTEXT_MAX_AGE_MS && this.context.background
  }

  verdict(
    policy: BoxUpdateInfo['policy'] | undefined, pairingPending: boolean, extra: { host?: HostSession; syncing?: boolean; removing?: boolean } = {}
  ): IdleVerdict {
    return evaluateIdle({
      now: this.now(), lastInputAt: this.lastInputAt, policy, context: this.context, contextAt: this.contextAt, pairingPending,
      ...(extra.host !== undefined ? { host: extra.host } : {}), ...(extra.syncing ? { syncing: true } : {}), ...(extra.removing ? { removing: true } : {})
    })
  }

  idleMs(): number {
    return Math.max(0, Math.floor(this.now() - this.lastInputAt))
  }
}
