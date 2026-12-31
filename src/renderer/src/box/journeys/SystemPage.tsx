import { Button } from '@singz/ui'
import type { BoxPlatformSnapshot } from '../../../../shared/box-contract'
import { formatBytes, updateStateLabel } from './format'
import { tJourney } from './i18n'
import { systemCommandIssue, type SystemCommand } from './model'
import {
  blockedText, deferredText, lastCheckText, progressPercent, requestCodeText, rollbackReasonText, stagingErrorText, stepText, targetVersion,
  unavailableReasonCode, unavailableReasonText, updateScreen
} from './update-text'
import type { PlatformCommand, PlatformRequest } from './usePlatform'
import { ErrorNotice, LoadingNotice, PageFrame } from './ui'

/**
 * S23 (versions and what is waiting), S24 (progress of staging, installing and the trial) and S25 (recovery after a
 * rollback) are three views of the one System page, picked from the host snapshot.
 */
export function SystemPage({ snapshot, playbackActive, songLoaded = playbackActive, installIssue = null, locked = false, loading, error, busy, onRefresh, onCommand, onConfirm, onBack }: {
  snapshot: BoxPlatformSnapshot | null
  playbackActive: boolean
  songLoaded?: boolean
  /** Main's own answer to "would a manual Install be accepted": the screen offers Install only when it would, and says why when not. */
  installIssue?: string | null
  /** Main holds the screen locked for an install or rollback. */
  locked?: boolean
  loading: boolean
  error: string | null
  busy: PlatformCommand | null
  onRefresh: () => void
  onCommand: (command: PlatformRequest) => void
  onConfirm: (confirmation: { kind: 'update-install'; version: string } | { kind: 'rollback'; version: string; keepsState: boolean } | { kind: 'reboot' }) => void
  onBack: () => void
}) {
  const issue = (command: SystemCommand): boolean => systemCommandIssue(command, snapshot, playbackActive, songLoaded) !== null
  const update = snapshot?.update
  const phase = update?.state
  // Navigation and the "controls are locked" text follow main's one lock; a mutation still checks the phase just read.
  const committed = phase === 'installing' || phase === 'rollback'
  const screen = updateScreen(snapshot)
  const staged = phase === 'staged' && update?.version !== undefined && !update.blocked
  const stagedVersion = update?.version ?? ''
  const percent = progressPercent(update?.progress)
  const hostError = update?.error ? stagingErrorText(update.error) : null
  // Level 2 `unavailable` (not adopted, no keys, unsafe state): one readable line, no update actions (interface C.3c).
  const unavailable = !!snapshot?.available && (snapshot.contract ?? 1) >= 2 && phase === 'unavailable'
  const rawReason = unavailable ? null : snapshot?.reason ?? null
  const target = update ? targetVersion(update) : undefined
  const canPrepare = phase === 'available' && !update?.blocked
  const checkShown = phase === 'idle' || phase === 'error'
  const notes = <>
    {!snapshot?.available && <p className="journey-note">{tJourney('journey.system.unsupported')}</p>}
    {unavailable && <p className="journey-note" data-update-unavailable={unavailableReasonCode(snapshot?.reason)}>{unavailableReasonText(snapshot?.reason)}</p>}
    {snapshot?.available && !snapshot.capabilities.updates && !unavailable && <p className="journey-note">{tJourney('journey.system.unsupported')}</p>}
    {songLoaded && <div className="journey-alert">{tJourney('journey.playbackActive')}</div>}
    {staged && installIssue !== null && !songLoaded && <p className="journey-note" data-update-install-issue={installIssue}>{requestCodeText(installIssue)}</p>}
  </>

  if (screen === 'recovery' && update?.rollback) {
    const { rollback } = update
    const canRetry = update.blocked?.reason === 'failed-version' && update.blocked.version === rollback.failedVersion
    return <PageFrame title={tJourney('journey.update.recovery.title')} subtitle={tJourney('journey.system.subtitle')} onBack={onBack} backDisabled={locked}>
      <ErrorNotice error={error} />
      <div className="journey-status-block" role="status" data-update-view="recovery">
        <strong>{tJourney('journey.update.recovery.failed', { version: rollback.failedVersion })}</strong>
        <span>{rollbackReasonText(rollback)}</span>
        <span>{tJourney('journey.update.recovery.restored', { version: rollback.restoredVersion })}</span>
        <span>{rollback.stateRestored ? tJourney('journey.update.recovery.stateRestored') : tJourney('journey.update.recovery.stateKept')}</span>
      </div>
      <div className="journey-actions system-actions">
        <Button
          data-journey-primary variant="primary" disabled={busy !== null || issue('rollback-ack')}
          onClick={() => onCommand({ type: 'rollback-ack', failedVersion: rollback.failedVersion })}
        >{tJourney('journey.update.acknowledge')}</Button>
        {canRetry && <Button
          disabled={busy !== null || issue('update-retry')}
          onClick={() => onCommand({ type: 'update-retry', version: rollback.failedVersion })}
        >{tJourney('journey.update.retry')}</Button>}
      </div>
    </PageFrame>
  }

  if (screen === 'progress') {
    const step = update?.progress
    return <PageFrame title={tJourney('journey.system.title')} subtitle={tJourney('journey.system.subtitle')} onBack={onBack} backDisabled={locked}>
      <ErrorNotice error={error ?? hostError ?? rawReason} />
      <div className="journey-metrics">
        <div><span>{tJourney('journey.system.current')}</span><strong>{update?.currentVersion}</strong></div>
        <div><span>{tJourney('journey.system.target')}</span><strong>{target ?? tJourney('journey.notReported')}</strong></div>
        <div><span>{tJourney('journey.system.status')}</span><strong>{phase ? updateStateLabel(phase) : tJourney('journey.unavailable')}</strong></div>
      </div>
      <div className="journey-status-block" role="status" data-update-view="progress">
        <strong>{step ? stepText(step.step) : phase ? updateStateLabel(phase) : ''}</strong>
        {percent !== null && step && <>
          <div className="journey-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div style={{ width: `${percent}%` }} />
          </div>
          <span>{tJourney('journey.update.progressOf', { done: formatBytes(step.doneBytes ?? 0), total: formatBytes(step.totalBytes ?? 0) })}</span>
        </>}
      </div>
      {locked && <div className="journey-status-block" role="status"><strong>{tJourney('journey.system.committed')}</strong><span>{tJourney('journey.system.globalGuard')}</span></div>}
      <div className="journey-actions system-actions">
        <Button data-journey-primary disabled={loading || busy !== null} onClick={onRefresh}>{tJourney('journey.refresh')}</Button>
      </div>
    </PageFrame>
  }

  return <PageFrame title={tJourney('journey.system.title')} subtitle={tJourney('journey.system.subtitle')} onBack={onBack} backDisabled={locked}>
    <ErrorNotice error={error ?? hostError ?? rawReason} />
    <LoadingNotice active={loading && !snapshot} />
    <div className="journey-metrics" data-update-view="summary">
      <div><span>{tJourney(snapshot?.available ? 'journey.system.current' : 'journey.system.applicationVersion')}</span><strong>{update?.currentVersion ?? tJourney('journey.notReported')}</strong></div>
      <div><span>{tJourney('journey.system.target')}</span><strong>{target ?? tJourney('journey.notReported')}</strong></div>
      <div><span>{tJourney('journey.system.status')}</span><strong>{phase ? updateStateLabel(phase) : tJourney('journey.unavailable')}</strong></div>
      {update?.previous && <div><span>{tJourney('journey.update.previous')}</span><strong>{update.previous.version}</strong></div>}
      {update?.channel && <div><span>{tJourney('journey.update.lastCheck')}</span><strong>{lastCheckText(update.lastCheck)}</strong></div>}
    </div>
    {notes}
    {update?.deferred && <p className="journey-note" data-update-deferred={update.deferred.reason}>{deferredText(update.deferred)}</p>}
    {update?.blocked && <div className="journey-alert" data-update-blocked={update.blocked.reason}>{blockedText(update.blocked)}</div>}
    <p className="journey-note">{tJourney('journey.system.playbackGuard')}</p>
    {update?.policy && <p className="journey-note" data-update-policy={update.policy.install}>
      {tJourney('journey.update.policy')}: {tJourney(update.policy.install === 'auto' ? 'journey.update.policyAuto' : 'journey.update.policyConfirm')}
    </p>}
    <div className="journey-actions system-actions">
      {checkShown && <Button
        data-journey-primary variant="primary" disabled={busy !== null || issue('update-check')} onClick={() => onCommand({ type: 'update-check' })}
      >{tJourney('journey.system.check')}</Button>}
      {canPrepare && <Button data-journey-primary variant="primary" disabled={busy !== null || issue('update-stage')} onClick={() => onCommand({ type: 'update-stage', version: stagedVersion })}>
        {tJourney('journey.system.stage')}
      </Button>}
      {staged && <Button data-journey-primary variant="primary" disabled={busy !== null || issue('update-install') || installIssue !== null} data-install-issue={installIssue ?? undefined} onClick={() => onConfirm({ kind: 'update-install', version: stagedVersion })}>
        {tJourney('journey.system.install')}
      </Button>}
      {staged && !update?.deferred && <Button disabled={busy !== null || issue('update-postpone')} onClick={() => onCommand({ type: 'update-postpone', version: stagedVersion })}>
        {tJourney('journey.update.later')}
      </Button>}
      {update?.blocked?.reason === 'failed-version' && <Button disabled={busy !== null || issue('update-retry')} onClick={() => onCommand({ type: 'update-retry', version: update.blocked!.version })}>
        {tJourney('journey.update.retry')}
      </Button>}
      {update?.policy && !unavailable && <Button
        disabled={busy !== null || issue('set-install-policy')}
        onClick={() => onCommand({ type: 'set-install-policy', policy: update.policy!.install === 'auto' ? 'confirm' : 'auto' })}
      >{tJourney(update.policy.install === 'auto' ? 'journey.update.policySetConfirm' : 'journey.update.policySetAuto')}</Button>}
      {!committed && !unavailable && <Button disabled={busy !== null || issue('rollback')} onClick={() => update?.previous && onConfirm({ kind: 'rollback', version: update.previous.version, keepsState: update.previous.keepsState })}>{tJourney('journey.system.rollbackAction')}</Button>}
      {!committed && <Button disabled={busy !== null || issue('reboot')} onClick={() => onConfirm({ kind: 'reboot' })}>{tJourney('journey.system.reboot')}</Button>}
      <Button data-journey-primary={(!checkShown && !canPrepare && !staged) || undefined} disabled={loading || busy !== null} onClick={onRefresh}>{tJourney('journey.refresh')}</Button>
    </div>
  </PageFrame>
}
