import { Button } from '@singz/ui'
import { useEffect, useRef, useState } from 'react'
import type { BoxUpdateNotice } from '../../../shared/box-contract'
import { tJourney } from './journeys/i18n'
import './update-notice.css'

/** The 60 s install notice (interface F.3) and the one-time "Updated to version X" line. */
export function UpdateNotice({ installFailure, ...rest }: Parameters<typeof UpdateNoticeBody>[0] & {
  /** Install now from the notice did not go through: why, in the localized line for it (shown whatever else is on screen). */
  installFailure?: string | null
}) {
  return <>
    {installFailure ? <div className="box-update-toast" role="alert" data-surface-note="update-install-failed">{installFailure}</div> : null}
    <UpdateNoticeBody {...rest} />
  </>
}

function UpdateNoticeBody({ notice, postponeError, onLater, onInstallNow, onSeen, onRetryLater }: {
  notice: BoxUpdateNotice | null
  /** Either the host did not confirm Later (Try again delivers it) or the saved choices could not be read (Try again reads
   * them; Later is offered as a choice of its own). The version does not install by itself meanwhile. */
  postponeError?: { version: string; unreadable?: true } | null
  onLater: () => void
  onInstallNow: () => void
  onSeen: () => void
  onRetryLater?: () => void
}) {
  const [now, setNow] = useState(() => Date.now())
  const kind = notice?.kind
  useEffect(() => {
    if (kind !== 'countdown') return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [kind])
  // Where focus was before the countdown took it (its own button grabs focus as it mounts, so the last control outside it is
  // tracked as focus moves); given back when the countdown goes away without an install.
  const outside = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const track = (event: FocusEvent): void => {
      const target = event.target
      if (target instanceof HTMLElement && !target.closest('[data-surface="update-notice"], [data-surface="update-postpone-error"]')) outside.current = target
    }
    document.addEventListener('focusin', track)
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body) outside.current = active
    return () => document.removeEventListener('focusin', track)
  }, [])
  useEffect(() => {
    if (kind !== 'countdown') return
    return () => {
      const target = outside.current
      // After the notice unmounts the browser parks focus on the body; put it back where the person was.
      queueMicrotask(() => {
        const current = document.activeElement
        if (target?.isConnected && (!current || current === document.body)) target.focus({ preventScroll: true })
      })
    }
  }, [kind])
  useEffect(() => {
    if (kind !== 'updated') return
    const timer = setTimeout(onSeen, 8000)
    return () => clearTimeout(timer)
  }, [kind, onSeen])
  if (!notice && postponeError) {
    return <section className="box-update-notice" role="alert" data-surface="update-postpone-error">
      <div><p>{tJourney(postponeError.unreadable ? 'journey.update.postponeUnreadable' : 'journey.update.postponeError', { version: postponeError.version })}</p></div>
      <div className="box-update-notice-actions">
        <Button autoFocus data-journey-primary data-focus="update-postpone-retry" onClick={onRetryLater}>{tJourney('journey.update.retry')}</Button>
        {postponeError.unreadable && <Button data-focus="update-postpone-later" onClick={onLater}>{tJourney('journey.update.later')}</Button>}
      </div>
    </section>
  }
  if (!notice) return null
  if (notice.kind === 'updated') {
    return <div className="box-update-toast" role="status" data-surface-note="update-updated">
      {tJourney('journey.update.notice.updated', { version: notice.version })}
    </div>
  }
  const seconds = Math.max(0, Math.ceil((notice.endsAt - now) / 1000))
  // Once somebody moved between the buttons nothing counts down any more: the prompt only waits for a choice.
  return <section className="box-update-notice" role="dialog" aria-modal="false" aria-labelledby="box-update-notice-title" data-surface="update-notice" data-engaged={notice.engaged ? 'true' : undefined}>
    <div>
      <h2 id="box-update-notice-title">{notice.engaged
        ? tJourney('journey.update.notice.engagedTitle', { version: notice.version })
        : tJourney('journey.update.notice.title', { version: notice.version, seconds })}</h2>
      <p>{tJourney(notice.engaged ? 'journey.update.notice.engagedBody' : 'journey.update.notice.body')}</p>
    </div>
    <div className="box-update-notice-actions">
      <Button autoFocus data-journey-primary data-focus="update-notice-later" onClick={onLater}>{tJourney('journey.update.later')}</Button>
      <Button variant="primary" data-focus="update-notice-install" onClick={onInstallNow}>{tJourney('journey.update.installNow')}</Button>
    </div>
  </section>
}
