import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parsePlatformAnswer, type SnapshotContext } from '../../src/main/box/platform-parse'
import { commandIssue, privateAddress } from '../../src/main/box/platform'
import { setLocale } from '../../src/shared/i18n/core'
import type { BoxPlatformSnapshot } from '../../src/shared/box-contract'
import { journeyEnglish, tJourney, type JourneyKey } from '../../src/renderer/src/box/journeys/i18n'
import { systemCommandIssue } from '../../src/renderer/src/box/journeys/model'
import { SystemPage } from '../../src/renderer/src/box/journeys/SystemPage'
import { NetworkPage } from '../../src/renderer/src/box/journeys/NetworkPage'
import { UpdateNotice } from '../../src/renderer/src/box/UpdateNotice'
import { commandFailureText, requestCodeText, unavailableReasonText } from '../../src/renderer/src/box/journeys/update-text'

/** The S23-S25 screens against the updater's own golden snapshots (tests/fixtures/box-platform). */
const context: SnapshotContext = { now: 1_766_000_000_000, privateInterfaces: () => [], privateAddress }
const fixture = (name: string): BoxPlatformSnapshot => {
  const raw = JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'box-platform', name), 'utf8')) as unknown
  const answer = parsePlatformAnswer(raw, { min: 1, max: 2 }, context)
  if (!answer.ok) throw new Error(`${name} did not parse`)
  return answer.snapshot
}
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const render = (snapshot: BoxPlatformSnapshot): string => renderToStaticMarkup(createElement(SystemPage, {
  snapshot, playbackActive: false, loading: false, error: null, busy: null,
  onRefresh: vi.fn(), onCommand: vi.fn(), onConfirm: vi.fn(), onBack: vi.fn()
}))
/** Button text as rendered, so a missing or extra action is told apart from a label that merely appears in a note. */
const hasButton = (html: string, key: JourneyKey): boolean => html.includes(`>${tJourney(key)}</button>`)
const LOCALES = ['en', 'ru', 'zh-CN'] as const

afterEach(() => setLocale('en'))

describe('S23 with a version that will not be staged (available + blocked)', () => {
  it.each(LOCALES)('shows the version and why, with no Prepare or Install action, in %s', (locale) => {
    setLocale(locale)
    const snapshot = fixture('level2-blocked.json')
    const html = render(snapshot)
    expect(html).toContain('0.28.0')
    expect(html).toContain('data-update-blocked="contract-level"')
    expect(html).toContain(tJourney('journey.update.blocked.contract-level', { version: '0.28.0' }))
    expect(hasButton(html, 'journey.system.stage')).toBe(false)
    expect(hasButton(html, 'journey.system.install')).toBe(false)
    expect(html).not.toContain('data-update-view="recovery"')
  })

  it.each([['en', 'will not be installed'], ['ru', 'не будет установлена'], ['zh-CN', '不会安装']] as const)(
    'both reasons a check can block with (host-level, contract-level) say "will not be installed" in %s', (locale, phrase) => {
      setLocale(locale)
      for (const reason of ['host-level', 'contract-level'] as const) {
        const line = tJourney(`journey.update.blocked.${reason}` as JourneyKey, { version: '0.28.0' })
        expect(line, `${locale} ${reason}`).toContain(phrase)
        expect(line).toContain('0.28.0')
      }
    })

  it('NC: the same snapshot without the blocked block offers Prepare', () => {
    const open = clone(fixture('level2-blocked.json'))
    delete open.update.blocked
    expect(hasButton(render(open), 'journey.system.stage')).toBe(true)
    expect(hasButton(render(fixture('level2-blocked.json')), 'journey.system.stage')).toBe(false)
  })

  it('refuses update-stage on it in the renderer guard and in the main-process guard, and update-stage works without the block', () => {
    const snapshot = fixture('level2-blocked.json')
    expect(systemCommandIssue('update-stage', snapshot, false)).toBe('invalid-state')
    expect(commandIssue({ type: 'update-stage', version: '0.28.0' }, snapshot, 'none')?.code).toBe('invalid-state')
    const open = clone(snapshot)
    delete open.update.blocked
    expect(systemCommandIssue('update-stage', open, false)).toBeNull()
    expect(commandIssue({ type: 'update-stage', version: '0.28.0' }, open, 'none')).toBeNull()
  })
})

describe('S25 after a rollback (staged + blocked failed version + rollback block)', () => {
  it.each(LOCALES)('opens recovery with Continue and Try again and offers no Install in %s', (locale) => {
    setLocale(locale)
    const html = render(fixture('level2-rollback-block.json'))
    expect(html).toContain('data-update-view="recovery"')
    expect(hasButton(html, 'journey.update.acknowledge')).toBe(true)
    expect(hasButton(html, 'journey.update.retry')).toBe(true)
    expect(hasButton(html, 'journey.system.install')).toBe(false)
    expect(hasButton(html, 'journey.update.later')).toBe(false)
  })

  it('after Continue the summary shows the failed version as blocked: Try again, no Install and no Later', () => {
    const acknowledged = clone(fixture('level2-rollback-block.json'))
    acknowledged.update.rollback!.acknowledged = true
    const html = render(acknowledged)
    expect(html).toContain('data-update-view="summary"')
    expect(html).toContain('data-update-blocked="failed-version"')
    expect(hasButton(html, 'journey.update.retry')).toBe(true)
    expect(hasButton(html, 'journey.system.install')).toBe(false)
    expect(hasButton(html, 'journey.update.later')).toBe(false)
  })

  it('NC: the same staged version without the failed-version block offers Install', () => {
    const open = clone(fixture('level2-rollback-block.json'))
    open.update.rollback!.acknowledged = true
    delete open.update.blocked
    const html = render(open)
    expect(hasButton(html, 'journey.system.install')).toBe(true)
    expect(hasButton(html, 'journey.update.later')).toBe(true)
  })

  it('refuses update-install for the failed version in both guards and allows update-retry and rollback-ack', () => {
    const snapshot = fixture('level2-rollback-block.json')
    expect(systemCommandIssue('update-install', snapshot, false)).toBe('invalid-state')
    expect(commandIssue({ type: 'update-install', version: '0.27.0' }, snapshot, 'none')?.code).toBe('invalid-state')
    expect(commandIssue({ type: 'update-retry', version: '0.27.0' }, snapshot, 'none')).toBeNull()
    expect(commandIssue({ type: 'rollback-ack', failedVersion: '0.27.0' }, snapshot, 'none')).toBeNull()
  })
})

describe('the rollback state has no version on the wire', () => {
  it('names the previous version as the target and never prints "not reported" for it', () => {
    const snapshot = fixture('level2-rollback.json')
    expect(snapshot.update.version).toBeUndefined()
    const html = render(snapshot)
    expect(html).toContain('<strong>0.26.0</strong>')
    expect(html).not.toContain(tJourney('journey.notReported'))
  })

  it('NC: with neither previous nor rollback data the target stays "not reported"', () => {
    const bare = clone(fixture('level2-rollback.json'))
    delete bare.update.previous
    expect(render(bare)).toContain(tJourney('journey.notReported'))
  })
})

describe('unavailable updates with a root reason', () => {
  const reasons = [['not adopted', 'not-adopted'], ['no-keys', 'no-keys'], ['unsafe-state-dir', 'unsafe-state-dir']] as const

  it.each(LOCALES.flatMap(locale => reasons.map(([reason, key]) => [locale, reason, key] as const)))(
    'shows a readable line for "%s" in %s and no update action',
    (locale, reason, key) => {
      setLocale(locale)
      const snapshot = clone(fixture('level2-unavailable.json'))
      snapshot.reason = reason
      const html = render(snapshot)
      const line = tJourney(`journey.update.unavailable.${key}` as JourneyKey)
      expect(html).toContain(line)
      expect(line).not.toBe(tJourney('journey.update.unavailable.unknown'))
      expect(html).not.toContain(`>${reason}<`)
      for (const action of ['journey.system.check', 'journey.system.stage', 'journey.system.install', 'journey.update.later',
        'journey.update.retry', 'journey.system.rollbackAction', 'journey.update.policySetConfirm', 'journey.update.policySetAuto'] as const) {
        expect(hasButton(html, action), action).toBe(false)
      }
    }
  )

  it('shows a generic line for a reason it does not know, never the raw text', () => {
    const snapshot = clone(fixture('level2-unavailable.json'))
    snapshot.reason = 'the-flux-capacitor-is-cold'
    const html = render(snapshot)
    expect(html).toContain(tJourney('journey.update.unavailable.unknown'))
    expect(html).not.toContain('flux-capacitor')
    expect(unavailableReasonText(undefined)).toBe(tJourney('journey.update.unavailable.unknown'))
    // A reason that spells an internal key must not select it by accident.
    expect(unavailableReasonText('unknown')).toBe(tJourney('journey.update.unavailable.unknown'))
  })

  it('has real RU and ZH lines, different from the English ones', () => {
    for (const [, key] of reasons) {
      setLocale('en')
      const english = tJourney(`journey.update.unavailable.${key}` as JourneyKey)
      for (const locale of ['ru', 'zh-CN'] as const) {
        setLocale(locale)
        expect(tJourney(`journey.update.unavailable.${key}` as JourneyKey), `${locale} ${key}`).not.toBe(english)
      }
    }
  })

  it('NC: an idle snapshot with the same capabilities shows the Check action', () => {
    const idle = fixture('level2-idle.json')
    expect(hasButton(render(idle), 'journey.system.check')).toBe(true)
    expect(hasButton(render(fixture('level2-unavailable.json')), 'journey.system.check')).toBe(false)
  })

  it('the guards refuse update-check on unavailable', () => {
    const snapshot = fixture('level2-unavailable.json')
    expect(systemCommandIssue('update-check', snapshot, false)).not.toBeNull()
    expect(commandIssue({ type: 'update-check' }, snapshot, 'none')?.code).toBe('unsupported')
  })
})

describe('host failures are shown by their code, never by the host\'s own English text', () => {
  const failure = (name: string): { code: string; error: string } =>
    JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'box-platform', name), 'utf8')) as { code: string; error: string }

  it.each(['level2-failure-not-idle.json', 'level2-failure-no-snapshot.json'])('%s: the line follows the code in EN, RU and ZH', (name) => {
    const { code, error } = failure(name)
    const english = commandFailureText('update-install', code, error)
    expect(english).toBe(requestCodeText(code))
    expect(english).not.toBe(error)
    setLocale('ru')
    const russian = commandFailureText('update-install', code, error)
    setLocale('zh-CN')
    const chinese = commandFailureText('update-install', code, error)
    expect(new Set([english, russian, chinese]).size).toBe(3)
    expect(russian).not.toContain(error)
    expect(chinese).not.toContain(error)
  })

  it('NC: a command without a code keeps the message it came with', () => {
    expect(commandFailureText('update-install', undefined, 'The host said so.')).toBe('The host said so.')
  })
})

describe('round 3 staged + update.error: the text is shown and Install stays available', () => {
  const failedStaged = (code: string): BoxPlatformSnapshot => {
    const snapshot = clone(fixture('level2-staged.json'))
    snapshot.update.error = { code, at: 1_765_999_000_000, version: '0.27.0' }
    return snapshot
  }
  it.each(LOCALES)('shows the localised text for every install failure code in %s and keeps the manual Install', (locale) => {
    setLocale(locale)
    for (const code of ['low-disk', 'snapshot-too-large', 'internal', 'load-failed']) {
      const html = render(failedStaged(code))
      const line = tJourney(`journey.update.error.${code}` as JourneyKey)
      expect(html, `${locale} ${code}`).toContain(line.replace(/&/g, '&amp;'))
      expect(hasButton(html, 'journey.system.install'), `${locale} ${code} offers Install`).toBe(true)
    }
    if (locale !== 'en') expect(tJourney('journey.update.error.snapshot-too-large' as JourneyKey)).not.toBe(journeyEnglish['journey.update.error.snapshot-too-large' as JourneyKey])
  })
})

describe('round 4 R-e S23 offers Install only when main would accept it, and says why when not', () => {
  const withIssue = (installIssue: string | null): string => renderToStaticMarkup(createElement(SystemPage, {
    snapshot: fixture('level2-staged.json'), playbackActive: false, installIssue, loading: false, error: null, busy: null,
    onRefresh: vi.fn(), onCommand: vi.fn(), onConfirm: vi.fn(), onBack: vi.fn()
  }))
  it.each(LOCALES)('no issue: Install is enabled in %s', (locale) => {
    setLocale(locale)
    const html = withIssue(null)
    expect(hasButton(html, 'journey.system.install')).toBe(true)
    expect(html).not.toContain('data-update-install-issue')
    const before = html.slice(0, html.indexOf(`>${tJourney('journey.system.install')}</button>`))
    expect(before.slice(before.lastIndexOf('<button'))).not.toContain('disabled')
  })
  it.each(LOCALES)('an issue from main disables Install and the screen says why in %s', (locale) => {
    setLocale(locale)
    for (const code of ['not-ready', 'playback-active', 'playback-unknown']) {
      const html = withIssue(code)
      const before = html.slice(0, html.indexOf(`>${tJourney('journey.system.install')}</button>`))
      expect(before.slice(before.lastIndexOf('<button')), code).toContain('disabled')
      expect(html).toContain(`data-update-install-issue="${code}"`)
      expect(html).toContain(requestCodeText(code).replace(/&/g, '&amp;'))
    }
  })
})

// Round 9 N2: the line for an Install now that did not go through is drawn, with or without a notice on screen.
describe('the failed Install now line', () => {
  const noticeProps = { onLater: vi.fn(), onInstallNow: vi.fn(), onSeen: vi.fn() }
  const countdown = { kind: 'countdown' as const, id: 1, version: '0.27.0', endsAt: 1_766_000_060_000, countdownMs: 60_000 }
  const markup = (props: Record<string, unknown>): string => renderToStaticMarkup(createElement(UpdateNotice, { ...noticeProps, notice: null, ...props } as never))
  it('shows the localized line when the notice has already closed', () => {
    const line = requestCodeText('platform-timeout')
    const html = markup({ installFailure: line })
    expect(html).toContain('data-surface-note="update-install-failed"')
    expect(html).toContain(line)
  })
  it('shows it beside a notice that is still up, and nothing when there is no failure', () => {
    const line = requestCodeText('playback-active')
    const both = markup({ notice: countdown, installFailure: line })
    expect(both).toContain(line)
    expect(both).toContain('data-surface="update-notice"')
    expect(markup({ installFailure: null })).not.toContain('update-install-failed')
  })
  it('says the saved choices could not be read when nobody chose Later, and that a choice could not be saved when somebody did', () => {
    const unreadable = markup({ postponeError: { version: '0.27.0', unreadable: true } })
    const chosen = markup({ postponeError: { version: '0.27.0' } })
    for (const locale of LOCALES) {
      setLocale(locale)
      const read = tJourney('journey.update.postponeUnreadable', { version: '0.27.0' })
      const save = tJourney('journey.update.postponeError', { version: '0.27.0' })
      expect(read).not.toBe(save)
      expect(markup({ postponeError: { version: '0.27.0', unreadable: true } }), locale).toContain(read.replace(/'/g, '&#x27;'))
      expect(markup({ postponeError: { version: '0.27.0' } }), locale).toContain(save.replace(/'/g, '&#x27;'))
      expect(markup({ postponeError: { version: '0.27.0', unreadable: true } }), locale).not.toContain(save.replace(/'/g, '&#x27;'))
    }
    setLocale('en')
    expect(unreadable).not.toBe(chosen)
    // Later is a choice of its own only where nobody has chosen it: on the unreadable file.
    expect(unreadable).toContain('data-focus="update-postpone-later"')
    expect(chosen).not.toContain('data-focus="update-postpone-later"')
    const app = readFileSync(join(__dirname, '..', '..', 'src', 'renderer', 'src', 'box', 'App.tsx'), 'utf8')
    expect(app).toContain("onLater={() => updates.act('later', updates.notice?.version ?? updates.postponeError?.version)}")
  })
  it('the app hands the hook\'s failure to the notice', () => {
    expect(readFileSync(join(__dirname, '..', '..', 'src', 'renderer', 'src', 'box', 'App.tsx'), 'utf8')).toContain('installFailure={updates.installFailure}')
  })
})

describe('round 11 R1 Back and the "controls are locked" text follow main\'s lock, mutations the phase just read', () => {
  const installing = (): BoxPlatformSnapshot => fixture('level2-installing.json')
  const system = (locked: boolean): string => renderToStaticMarkup(createElement(SystemPage, {
    snapshot: installing(), locked, playbackActive: false, loading: false, error: null, busy: null,
    onRefresh: vi.fn(), onCommand: vi.fn(), onConfirm: vi.fn(), onBack: vi.fn()
  }))
  const network = (locked: boolean): string => renderToStaticMarkup(createElement(NetworkPage, {
    snapshot: installing(), locked, loading: false, error: null, busy: null, now: 0, onRefresh: vi.fn(), onCommand: vi.fn(), onBack: vi.fn()
  }))
  const backDisabled = (html: string): boolean => /<button[^>]*data-journey-back[^>]*disabled|<button[^>]*disabled[^>]*data-journey-back/.test(html)

  it('a released lock over a cached installing answer: Back works and nothing claims the controls are locked', () => {
    expect(backDisabled(system(false))).toBe(false)
    expect(backDisabled(network(false))).toBe(false)
    expect(system(false)).not.toContain(tJourney('journey.system.committed'))
    // A mutation still checks the phase that was read.
    expect(hasButton(system(false), 'journey.system.rollbackAction')).toBe(false)
  })

  it('NC: with main holding the lock, Back is disabled and the text is shown', () => {
    expect(backDisabled(system(true))).toBe(true)
    expect(backDisabled(network(true))).toBe(true)
    expect(system(true)).toContain(tJourney('journey.system.committed'))
  })

  it('the recovery view\'s Back follows the same lock', () => {
    const recovery = (locked: boolean): string => renderToStaticMarkup(createElement(SystemPage, {
      snapshot: fixture('level2-rollback-block.json'), locked, playbackActive: false, loading: false, error: null, busy: null,
      onRefresh: vi.fn(), onCommand: vi.fn(), onConfirm: vi.fn(), onBack: vi.fn()
    }))
    expect(recovery(true)).toContain('data-update-view="recovery"')
    expect(backDisabled(recovery(true))).toBe(true)
    expect(backDisabled(recovery(false))).toBe(false)
  })

  it('the hub hands both pages main\'s lock', () => {
    const hub = readFileSync(join(__dirname, '..', '..', 'src', 'renderer', 'src', 'box', 'journeys', 'JourneyHub.tsx'), 'utf8')
    expect(hub.match(/locked=\{committedByMain !== null\}/g)).toHaveLength(2)
  })
})
