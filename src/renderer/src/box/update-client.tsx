import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoxActivityContext, BoxAPI, BoxUpdateAgentState, BoxUpdateNoticeAction } from '../../../shared/box-contract'
import { bounded } from './bounded'
import { requestCodeText } from './journeys/update-text'

/**
 * Heartbeat once the updater accepted `ready`, in every phase (interface D.6), and how often the screen restates what it shows.
 * Nominally 10 s; 9 s so the first beat the updater counts (the one after its trial begins, when `ready` arrived a moment
 * before it) is never more than 10 s after it took `ready`. The updater's own limit is 20 s.
 */
export const ALIVE_INTERVAL_MS = 9_000
export const ACTIVITY_REFRESH_MS = 15_000
/** A heartbeat the updater refused, or that never arrived, is sent again this soon (the updater rolls back after 20 s of silence). */
export const ALIVE_RETRY_MS = 1000
/** A call to main with no answer after this long has failed; each bound is below the interval it would otherwise stall. */
export const ALIVE_INVOKE_MS = 5000
export const READY_INVOKE_MS = 5000
export const STATE_INVOKE_MS = 4000
/** The state is also read this often: one lost or overtaken push must not leave the screen behind. */
export const STATE_RECONCILE_MS = 5000
/** Until the first state from main arrives the screen does not know whether the Box is locked: it asks this often. */
export const STATE_UNKNOWN_POLL_MS = 1000
/** With no state for this long the screen takes input again: a broken channel must not lock the TV for good. */
export const STATE_UNKNOWN_OPEN_MS = 10_000
/** A notice choice can wait for the host and the audio host before it answers. */
export const ACTION_INVOKE_MS = 15_000
export const ACTION_RETRY_MS = 2000
/** How long the line for a failed Install now stays on the screen. */
export const INSTALL_FAILURE_SHOWN_MS = 8000
const NONE: BoxUpdateAgentState = { seq: 0, trial: false, notice: null, rollbackAttention: null, committed: null, viewRetired: false, postponeError: null, manualInstall: { ok: true } }

/** Keys the install notice uses itself to move between its two buttons and press one: they are not "other input". */
export const NOTICE_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', ' ', 'Tab'])

/**
 * What a key tells main about itself. With the install notice open, its own keys (directions, Tab, OK) only move or choose
 * inside it: main keeps the notice but stops the automatic install. That includes OK: a press that ends up doing nothing (a
 * repeat the remote gate consumes, a key with no enabled button under it) is still somebody at the TV. Every other key is
 * ordinary input.
 */
export function inputSourceFor(noticeOpen: boolean, key: string): 'notice' | undefined {
  return noticeOpen && NOTICE_KEYS.has(key) ? 'notice' : undefined
}

let screenInputs = 0
/** A key or press reached this screen. Main is told separately; this count answers main's check at the end of a countdown. */
export function noteScreenInput(): void {
  screenInputs++
}

/** Set once the updater accepted `ready`; before that the report is repeated (the main process keeps its own retry loop too). */
let readyAccepted = false
const READY_RECHECK_MS = 5000

/**
 * Reports `ready` until main says the updater accepted it. Whatever comes back (nothing, an error, no answer at all) the
 * next attempt is scheduled. Returns a function that stops the attempts.
 */
export function startReadyReports(api: Pick<BoxAPI, 'reportReady'>, surface: 'catalog' | 'setup', accepted: () => void): () => void {
  let live = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const again = (): void => {
    if (!live) return
    clearTimeout(timer)
    timer = setTimeout(report, READY_RECHECK_MS)
  }
  function report(): void {
    let pending: ReturnType<BoxAPI['reportReady']>
    try { pending = bounded(api.reportReady(surface), READY_INVOKE_MS) } catch { again(); return }
    void pending.then((result) => {
      if (result.ok && result.value.accepted) accepted()
      else again()
    }).catch(again)
  }
  report()
  return () => { live = false; clearTimeout(timer) }
}

/**
 * The first interactive screen is on the glass: the second animation frame after it mounted. A renderer that is frozen
 * or black never reaches it, so it never reports `ready`. The one-shot flag follows the updater's acceptance, not the call.
 */
export function useReadyBeacon(surface: 'catalog' | 'setup'): void {
  useEffect(() => {
    if (readyAccepted) return
    const api = (window.singz as { box?: BoxAPI } | undefined)?.box
    if (!api) return
    let second = 0
    let stop: (() => void) | undefined
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => { stop = startReadyReports(api, surface, () => { readyAccepted = true }) })
    })
    return () => { stop?.(); cancelAnimationFrame(first); cancelAnimationFrame(second) }
  }, [surface])
}

export function ReadyBeacon({ surface }: { surface: 'catalog' | 'setup' }): null {
  useReadyBeacon(surface)
  return null
}

/**
 * The trial heartbeat: one at once, then every `ALIVE_INTERVAL_MS`. A refused or lost heartbeat is retried every
 * `ALIVE_RETRY_MS` (each call takes a fresh sequence number in main) until one is accepted, so a single transient
 * refusal cannot leave a gap near the updater's limit. The returned function cancels the timers and any retry.
 */
export function startHeartbeat(api: Pick<BoxAPI, 'reportAlive'>): () => void {
  let live = true
  let retry: ReturnType<typeof setTimeout> | undefined
  const again = (): void => {
    if (!live) return
    clearTimeout(retry)
    retry = setTimeout(beat, ALIVE_RETRY_MS)
  }
  function beat(): void {
    if (!live) return
    clearTimeout(retry)
    let pending: ReturnType<BoxAPI['reportAlive']>
    try { pending = bounded(api.reportAlive(), ALIVE_INVOKE_MS) } catch { again(); return }
    void pending.then((result) => { if (!result.ok) again() }).catch(again)
  }
  beat()
  const timer = setInterval(beat, ALIVE_INTERVAL_MS)
  return () => { live = false; clearTimeout(retry); clearInterval(timer) }
}

/**
 * Sends a choice made on the screen. A `later` that gets no answer is sent again until main answers (setting it twice does
 * no harm); `settled` says whether main has answered. Returns a function that stops the retries.
 */
export function sendNoticeAction(
  api: Pick<BoxAPI, 'updateNoticeAction'>, action: BoxUpdateNoticeAction, version: string | undefined,
  settled: (answered: boolean, failure?: { code?: string }) => void
): () => void {
  let live = true
  let timer: ReturnType<typeof setTimeout> | undefined
  const failed = (): void => {
    if (!live) return
    settled(false)
    if (action === 'later') timer = setTimeout(attempt, ACTION_RETRY_MS)
  }
  function attempt(): void {
    if (!live) return
    let pending: ReturnType<BoxAPI['updateNoticeAction']>
    try { pending = bounded(api.updateNoticeAction(action, version), ACTION_INVOKE_MS) } catch { failed(); return }
    void pending.then((result) => {
      if (typeof result.ok !== 'boolean') failed()
      else if (live) settled(true, result.ok ? undefined : { code: result.code })
    }).catch(failed)
  }
  attempt()
  return () => { live = false; clearTimeout(timer) }
}

/**
 * `sendNoticeAction` that also keeps its stop function in `stops` only while it can still do something: a Later that main has
 * answered, or any other action once it settled, has nothing left to stop.
 */
export function sendTracked(
  stops: Set<() => void>, api: Pick<BoxAPI, 'updateNoticeAction'>, action: BoxUpdateNoticeAction, version: string | undefined,
  settled: (answered: boolean, failure?: { code?: string }) => void
): void {
  // A call that throws settles before there is a stop function to hold.
  let stop: (() => void) | undefined
  let over = false
  stop = sendNoticeAction(api, action, version, (answered, failure) => {
    if (answered || action !== 'later') {
      over = true
      if (stop) stops.delete(stop)
    }
    settled(answered, failure)
  })
  if (!over) stops.add(stop)
}

/** A state this page can act on. Anything else is ignored, as if it had not arrived: it moves no sequence and settles nothing. */
export function usableAgentState(next: BoxUpdateAgentState | null | undefined): next is BoxUpdateAgentState {
  return !!next && typeof next.trial === 'boolean'
    && (next.seq === undefined || (Number.isSafeInteger(next.seq) && next.seq >= 0))
    && (next.committed === null || next.committed === 'installing' || next.committed === 'rollback')
}

/**
 * Mirrors main's update state. A push and a read race each other, so anything older than what is on screen is dropped; the
 * state is also read again now and then, so a push that never arrived does not leave the screen behind.
 */
export function watchAgentState(
  api: Pick<BoxAPI, 'updateAgentState' | 'onUpdateAgentState'>, show: (state: BoxUpdateAgentState) => void,
  settled?: () => void
): () => void {
  let live = true
  let seen = 0
  let shown = ''
  let known = false
  // Called once: the first state from main, or the wait for one given up.
  const settle = (): void => {
    if (known || !live) return
    known = true
    settled?.()
  }
  const accept = (next: BoxUpdateAgentState | null | undefined): void => {
    if (!live || !usableAgentState(next)) return
    if (next.seq !== undefined) {
      if (next.seq < seen) return
      seen = next.seq
    }
    const text = JSON.stringify(next)
    if (text !== shown) {
      shown = text
      show(next)
    }
    settle()
  }
  const read = (): void => {
    try {
      void bounded(api.updateAgentState(), STATE_INVOKE_MS).then(result => { if (result.ok) accept(result.value) }).catch(() => undefined)
    } catch { /* the next tick reads again */ }
  }
  const stop = api.onUpdateAgentState(accept)
  read()
  // One timer: it reads every second while nothing has been heard (and gives up waiting), then at the reconcile pace.
  let ticks = 0
  const reconcile = setInterval(() => {
    ticks++
    if (ticks * STATE_UNKNOWN_POLL_MS >= STATE_UNKNOWN_OPEN_MS) settle()
    if (!known || ticks % (STATE_RECONCILE_MS / STATE_UNKNOWN_POLL_MS) === 0) read()
  }, STATE_UNKNOWN_POLL_MS)
  return () => { live = false; clearInterval(reconcile); stop() }
}

/**
 * The screen's side of one countdown: it remembers what the screen looked like when the notice was painted, and at the end
 * answers whether anything has touched it since. Main's own record can be behind a report still on its way. The memory
 * outlives the notice: main takes it off the screen just before it asks.
 */
export function createNoticeWitness(api: Pick<BoxAPI, 'noticeShown' | 'answerQuietCheck'>, activity: () => BoxActivityContext) {
  let baseline: { id: number; inputs: number; activity: string } | null = null
  return {
    painted(id: number): void {
      baseline = { id, inputs: screenInputs, activity: JSON.stringify(activity()) }
      api.noticeShown(id)
    },
    asked(request: number, notice: number): void {
      api.answerQuietCheck(request, baseline !== null && baseline.id === notice && baseline.inputs === screenInputs &&
        baseline.activity === JSON.stringify(activity()))
    }
  }
}

/**
 * What the screen says when Install now did not go through: nothing came back in time (the install is never sent again), or
 * main answered with a refusal. The existing localized lines for the codes; `null` when it was accepted.
 */
export function installFailureText(answered: boolean, failure?: { code?: string }): string | null {
  if (!answered) return requestCodeText('platform-timeout')
  return failure ? requestCodeText(failure.code) : null
}

export type BoxUpdates = BoxUpdateAgentState & {
  /**
   * What gates keys, the pointer and the phone: main's committed lock, or 'unknown' while this page has not heard from main
   * yet (a reloaded page must not take input during an install). 'unknown' shows nothing on the screen.
   */
  inputLock: 'installing' | 'rollback' | 'unknown' | null
  act: (action: BoxUpdateNoticeAction, version?: string) => void
  /** Install now from the notice failed: the localized reason, shown for a few seconds. */
  installFailure: string | null
}

/**
 * The renderer's half of the update client: tells the main process what the screen shows (it owns idle time and the
 * install decision), mirrors the agent's state, acknowledges the countdown notice and vouches for the screen when it ends,
 * and sends the trial heartbeat from this renderer's own timer.
 */
export function useBoxUpdates(api: BoxAPI, activity: BoxActivityContext): BoxUpdates {
  const [state, setState] = useState<BoxUpdateAgentState>(NONE)
  const [unsent, setUnsent] = useState<{ version: string } | null>(null)
  const [installFailure, setInstallFailure] = useState<string | null>(null)
  const [heard, setHeard] = useState(false)
  const latest = useRef(activity)
  latest.current = activity

  useEffect(() => watchAgentState(api, setState, () => setHeard(true)), [api])

  useEffect(() => {
    api.reportActivity(activity)
  }, [api, activity.session, activity.screen, activity.background]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const timer = setInterval(() => api.reportActivity(latest.current), ACTIVITY_REFRESH_MS)
    return () => clearInterval(timer)
  }, [api])

  const countdown = state.notice?.kind === 'countdown' && !state.notice.engaged ? state.notice.id : null
  const witness = useRef<ReturnType<typeof createNoticeWitness> | null>(null)
  witness.current ??= createNoticeWitness(api, () => latest.current)
  useEffect(() => {
    if (countdown === null) return
    let second = 0
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(() => witness.current?.painted(countdown)) })
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second) }
  }, [api, countdown])
  useEffect(() => api.onQuietCheck((request, notice) => witness.current?.asked(request, notice)), [api])

  const stops = useRef(new Set<() => void>())
  useEffect(() => () => { for (const stop of stops.current) stop() }, [])
  const act = useCallback((action: BoxUpdateNoticeAction, version?: string) => {
    sendTracked(stops.current, api, action, version, (answered, failure) => {
      if (action === 'later' && version !== undefined) setUnsent(answered ? null : { version })
      if (action === 'install-now') setInstallFailure(installFailureText(answered, failure))
    })
  }, [api])
  useEffect(() => {
    if (installFailure === null) return
    const timer = setTimeout(() => setInstallFailure(null), INSTALL_FAILURE_SHOWN_MS)
    return () => clearTimeout(timer)
  }, [installFailure])

  useEffect(() => {
    if (!state.trial) return
    return startHeartbeat(api)
  }, [api, state.trial])

  return { ...state, inputLock: heard ? state.committed : 'unknown', postponeError: state.postponeError ?? unsent, installFailure, act }
}
