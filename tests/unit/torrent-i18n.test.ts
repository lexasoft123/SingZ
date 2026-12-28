/*
 * The download feature's words: every language holds every string, keeps every
 * placeholder, and the components print nothing of their own. The dialog's
 * strings are a lazy namespace (components/torrent-strings.ts), so
 * tests/unit/i18n.test.ts — which walks only the eager dictionary — cannot see
 * them; this is their gate, the way voice-strip.test.ts is the Voice strip's.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en } from '../../src/shared/i18n/en'
import { torrent as enTorrent } from '../../src/shared/i18n/en/torrent'
import { app as enApp } from '../../src/shared/i18n/en/app'
import { library as enLibrary } from '../../src/shared/i18n/en/library'
import { LOCALE_VALUES, type Locale } from '../../src/shared/i18n/rules'
import { getLocale, setLocale, t } from '../../src/shared/i18n'
import { loadTorrentStrings } from '../../src/renderer/src/components/torrent-strings'
import { KNOWN_TORRENT_ERRORS, describeTorrentError } from '../../src/renderer/src/components/torrent-errors'

const root = resolve(__dirname, '../..')
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8')
const locales = LOCALE_VALUES.filter((l): l is Exclude<Locale, 'en'> => l !== 'en')
const holes = (s: string): string[] => (s.match(/\{\w+\}/g) ?? []).sort()

const EAGER_KEYS = [
  'app.titlebar.getSongs',
  'app.titlebar.getSongsTitle',
  'app.titlebar.downloads',
  'app.titlebar.downloadsPaused',
  'app.titlebar.downloadingTitle',
  'app.titlebar.downloadsPausedTitle',
  'app.titlebar.downloadsReadyTitle',
  'app.titlebar.downloadsAttentionTitle',
  'app.titlebar.downloadFinished',
  'library.dropScreen.getSongs'
] as const

/** English words some languages really do use as they are ("Downloads", "Seeders", Filipino "Artist"). */
const LOANWORDS = new Set([
  'app.titlebar.downloads',
  'torrent.dialog.downloads',
  'torrent.release.seeders',
  'torrent.song.sizeSeeders',
  'torrent.song.artistLabel'
])

describe('the dialog namespace is lazy', () => {
  it('is typed into English but not part of the eager dictionary the entry carries', () => {
    expect(Object.keys(enTorrent).length).toBeGreaterThan(90)
    expect(Object.keys(en).filter((k) => k.startsWith('torrent.'))).toEqual([])
  })
  it('keeps the entry-point strings eager, because they are on screen before any dialog opens', () => {
    const eager = { ...enApp, ...enLibrary } as Record<string, string>
    for (const k of EAGER_KEYS) expect(eager[k], k).toBeTruthy()
  })
})

describe.each(locales)('%s', (locale) => {
  it('holds every dialog string, with the same placeholders, none empty', async () => {
    const dict = (await import(`../../src/shared/i18n/${locale}/torrent.ts`)).torrent as Record<string, string>
    expect(Object.keys(dict).sort()).toEqual(Object.keys(enTorrent).sort())
    for (const [k, v] of Object.entries(enTorrent)) {
      expect(dict[k].trim(), k).not.toBe('')
      expect(holes(dict[k]), k).toEqual(holes(v))
      expect(dict[k].includes('**'), k).toBe(false)
    }
    // a translation that is the English text again is a string nobody translated
    // (bar the loanwords some languages really do keep: "Downloads", "Seeders")
    const untranslated = Object.keys(enTorrent).filter((k) => dict[k] === (enTorrent as Record<string, string>)[k])
    expect(untranslated.filter((k) => !LOANWORDS.has(k)), `still English`).toEqual([])
  })

  it('holds the entry-point strings explicitly (library.ts falls back to English silently otherwise)', async () => {
    const app = (await import(`../../src/shared/i18n/${locale}/app.ts`)).app as Record<string, string>
    const library = (await import(`../../src/shared/i18n/${locale}/library.ts`)).library as Record<string, string>
    const english = { ...enApp, ...enLibrary } as Record<string, string>
    for (const k of EAGER_KEYS) {
      const own = k.startsWith('app.') ? app : library
      expect(Object.keys(own), `${locale} ${k}`).toContain(k)
      expect(own[k].trim(), k).not.toBe('')
      expect(holes(own[k]), k).toEqual(holes(english[k]))
      if (!LOANWORDS.has(k)) expect(own[k], `${locale} ${k} is still English`).not.toBe(english[k])
    }
  })

  it('loads its dialog strings on demand and switches to them', async () => {
    expect(await loadTorrentStrings(locale)).toBe(true)
    const dict = (await import(`../../src/shared/i18n/${locale}/torrent.ts`)).torrent as Record<string, string>
    setLocale(locale)
    try {
      expect(getLocale()).toBe(locale)
      expect(t('torrent.dialog.titleSearch')).toBe(dict['torrent.dialog.titleSearch'])
      expect(t('torrent.downloads.progress', { percent: 42, size: '9.0 MB' })).toBe(
        dict['torrent.downloads.progress'].replace('{percent}', '42').replace('{size}', '9.0 MB')
      )
    } finally {
      setLocale('en')
    }
  })
})

describe('the components print nothing of their own', () => {
  const letters = /\p{L}{2,}/u
  /**
   * The words a reader would see, written as literals in a component's source:
   * text between tags, and the attributes that name a control. (TypeScript 7
   * ships no compiler API to walk, so this reads the source the way
   * i18n-source.ts does.) Keys passed to t()/tn() and comparisons such as
   * `=== 'download'` are lookups and logic, not copy.
   */
  function printedLiterals(text: string): string[] {
    const found: string[] = []
    const code = text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\btn?\(\s*(['"`])[^'"`]*\1/g, 't(')
      .replace(/[=!]==?\s*(['"])[^'"]*\1/g, '')
      .replace(/^import[\s\S]*?\bfrom\s+(['"])[^'"]+\1/gm, '')
      .replace(/[ \t]+$/gm, '')
    // aria-label="Close" · placeholder={cond ? 'Song filename' : t('x')}
    for (const m of code.matchAll(/\b(?:aria-label|title|placeholder|alt|aria-description)=(?:"([^"]*)"|\{([^{}]*)\})/g)) {
      if (m[1] !== undefined && letters.test(m[1])) found.push(m[1])
      for (const lit of (m[2] ?? '').matchAll(/(['"])([^'"]*)\1/g)) {
        if (letters.test(lit[2]) && lit[2] !== 'MP3') found.push(lit[2])
      }
    }
    // <p>Words</p>, and words on a line of their own between tags
    for (const m of code.matchAll(/>([^<>{}=;()\n]*\p{L}{3,}[^<>{}=;()\n]*)</gu)) found.push(m[1].trim())
    // (a sentence starts with a capital or has several words; a bare lowercase
    // token on its own line is a prop or identifier)
    const lineOfWords = /^[ \t]*(?:(\p{Lu}[\p{L}\p{N} ,.!?'’·—…-]*)|(\p{L}[\p{L}\p{N},.!?'’·—…-]*[ \t][\p{L}\p{N} ,.!?'’·—…-]*))$/gmu
    for (const m of code.matchAll(lineOfWords)) {
      const line = (m[1] ?? m[2]).trim()
      if (!/^(return|else|default|break|continue|null|undefined|true|false)$/.test(line)) found.push(line)
    }
    return found
  }
  const files = [
    'src/renderer/src/components/TorrentDialog.tsx',
    'src/renderer/src/components/TorrentDownloads.tsx',
    'src/renderer/src/components/TorrentSongSearch.tsx',
    'src/renderer/src/components/TorrentButton.tsx'
  ]
  it.each(files)('%s has no literal copy in its JSX', (file) => {
    expect((read(file).match(/\bt\(\s*'/g) ?? []).length, 'uses the dictionary').toBeGreaterThan(0)
    expect(printedLiterals(read(file))).toEqual([])
  })
  it('would catch what the old components printed', () => {
    const old = `
      const a = <button className="pill" onClick={f}>Search RuTracker</button>
      const b = <button aria-label="Close torrent search">×</button>
      const c = <input placeholder="Artist, for example Joe Cocker" aria-label={cond ? 'Song filename' : t('x.y')} />
      const d = <button className="pill ghost">
        Find more songs
      </button>
      const e = <p aria-label={state.view === 'download' ? t('a.b') : t('a.c')}>{t('x.z', { n: 1 })}</p>`
    expect(printedLiterals(old)).toEqual([
      'Close torrent search',
      'Artist, for example Joe Cocker',
      'Song filename',
      'Search RuTracker',
      'Find more songs'
    ])
  })
})

describe('error wording', () => {
  const sources = [
    'src/shared/torrent.ts',
    'src/main/torrent.ts',
    'src/shared/torrent-song-search.ts',
    'mobile/src/torrent.ts',
    'native/torrent/torrent_engine.cpp',
    // the phones' site browsers raise "Could not load RuTracker." themselves
    'mobile/android/app/src/main/java/com/singzplayer/TorrentSiteWait.kt'
  ]
    .map(read)
    .join('\n')
  it.each(KNOWN_TORRENT_ERRORS.map((e) => e.match))('still finds %j in the code that raises it', (message) => {
    expect(sources).toContain(message)
  })
  it('translates every known error into a key every language holds', () => {
    for (const e of KNOWN_TORRENT_ERRORS) expect(Object.keys(enTorrent), e.key).toContain(e.key)
  })
  it.each([
    'Cannot read saved torrent data',
    'The downloaded file is missing or incomplete',
    'Cannot write the song. Check free space and resume',
    'Cannot finish the download. Check free space and resume',
    'Cannot save the torrent download. Check free space',
    'Torrent download failed. Check your connection or free space, then resume',
    'Cannot start the selected torrent'
  ])('shows what the native engine raised (%j) in plain words, not as "Something went wrong"', (message) => {
    const { text, signIn } = describeTorrentError(message)
    // the generic frame is "Something went wrong: {error}"; a mapped message is its own sentence
    expect(text).not.toContain(enTorrent['torrent.error.generic'].replace('{error}', ''))
    expect(Object.values(enTorrent)).toContain(text)
    expect(signIn).toBe(false)
  })
  it('keeps an unknown engine message visible so it can be quoted in a report', () => {
    expect(describeTorrentError('Some brand new native failure').text).toContain('Some brand new native failure')
  })
})
