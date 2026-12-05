import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RELEASE_VERSION, compareReleaseVersions, releaseHighlights } from '../../src/shared/release-highlights'
describe('bundled update highlights', () => {
  it('validates the release version, translations, icons and audiences in CI', () => {
    expect(execFileSync(process.execPath, ['scripts/check-release-highlights.cjs'], { encoding: 'utf8' })).toContain('valid')
  })
  it('shows current news to a pre-feature install and skipped updates to an older install', () => {
    expect(releaseHighlights(RELEASE_VERSION, undefined, 'en', 'desktop')?.entries[0].version).toBe(RELEASE_VERSION)
    expect(releaseHighlights(RELEASE_VERSION, '0.25.0', 'en', 'desktop')?.entries[0].version).toBe(RELEASE_VERSION)
  })
  it('does not repeat dismissed news or show news when downgrading', () => {
    expect(releaseHighlights(RELEASE_VERSION, RELEASE_VERSION, 'en', 'desktop')).toBeNull()
    expect(releaseHighlights(RELEASE_VERSION, '1.0.0', 'en', 'desktop')).toBeNull()
    expect(releaseHighlights('dev', undefined, 'en', 'desktop')).toBeNull()
    expect(compareReleaseVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
  })
  it.each(['en', 'ru', 'zh-CN', 'hi', 'ja', 'ko', 'th', 'id', 'vi', 'fil', 'ms', 'zh-TW', 'tr', 'es-419', 'pt-BR'] as const)('keeps desktop capabilities labeled on phones in %s', locale => {
    const phone = releaseHighlights(RELEASE_VERSION, '0.26.2', locale, 'ios')!
    // The mixed-platform fixture remains v0.26.3 when a later release is added.
    const mixed = phone.entries.find(entry => entry.version === '0.26.3')!
    expect(mixed.highlights.find(item => item.id === 'desktop-training')?.desktopOnly).toBe(true)
    expect(mixed.highlights.find(item => item.id === 'reference-sounds')?.desktopOnly).toBe(false)
    expect(phone.entries[0].highlights.every(item => item.title && item.description)).toBe(true)
    expect(phone.url).toBe(`https://github.com/lexasoft123/SingZ/releases/tag/v${RELEASE_VERSION}`)
  })
})

describe('release-highlights check across package.json versions', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'release-highlights-'))
  afterAll(() => rmSync(scratch, { recursive: true, force: true }))
  const content = readFileSync('src/shared/release-content.json', 'utf8')
  let seq = 0
  // Runs the real script against a fixture root holding only package.json and the bundled content.
  function check(packageVersion: string): { ok: boolean; output: string } {
    const root = join(scratch, String(seq++))
    mkdirSync(join(root, 'src/shared'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: packageVersion }))
    writeFileSync(join(root, 'src/shared/release-content.json'), content)
    try {
      return { ok: true, output: execFileSync(process.execPath, ['scripts/check-release-highlights.cjs', root], { encoding: 'utf8', stdio: 'pipe' }) }
    } catch (error) {
      return { ok: false, output: String((error as { stderr?: string }).stderr ?? error) }
    }
  }
  it('still requires a stable release to ship its own highlights', () => {
    expect(check(RELEASE_VERSION).ok).toBe(true)
    const next = check('99.0.0')
    expect(next.ok).toBe(false)
    expect(next.output).toContain('content version must match package.json')
  })
  it('accepts a hyphenated test build that carries the last released highlights', () => {
    // v0.27.0-test1 was cut while the bundled content still stopped at the previous release.
    expect(check('99.0.0-test1')).toMatchObject({ ok: true, output: expect.stringContaining('v99.0.0-test1') })
    expect(check(`${RELEASE_VERSION}-test2`).ok).toBe(true)
  })
  it('rejects a test build older than its bundled highlights and a malformed version', () => {
    const old = check('0.0.1-test1')
    expect(old.ok).toBe(false)
    expect(old.output).toContain('is newer than 0.0.1-test1')
    for (const malformed of ['0.27-test1', '0.27.0-']) {
      const result = check(malformed)
      expect(result.ok).toBe(false)
      expect(result.output).toContain('optional -suffix')
    }
  })
})
