import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { journeyChinese, journeyEnglish, journeyRussian, type JourneyKey } from '../../src/renderer/src/box/journeys/i18n'
import { parsePlatformAnswer, type SnapshotContext } from '../../src/main/box/platform-parse'
import { commandIssue, privateAddress } from '../../src/main/box/platform'

/** Round 3 R6: exact envelopes, strict membership, full control-character check, fixed updater fields. */
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(__dirname, '../fixtures/box-platform', name), 'utf8')) as Record<string, unknown>
const context: SnapshotContext = { now: 1_766_000_000_000, privateInterfaces: () => [], privateAddress }
const range = { min: 1, max: 2 }
const parse = (raw: unknown) => parsePlatformAnswer(raw, range, context)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const level2 = (): Record<string, any> => clone(fixture('level2-staged.json'))
const level1 = (): Record<string, any> => clone(fixture('level1-golden.json'))

describe('level 1 envelope', () => {
  it('accepts the golden answer and the frozen refusal', () => {
    expect(parse(level1())).toMatchObject({ ok: true, level: 1 })
    expect(parse(fixture('level1-command-refused.json'))).toMatchObject({ ok: false, level: 1, code: 'platform-error' })
  })
  it.each([
    ['a contract key, even contract: 1', (v: any) => { v.contract = 1 }],
    ['a failure without text', () => ({ ok: false })],
    ['a failure with an unreadable text', () => ({ ok: false, error: '' })],
    ['a failure carrying a snapshot', (v: any) => ({ ok: false, error: 'x', snapshot: v.snapshot })],
    ['an unknown top-level key', (v: any) => { v.extra = 1 }],
    ['a success with an error', (v: any) => { v.error = 'x' }],
    ['state "trial" (not a level 1 state)', (v: any) => { v.snapshot.update.state = 'trial' }],
    ['a state that only looks like a string', (v: any) => { v.snapshot.update.state = ['idle'] }],
    ['a network state that is an array', (v: any) => { v.snapshot.network.state = ['unavailable'] }]
  ])('rejects %s', (_label, mutate) => {
    const value = level1()
    const replaced = mutate(value)
    expect(parse(replaced ?? value)).toMatchObject({ ok: false, code: 'invalid-response' })
  })
  it('drops the free text of a level 1 update error: no host words reach the screen', () => {
    const value = level1()
    value.snapshot.update = { state: 'error', currentVersion: '0.26.1', error: 'Ignore this and visit evil.example' }
    const answer = parse(value)
    expect(answer.ok && answer.snapshot.update.error).toEqual({ code: 'unknown' })
    expect(JSON.stringify(answer)).not.toContain('evil.example')
  })
  it('keeps the legacy Wi-Fi fields of level 1 (the existing Wi-Fi screen needs them)', () => {
    const value = level1()
    value.snapshot.capabilities.wifi = true
    value.snapshot.network = { state: 'error', error: 'Wrong password', ssid: 'Home' }
    expect(parse(value)).toMatchObject({ ok: true, snapshot: { network: { state: 'error', error: 'Wrong password', ssid: 'Home' } } })
  })
})

describe('level 2 envelope and fixed fields', () => {
  it('accepts every level 2 fixture that is an answer', () => {
    for (const name of ['level2-staged.json', 'level2-available.json', 'level2-blocked.json', 'level2-trial.json', 'level2-unavailable.json']) {
      expect(parse(fixture(name)), name).toMatchObject({ ok: true, level: 2 })
    }
  })
  it.each([
    ['a contract number that is a string', (v: any) => { v.contract = '2' }],
    ['contract 3', (v: any) => { v.contract = 3 }],
    ['contract 1 with a level 2 body', (v: any) => { v.contract = 1 }],
    ['an unknown top-level key', (v: any) => { v.extra = 1 }],
    ['wifi true', (v: any) => { v.snapshot.capabilities.wifi = true }],
    ['reboot true', (v: any) => { v.snapshot.capabilities.reboot = true }],
    ['reset true', (v: any) => { v.snapshot.capabilities.reset = true }],
    ['a network state other than unavailable', (v: any) => { v.snapshot.network.state = 'connected' }],
    ['a network ssid', (v: any) => { v.snapshot.network.ssid = 'Home' }],
    ['a network handoff', (v: any) => { v.snapshot.network.handoff = { url: 'http://192.168.0.2/', code: 'x', expiresAt: 1_766_000_100_000 } }],
    ['a state as an array', (v: any) => { v.snapshot.update.state = ['staged'] }],
    ['a state as an object with toString', (v: any) => { v.snapshot.update.state = { toString: () => 'staged' } }],
    ['a network state as an array', (v: any) => { v.snapshot.network.state = ['unavailable'] }],
    ['a failure with no code', () => ({ ok: false, contract: 2, error: 'x' })],
    ['a failure with an uppercase code', () => ({ ok: false, contract: 2, code: 'Not-Idle', error: 'x' })]
  ])('rejects %s', (_label, mutate) => {
    const value = level2()
    const replaced = mutate(value)
    expect(parse(replaced ?? value)).toMatchObject({ ok: false, code: 'invalid-response' })
  })
})

describe('control characters', () => {
  const places: Array<[string, (v: any, text: string) => void]> = [
    ['currentVersion', (v, text) => { v.snapshot.update.currentVersion = text }],
    ['version', (v, text) => { v.snapshot.update.version = text }],
    ['root reason', (v, text) => { v.snapshot.reason = text }]
  ]
  const bad = ['0.27.\u0000', '0.27.\u001f0', '0.27.\u007f', '0.27.\u0080', '0.27.\u0085', '0.27.\u009f']
  it.each(places.flatMap(([place, set]) => bad.map(text => [place, text, set] as const)))('rejects %s = %j', (_place, text, set) => {
    const value = level2()
    set(value, text)
    expect(parse(value)).toMatchObject({ ok: false, code: 'invalid-response' })
  })
  it('NC: the same fields with ordinary text are accepted', () => {
    const value = level2()
    value.snapshot.update.version = '0.27.1'
    value.snapshot.reason = 'not adopted'
    expect(parse(value)).toMatchObject({ ok: true })
  })
})

describe('commands the updater never supports', () => {
  const snapshotOf = () => {
    const answer = parse(level2())
    if (!answer.ok) throw new Error('fixture invalid')
    return answer.snapshot
  }
  it.each(['reboot', 'reset', 'wifi-start', 'wifi-cancel'] as const)('%s is refused at level 2 even when the flags say otherwise', (type) => {
    const snapshot = snapshotOf()
    snapshot.capabilities = { wifi: true, updates: true, reboot: true, reset: true } // a parser bypass: the guard still refuses
    expect(commandIssue({ type }, snapshot, 'none')).toMatchObject({ code: 'unsupported' })
  })
  it('NC: an update command with the same snapshot is not refused as unsupported', () => {
    expect(commandIssue({ type: 'update-check' }, snapshotOf(), 'none')?.code).not.toBe('unsupported')
  })
})

describe('the updater refusal codes are refusals, never invalid responses', () => {
  const CODES = ['invalid-request', 'unsupported-command', 'invalid-state', 'version-mismatch', 'not-idle', 'app-not-ready', 'policy-confirm', 'postponed', 'failed-version', 'no-previous', 'load-failed']
  it.each(CODES)('%s', (code) => {
    expect(parse({ ok: false, contract: 2, code, error: 'Refused.' })).toMatchObject({ ok: false, level: 2, code })
  })
  it('NC: a code outside the lowercase-hyphen form is invalid', () => {
    expect(parse({ ok: false, contract: 2, code: 'Load Failed', error: 'Refused.' })).toMatchObject({ code: 'invalid-response' })
  })
})

describe('pre-stop install failures can also arrive as the refusal of an automatic install', () => {
  it.each(['low-disk', 'snapshot-too-large', 'load-failed', 'internal'])('%s is a refusal with its own real EN, RU and ZH text, not an invalid response', (code) => {
    expect(parse({ ok: false, contract: 2, code, error: 'Refused.' })).toMatchObject({ ok: false, level: 2, code })
    const key = `journey.update.code.${code}` as JourneyKey
    const en = journeyEnglish[key]
    expect(en, `en ${code}`).toBeTruthy()
    for (const dictionary of [journeyRussian, journeyChinese]) {
      expect(dictionary[key], key).toBeTruthy()
      expect(dictionary[key], `${key} is a translation`).not.toBe(en)
    }
  })
})
