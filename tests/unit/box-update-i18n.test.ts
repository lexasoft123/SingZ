import { describe, expect, it } from 'vitest'
import {
  journeyChinese, journeyEnglish, journeyRussian, type JourneyKey
} from '../../src/renderer/src/box/journeys/i18n'
import { rollbackReasonText, requestCodeText, stagingErrorText } from '../../src/renderer/src/box/journeys/update-text'

// The lists below are copied from interface D.5 and D.7, not read from the dictionaries: a missing string must fail here.
const STATES = ['unavailable', 'idle', 'checking', 'available', 'staging', 'staged', 'installing', 'trial', 'rollback', 'error']
const STEPS = ['download', 'verify', 'load', 'stop', 'switch', 'start', 'health', 'restore']
const DEFERRED = ['postponed', 'confirm', 'busy', 'window']
const BLOCKED = ['failed-version', 'host-level', 'contract-level']
const LAST_CHECK = ['update', 'none', 'error']
/** The updater's final list of level 2 refusal codes (failed responses). Exactly these; the test below pins the list. */
const UPDATER_REFUSAL_CODES = [
  'invalid-request', 'unsupported-command', 'invalid-state', 'version-mismatch', 'not-idle', 'app-not-ready', 'policy-confirm',
  'postponed', 'failed-version', 'no-previous', 'load-failed'
]
// Texts kept for codes older updater builds or this app's rollback texts use; no longer part of the updater's list.
const REQUEST_CODES = [...UPDATER_REFUSAL_CODES, 'low-disk', 'snapshot-too-large', 'internal']
// Codes this app raises itself before or instead of asking the host.
const LOCAL_CODES = ['not-ready', 'unsupported', 'unavailable', 'playback-active', 'playback-unknown', 'update-committed', 'platform-timeout', 'platform-error', 'invalid-response', 'invalid-input', 'already-requested']
const STAGING_ERRORS = [
  'network', 'manifest-invalid', 'unsupported-schema', 'signature-invalid', 'wrong-target', 'wrong-channel', 'downgrade',
  'version-conflict', 'host-level', 'contract-level', 'archive-size', 'archive-hash', 'low-disk', 'snapshot-too-large', 'internal', 'load-failed', 'image-id-mismatch'
]
// Root `reason` of an unavailable snapshot (interface C.3c): the three the updater sends, plus the generic line.
const UNAVAILABLE_REASONS = ['not-adopted', 'no-keys', 'unsafe-state-dir', 'unknown']
const ROLLBACK_REASONS = ['audio-start-failed', 'not-ready', 'wrong-version', 'app-restarts', 'heartbeat-lost', 'interrupted', 'updater-restarted', 'manual', 'stop-failed', 'snapshot-failed', 'low-disk', 'switch-failed']

const required = (): string[] => [
  ...STATES.map(state => `journey.system.${state}`),
  ...STEPS.map(step => `journey.update.step.${step}`),
  ...DEFERRED.map(reason => `journey.update.deferred.${reason}`),
  ...BLOCKED.map(reason => `journey.update.blocked.${reason}`),
  ...LAST_CHECK.map(result => `journey.update.lastCheck.${result}`),
  ...[...REQUEST_CODES, ...LOCAL_CODES].map(code => `journey.update.code.${code}`),
  ...STAGING_ERRORS.map(code => `journey.update.error.${code}`),
  ...ROLLBACK_REASONS.map(reason => `journey.update.reason.${reason}`),
  ...UNAVAILABLE_REASONS.map(reason => `journey.update.unavailable.${reason}`),
  'journey.update.notice.title', 'journey.update.notice.body', 'journey.update.notice.engagedTitle', 'journey.update.notice.engagedBody', 'journey.update.notice.updated', 'journey.update.later',
  'journey.update.installNow', 'journey.update.retry', 'journey.update.acknowledge', 'journey.update.recovery.title',
  'journey.update.recovery.failed', 'journey.update.recovery.restored', 'journey.update.recovery.stateRestored',
  'journey.update.recovery.stateKept', 'journey.update.codeUnknown', 'journey.dialog.rollbackLoses', 'journey.update.previous',
  'journey.update.policy', 'journey.update.policyAuto', 'journey.update.policyConfirm', 'journey.update.policySetAuto',
  'journey.update.policySetConfirm', 'journey.update.progressOf', 'journey.update.never',
  'journey.update.postponeError', 'journey.update.postponeUnreadable'
]

const dictionaries: Array<[string, Record<string, string>]> = [
  ['en', journeyEnglish as Record<string, string>], ['ru', journeyRussian as Record<string, string>], ['zh', journeyChinese as Record<string, string>]
]
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]!).sort()

describe('H M2 2.9 text', () => {
  it.each(dictionaries)('%s has a non-empty string for every state, step, reason, block and code of D.5 and D.7', (_name, dictionary) => {
    const missing = required().filter(key => typeof dictionary[key] !== 'string' || dictionary[key]!.trim() === '')
    expect(missing).toEqual([])
  })

  it('negative control: a dictionary with one key removed is reported by the same check', () => {
    const broken = { ...(journeyEnglish as Record<string, string>) }
    delete broken['journey.update.step.health']
    expect(required().filter(key => broken[key] === undefined)).toEqual(['journey.update.step.health'])
  })

  it('RU and ZH are translations, not copies of the English line, and keep every placeholder', () => {
    const [, english] = dictionaries[0]!
    for (const [name, dictionary] of dictionaries.slice(1)) {
      for (const key of required()) {
        expect(dictionary[key], `${name} ${key}`).not.toBe(english[key])
        expect(placeholders(dictionary[key]!), `${name} ${key} placeholders`).toEqual(placeholders(english[key]!))
      }
    }
    expect(journeyRussian['journey.update.step.health' as JourneyKey]).toMatch(/[А-Яа-я]/)
    expect(journeyChinese['journey.update.step.health' as JourneyKey]).toMatch(/[\u4e00-\u9fff]/)
  })

  it('says "version", not "system" or "boot", in the update strings of every language', () => {
    const updateKeys = required().filter(key => key.startsWith('journey.update.') || ['journey.system.idle', 'journey.system.available', 'journey.system.staged', 'journey.system.installing', 'journey.system.rollback', 'journey.system.checking', 'journey.system.staging', 'journey.system.target', 'journey.system.current', 'journey.system.status'].includes(key))
    for (const [name, dictionary] of dictionaries) {
      for (const key of updateKeys) {
        const text = dictionary[key] ?? ''
        expect(text, `${name} ${key}`).not.toMatch(/\bsystem\b|\bboot\b|систем|загрузк[аиу] систем|系统|基础系统/i)
      }
    }
    for (const [name, dictionary] of dictionaries) {
      for (const key of ['journey.dialog.installTitle', 'journey.dialog.rollbackTitle', 'journey.system.install', 'journey.system.rollbackAction']) {
        expect(dictionary[key], `${name} ${key}`).not.toMatch(/system|систем|系统/i)
      }
    }
  })

  it('keeps each line short enough for the 4K layouts', () => {
    for (const [name, dictionary] of dictionaries) {
      for (const key of required()) {
        const limit = key.includes('.code.') || key.includes('.error.') || key.includes('.reason.') || key.includes('.unavailable.') || key.includes('notice.body') || key.includes('deferred') || key.includes('blocked') || key.includes('recovery') || key.includes('rollbackLoses') || key.includes('postpone') ? 120 : 64
        expect(dictionary[key]!.length, `${name} ${key}`).toBeLessThanOrEqual(limit)
      }
    }
  })

  it('maps every code through the helpers and gives unknown codes one generic line plus the code', () => {
    for (const code of [...REQUEST_CODES, ...LOCAL_CODES]) expect(requestCodeText(code)).not.toContain('Unknown')
    expect(requestCodeText('brand-new-code')).toContain('brand-new-code')
    expect(requestCodeText(undefined)).toContain('unknown')
    expect(stagingErrorText({ code: 'archive-hash', at: 1 })).toBe(journeyEnglish['journey.update.error.archive-hash' as JourneyKey])
    expect(stagingErrorText({ code: 'something-new', at: 1 })).toContain('something-new')
    expect(rollbackReasonText({
      failedVersion: '0.27.0', restoredVersion: '0.26.1', reason: 'heartbeat-lost', at: 1, automatic: true, stateRestored: false, acknowledged: false
    })).toBe(journeyEnglish['journey.update.reason.heartbeat-lost' as JourneyKey])
  })
})

describe('low-disk has one text per field (request code, staging error, rollback reason)', () => {
  const field = (dictionary: Record<string, string>, kind: 'code' | 'error' | 'reason'): string => dictionary[`journey.update.${kind}.low-disk`]!

  it.each([['en', journeyEnglish], ['ru', journeyRussian], ['zh', journeyChinese]] as const)(
    'the S25 text in %s differs from the request and staging texts, and says the previous version runs again', (name, dictionary) => {
      const reason = field(dictionary, 'reason')
      expect(reason, name).not.toBe(field(dictionary, 'code'))
      expect(reason, name).not.toBe(field(dictionary, 'error'))
      expect(field(dictionary, 'code'), name).not.toBe(field(dictionary, 'error'))
      // Only the S25 line mentions going back; staging and request lines are about preparing or downloading.
      const back = { en: /previous version is running again/, ru: /прежняя версия/, zh: /上一版本/ }[name]
      expect(reason).toMatch(back)
      expect(field(dictionary, 'code')).not.toMatch(back)
      expect(field(dictionary, 'error')).not.toMatch(back)
    })

  it('the screens use the field-specific helper for each', () => {
    const rollback = { failedVersion: '0.27.0', restoredVersion: '0.26.1', reason: 'low-disk', at: 0, automatic: true, stateRestored: true, acknowledged: false }
    expect(rollbackReasonText(rollback)).toBe(journeyEnglish['journey.update.reason.low-disk'])
    expect(stagingErrorText({ code: 'low-disk', at: 0 })).toBe(journeyEnglish['journey.update.error.low-disk'])
    expect(requestCodeText('low-disk')).toBe(journeyEnglish['journey.update.code.low-disk'])
    expect(rollbackReasonText(rollback)).not.toBe(stagingErrorText({ code: 'low-disk', at: 0 }))
  })
})

describe('the updater refusal codes (round 3)', () => {
  it('are exactly the updater list, each with its own line in every language', () => {
    expect(UPDATER_REFUSAL_CODES).toEqual([
      'invalid-request', 'unsupported-command', 'invalid-state', 'version-mismatch', 'not-idle', 'app-not-ready', 'policy-confirm',
      'postponed', 'failed-version', 'no-previous', 'load-failed'
    ])
    for (const code of UPDATER_REFUSAL_CODES) {
      const key = `journey.update.code.${code}` as JourneyKey
      expect(journeyEnglish[key], `en ${code}`).toBeTruthy()
      expect(journeyRussian[key], `ru ${code}`).toMatch(/[А-Яа-я]/)
      expect(journeyChinese[key], `zh ${code}`).toMatch(/[\u4e00-\u9fff]/)
    }
  })
})
