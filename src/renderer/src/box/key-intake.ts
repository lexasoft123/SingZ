import { inputSourceFor, NOTICE_KEYS } from './update-client'

export interface KeyIntakeState {
  /** The install notice is on screen as a countdown or prompt. */
  noticeOpen: boolean
  /** The host is installing or rolling back: no key reaches any screen. */
  committed: boolean
  /** Tells main somebody pressed a key (`'notice'` for the notice's own keys). */
  report: (source?: 'notice') => void
}

/**
 * The first thing every key does, before the remote gate or any screen sees it. The report to main comes FIRST: moving the
 * notice's buttons, and OK on one of them, stops the automatic install even when the press then does nothing (a repeat the
 * gate consumes, a key with no enabled target, a locked screen). Then the keys that must go no further are consumed.
 * Returns `'blocked'` when the key was consumed here.
 */
export function intakeKey(
  state: KeyIntakeState, event: { key: string; preventDefault(): void; stopPropagation(): void }
): 'blocked' | 'continue' {
  state.report(inputSourceFor(state.noticeOpen, event.key))
  if (state.committed || (state.noticeOpen && !NOTICE_KEYS.has(event.key))) {
    event.preventDefault()
    event.stopPropagation()
    return 'blocked'
  }
  return 'continue'
}
