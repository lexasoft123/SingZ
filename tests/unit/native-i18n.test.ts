import { describe, expect, it } from 'vitest'
import { en } from '../../src/shared/i18n/en'
import { native as enNative } from '../../src/shared/i18n/en/native'
import { torrent as enTorrent } from '../../src/shared/i18n/en/torrent'
import { voice as enVoice } from '../../src/shared/i18n/en/voice'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const LOCALES = ['ru', 'zh-CN', 'hi', 'ja', 'ko', 'th', 'id', 'vi', 'fil', 'ms', 'zh-TW', 'tr', 'es-419', 'pt-BR'] as const
const holes = (s: string): string => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join()
// Exact filesystem literals in the Rust sources, rather than suffixes that
// could also be legitimate translation keys (such as library.drive.download).
const NON_KEY_LITERALS = new Set([
  'library.json', 'library.lock', 'library.png', 'library.rs',
  'lyrics.json', 'lyrics.json.bak', 'lyrics.json.bak.1', 'lyrics.json.bak.2', 'lyrics.json.bak.3',
  'main.rs', 'player.png', 'settings.json', 'settings.png', 'update.download', 'update.zip'
])

describe('native-only strings', () => {
  it('resolves every translation-key literal used by the GPUI Rust sources', () => {
    // Match build_i18n.rs: eager index parts, voice.ts, native.ts and renamed torrent.ts.
    const downloads = Object.fromEntries(Object.entries(enTorrent).map(([key, text]) => [
      key.replace(/^torrent\./, 'downloads.'), text
    ]))
    const dictionary: Record<string, string> = { ...en, ...enVoice, ...enNative, ...downloads }
    const namespaces = new Set(Object.keys(dictionary).map(key => key.split('.')[0]))
    const root = resolve(__dirname, '../../experiments/gpui-player/src')
    const missing = new Set<string>()
    for (const file of readdirSync(root, { recursive: true })) {
      if (!file.endsWith('.rs') || file.endsWith('_tests.rs')) continue
      const source = readFileSync(resolve(root, file), 'utf8')
      for (const match of source.matchAll(/"([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)+)"/g)) {
        const [, literal] = match
        if (NON_KEY_LITERALS.has(literal)) continue
        let key = literal
        if (file === 'downloads_view.rs') {
          if (['downloads_e2e.rs', 'downloads_host.rs', 'downloads_import.rs', 'Fixture.wav'].includes(literal)) continue
          // copy()/fill() prepend downloads. Includes branch and button label
          // literals passed indirectly, such as downloads.readyHint.
          if (literal.split('.').length === 2 && literal !== 'downloads.finishing') key = `downloads.${literal}`
        }
        if (!namespaces.has(key.split('.')[0])) continue
        if (!(key in dictionary) && !(`${key}_other` in dictionary)) missing.add(key)
      }
    }
    expect([...missing].sort(), 'GPUI translation literals absent from its dictionary').toEqual([])
  })

  it('stay out of the dictionary the Electron renderer bundles eagerly', () => {
    expect(Object.keys(enNative)).toEqual(expect.arrayContaining(['app.edit.cut', 'app.edit.paste']))
    const leaked = Object.keys(enNative).filter((k) => k in en)
    expect(leaked, 'native keys in the eager English dictionary').toEqual([])
  })

  for (const locale of LOCALES) {
    it(`${locale} has every native key with its placeholders`, async () => {
      const { native } = (await import(`../../src/shared/i18n/${locale}/native`)) as {
        native: Record<string, string>
      }
      for (const [key, text] of Object.entries(enNative)) {
        expect(typeof native[key], `${locale} lacks ${key}`).toBe('string')
        expect(native[key].trim(), `${locale} ${key} is empty`).not.toBe('')
        expect(holes(native[key]), `${locale} ${key} placeholders`).toBe(holes(text))
      }
    })
  }
})
