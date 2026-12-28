import fs from 'fs'
import path from 'path'

const ui = path.join(__dirname, '..', 'src', 'ui')
const files = fs
  .readdirSync(ui)
  .filter(f => /^Torrent.*\.tsx$/.test(f))
  .sort()
const read = (f: string): string => fs.readFileSync(path.join(ui, f), 'utf8')
const BANNED = [
  'Pressable',
  'TouchableOpacity',
  'TouchableHighlight',
  'TouchableWithoutFeedback',
  'Button',
  'TextInput',
  'Switch'
]

/** Value imports from 'react-native' (type-only imports are allowed). */
function valueImports(src: string): string[] {
  const out: string[] = []
  for (const m of src.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s+from\s+'react-native'/g)) {
    if (m[1]) continue
    for (const part of m[2].split(',')) {
      const name = part.trim()
      if (!name || name.startsWith('type ')) continue
      out.push(name.split(/\s+as\s+/)[0])
    }
  }
  return out
}

describe('torrent screens use the design system', () => {
  it('finds the view files (a scan of nothing must not pass)', () => {
    for (const f of [
      'TorrentScreen.tsx',
      'TorrentKit.tsx',
      'TorrentAccount.tsx',
      'TorrentFind.tsx',
      'TorrentFilePicker.tsx',
      'TorrentDownloads.tsx'
    ])
      expect(files).toContain(f)
  })

  it('1. only TorrentKit imports raw pressables and text inputs', () => {
    for (const f of files.filter(f => f !== 'TorrentKit.tsx')) {
      const bad = valueImports(read(f)).filter(n => BANNED.includes(n))
      expect({ file: f, bad }).toEqual({ file: f, bad: [] })
    }
  })

  it('2. no colour literal and no palette import in any torrent view', () => {
    for (const f of files) {
      const src = read(f)
      expect({ file: f, hex: src.match(/#[0-9a-fA-F]{3,8}\b/g) }).toEqual({ file: f, hex: null })
      expect({ file: f, rgb: src.match(/rgba?\(/g) }).toEqual({ file: f, rgb: null })
      expect({ file: f, white: src.match(/\bwhite\(/g) }).toEqual({ file: f, white: null })
      expect({
        file: f,
        palette: /import\s*\{[^}]*\bC\b[^}]*\}\s*from\s*'\.\/bits'/.test(src)
      }).toEqual({ file: f, palette: false })
    }
  })

  it('3. the screen is built from the kit', () => {
    expect(read('TorrentScreen.tsx')).toMatch(/\bGlassHeader\b/)
    const all = files.map(read).join('\n')
    // The kit's ChoiceChip title-cases its label on iOS ("MP3 only" → "Mp3
    // Only", "Mga kanta" → "Mga Kanta"); the chips are TorrentKit's KitChip,
    // the same chip keeping the label's case.
    expect(all).not.toMatch(/<ChoiceChip\b|import\s*\{[^}]*\bChoiceChip\b/)
    for (const part of [
      /<KitChip\b/,
      /<KitRow\b/,
      /\bPrimaryAction\b/,
      /\bRoundAction\b/,
      /\bGlassSurface\b|<Kit(Card|FieldGroup|RadioRow|Notice)\b/,
      /\bStickyActionFooter\b/
    ])
      expect(all).toMatch(part)
  })

  it('3b. the two search modes are gone: one field, one view file', () => {
    expect(files).not.toContain('TorrentSongSearch.tsx')
    expect(files).not.toContain('TorrentReleaseSearch.tsx')
    const find = read('TorrentFind.tsx')
    // every release is one glass card of the search card's radius, and a long folder keeps both ends
    expect(find).toMatch(/<GlassSurface[^>]*radius=\{26\}/)
    expect(find).toMatch(/ellipsizeMode="middle"/)
    expect(find).toMatch(/ellipsizeMode="tail"/)
  })

  it('4. TorrentKit draws from @singz/ui/native and the theme', () => {
    const kit = read('TorrentKit.tsx')
    expect(kit).toMatch(/from\s+'@singz\/ui\/native'/)
    expect(kit).toMatch(/\buseNativeTheme\b/)
  })
})
