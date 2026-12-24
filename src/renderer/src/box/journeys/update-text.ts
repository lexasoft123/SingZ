import type { BoxPlatformCommandType, BoxPlatformSnapshot, BoxUpdateRollback } from '../../../../shared/box-contract'
import { journeyEnglish, tJourney, type JourneyKey } from './i18n'

const known = (key: string): key is JourneyKey => Object.hasOwn(journeyEnglish, key)

export const UPDATE_COMMANDS: readonly BoxPlatformCommandType[] = [
  'update-check', 'update-stage', 'update-install', 'update-postpone', 'update-retry', 'rollback', 'rollback-ack', 'set-install-policy'
]

/** One line for a request code of interface D.7 (or one of this app's own guard codes); unknown codes get a generic line plus the code. */
export function requestCodeText(code: string | undefined): string {
  const key = `journey.update.code.${code ?? ''}`
  return known(key) ? tJourney(key) : tJourney('journey.update.codeUnknown', { code: code ?? 'unknown' })
}

/** A failed command's text: update commands show the localized line for their code, others keep the message they came with. */
export function commandFailureText(command: BoxPlatformCommandType, code: string | undefined, message: string): string {
  return UPDATE_COMMANDS.includes(command) && code !== undefined ? requestCodeText(code) : message
}

/** Staging error (`update.error.code`). */
export function stagingErrorText(error: NonNullable<BoxPlatformSnapshot['update']['error']>): string {
  const key = `journey.update.error.${error.code}`
  return known(key) ? tJourney(key) : tJourney('journey.update.codeUnknown', { code: error.code })
}

export function rollbackReasonText(rollback: BoxUpdateRollback): string {
  const key = `journey.update.reason.${rollback.reason}`
  return known(key) ? tJourney(key) : tJourney('journey.update.codeUnknown', { code: rollback.reason })
}

/** Root `reason` of an `unavailable` snapshot (interface C.3c) as a known code, or `unknown` for anything the updater is not documented to send. */
export function unavailableReasonCode(reason: string | undefined): 'not-adopted' | 'no-keys' | 'unsafe-state-dir' | 'unknown' {
  if (reason === 'not adopted') return 'not-adopted'
  return reason === 'no-keys' || reason === 'unsafe-state-dir' ? reason : 'unknown'
}

/** A readable line for the three reasons the updater sends, a generic one otherwise; the host's own text is never shown. */
export function unavailableReasonText(reason: string | undefined): string {
  return tJourney(`journey.update.unavailable.${unavailableReasonCode(reason)}`)
}

/**
 * The version the Box is moving to. In `rollback` the wire carries no `version` (C.3c); the target is the restored
 * `previous` version, or the version the rollback block names.
 */
export function targetVersion(update: BoxPlatformSnapshot['update']): string | undefined {
  if (update.state === 'rollback') return update.previous?.version ?? update.rollback?.restoredVersion
  return update.version
}

export function stepText(step: NonNullable<BoxPlatformSnapshot['update']['progress']>['step']): string {
  return tJourney(`journey.update.step.${step}`)
}

export function deferredText(deferred: NonNullable<BoxPlatformSnapshot['update']['deferred']>): string {
  return tJourney(`journey.update.deferred.${deferred.reason}`)
}

export function blockedText(blocked: NonNullable<BoxPlatformSnapshot['update']['blocked']>): string {
  return tJourney(`journey.update.blocked.${blocked.reason}`, { version: blocked.version })
}

export function lastCheckText(lastCheck: BoxPlatformSnapshot['update']['lastCheck']): string {
  return lastCheck ? tJourney(`journey.update.lastCheck.${lastCheck.result}`) : tJourney('journey.update.never')
}

/** Progress as a share (0-100) when the host reports both byte counts; null when it only names a step. */
export function progressPercent(progress: BoxPlatformSnapshot['update']['progress']): number | null {
  if (!progress || progress.doneBytes === undefined || progress.totalBytes === undefined || progress.totalBytes <= 0) return null
  return Math.max(0, Math.min(100, Math.floor(progress.doneBytes / progress.totalBytes * 100)))
}

/** Which of S23 (summary), S24 (progress) or S25 (recovery) the snapshot calls for. */
export type UpdateScreen = 'summary' | 'progress' | 'recovery'
export function updateScreen(snapshot: BoxPlatformSnapshot | null): UpdateScreen {
  const update = snapshot?.update
  if (!update) return 'summary'
  if (update.state === 'rollback' || update.state === 'installing' || update.state === 'trial') return 'progress'
  if (update.rollback && !update.rollback.acknowledged) return 'recovery'
  if (update.state === 'staging') return 'progress'
  return 'summary'
}
