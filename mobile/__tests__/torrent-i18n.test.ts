/*
 * The phone's RuTracker words: every language holds every `torrent.phone.*` string, keeps its
 * placeholders, and the screen prints nothing of its own. These dictionaries are deliberately
 * outside the eager i18n dictionary (build fence), so __tests__/i18n.test.ts cannot see them;
 * this is their gate. The vitest gate (tests/unit/torrent-i18n.test.ts) keeps scanning the desktop files.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { LOCALE_VALUES, type Locale } from '../../src/shared/i18n/rules'
import { torrent as enShared } from '../../src/shared/i18n/en/torrent'
import { torrentPhone as enPhone } from '../src/i18n/en/torrent'
import { PHONE_TORRENT_ERRORS, describeTorrentError } from '../src/ui/TorrentStrings'

const mobileRoot = resolve(__dirname, '..')
const repoRoot = resolve(mobileRoot, '..')
const read = (path: string): string => readFileSync(resolve(repoRoot, path), 'utf8')
const locales = LOCALE_VALUES.filter((l): l is Exclude<Locale, 'en'> => l !== 'en')
const holes = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort()
const phoneOf = (locale: string): Record<string, string> =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require(`../src/i18n/${locale}/torrent`).torrentPhone as Record<string, string>
const english = enPhone as Record<string, string>

/**
 * `<locale>:<key>` pairs where a language legitimately keeps the English word as it is
 * (mirrors LOANWORDS in tests/unit/torrent-i18n.test.ts). Keys whose English value is only brand
 * tokens and placeholders are exempt automatically. Add an entry with a reason; do not widen.
 */
const LOANWORDS = new Set<string>([
  // pt-BR uses "Downloads" as it is, like its desktop dictionary (torrent.dialog.downloads).
  'pt-BR:torrent.phone.tab.downloadsCount'
])
const brandOnly = (value: string): boolean =>
  value.replace(/\{\w+\}|RuTracker|SingZ|MP3/g, '').replace(/[\s\p{P}\p{S}\d]/gu, '') === ''

describe('English phone dictionary', () => {
  it('has the 51 keys, all torrent.phone.*, none colliding with a shared torrent.* key', () => {
    const keys = Object.keys(enPhone)
    expect(keys).toHaveLength(51)
    expect(keys.filter((k) => !k.startsWith('torrent.phone.'))).toEqual([])
    expect(keys.filter((k) => k in enShared)).toEqual([])
  })
  it('keeps the entry label the build marker looks for', () => {
    expect(enPhone['torrent.phone.entry']).toBe('Search RuTracker')
  })
})

describe.each(locales)('%s', (locale) => {
  const dict = phoneOf(locale)
  it('holds exactly the English keys, none empty, with the same placeholders', () => {
    expect(Object.keys(dict).sort()).toEqual(Object.keys(english).sort())
    const bad = Object.entries(english).filter(([key, en]) => !dict[key] || holes(dict[key]).join() !== holes(en).join())
    expect(bad.map(([key]) => `${locale} ${key}`)).toEqual([])
  })
  it('translates every value instead of copying English', () => {
    const copied = Object.entries(english)
      .filter(([key, en]) => !brandOnly(en) && !LOANWORDS.has(`${locale}:${key}`) && dict[key] === en)
      .map(([key]) => `${locale} ${key} is still English`)
    expect(copied).toEqual([])
  })
})

describe('PHONE_TORRENT_ERRORS', () => {
  it('still match literals raised by their sources', () => {
    const sources = [
      'mobile/ios/SingzTorrent/TorrentModule.mm',
      'mobile/android/app/src/main/java/com/singzplayer/TorrentModule.kt',
      'src/shared/torrent-song-search.ts',
      // the one-field finder raises 'Enter an artist, track or album (up to 195 characters).'
      'src/shared/torrent-find.ts'
    ].map(read)
    expect(PHONE_TORRENT_ERRORS.map((e) => e.match).filter((m) => !sources.some((s) => s.includes(m)))).toEqual([])
  })
  it('maps session expiry, a missing engine and phone-raised messages; keeps unknown text visible', () => {
    const expired = describeTorrentError('Your RuTracker session has expired. Sign in again.')
    expect(expired.signIn).toBe(true)
    expect(describeTorrentError('The torrent engine is missing from this build.').text)
      .toBe(enShared['torrent.error.engineMissing'])
    expect(describeTorrentError('Another RuTracker request is in progress'))
      .toEqual({ text: enPhone['torrent.phone.error.busy'], signIn: false })
    const unknown = describeTorrentError('weird failure 42')
    expect(unknown.signIn).toBe(false)
    expect(unknown.text).toContain('weird failure 42')
  })
})

describe('screen sources print nothing of their own', () => {
  const uiDir = resolve(mobileRoot, 'src/ui')
  const files = [
    ...readdirSync(uiDir).filter((f) => /^Torrent.*\.tsx$/.test(f)).map((f) => resolve(uiDir, f)),
    resolve(mobileRoot, 'src/features/torrent-feature.tsx')
  ]
  const PROPS = 'label|title|placeholder|accessibilityLabel|backLabel|text|detail|meta'
  const literalProp = new RegExp(`\\b(?:${PROPS})=(?:"[^"]*[\\p{L}][^"]*"|'[^']*[\\p{L}][^']*'|\\{\\s*['"\`][^'"\`]*[\\p{L}])`, 'u')
  // Text between a tag's `>` and the next `<`; arrow/generic/type syntax (`=>`, `Set<`, `a: T`) cannot match.
const jsxText = /(?<![=-])>\s*[^<>{}\s:;=()[\]][^<>{}:;=()[\]]*\p{L}[^<>{}:;=()[\]]*</u
  it('has view files to scan', () => {
    expect(files.length).toBeGreaterThan(1)
  })
  it.each(files)('%s', (file) => {
    const src = readFileSync(file, 'utf8')
    // Comments are stripped first so prose mentioning `a > b <` cannot match.
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    expect(code.match(literalProp)?.[0]).toBeUndefined()
    expect(code.match(jsxText)?.[0]).toBeUndefined()
    expect(code).not.toMatch(/Alert\.alert\(\s*['"`]/)
  })
})

describe('build fence', () => {
  it('keeps torrent dictionaries out of the eager i18n modules', () => {
    const i18n = resolve(mobileRoot, 'src/i18n')
    const indexes = [resolve(i18n, 'index.ts'), ...readdirSync(i18n, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => resolve(i18n, d.name, 'index.ts'))]
    for (const file of indexes) {
      const imports = readFileSync(file, 'utf8').match(/^\s*(?:import|export)[^\n]*$/gm) ?? []
      expect(imports.filter((l) => /torrent/i.test(l)).map((l) => `${file}: ${l}`)).toEqual([])
    }
  })
})
