/**
 * Where a project's lanes read their files after the folder moved (a rename,
 * an import that relocated or copied it) — and the wiring that hands the move
 * to the lane statistics, the engine and the lanes in one step.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { relocatedLanePaths, relocateTracks } from '../../src/renderer/src/audio/lane-relocation'
import type { UITrack } from '../../src/renderer/src/model'

const lane = (id: string, sourcePath: string | undefined, over: Partial<UITrack> = {}): UITrack => ({
  id, label: id, color: '#fff', peaks: new Float32Array(0), duration: 180, scale: 1,
  muted: false, solo: false, volume: 1, sourcePath, ...over
})

const move = { from: ['/lib/Old Song'], to: '/lib/New Song', songFrom: '/lib/Old Song/song.mp3', songTo: '/lib/New Song/song.mp3' }

describe('relocatedLanePaths', () => {
  it('rebases every lane that read a file in the old folder, stems and added tracks alike', () => {
    const lanes = [
      lane('vocals', '/lib/Old Song/stems/vocals.flac'),
      lane('guitar', '/lib/Old Song/stems/guitar.wav'),
      lane('custom-1', '/lib/Old Song/tracks/take.wav', { custom: { file: '/lib/Old Song/tracks/take.wav' } })
    ]
    expect([...relocatedLanePaths(lanes, move)]).toEqual([
      ['vocals', '/lib/New Song/stems/vocals.flac'],
      ['guitar', '/lib/New Song/stems/guitar.wav'],
      ['custom-1', '/lib/New Song/tracks/take.wav']
    ])
  })

  it('leaves a lane that reads a file outside the folder where it is', () => {
    const lanes = [
      lane('custom-1', '/Users/me/Music/take.mp3', { custom: { file: '/lib/Old Song/tracks/take.mp3' } }),
      lane('vocals', '/tmp/split/lead.wav'),
      lane('bass', '/lib/Old Song Two/stems/bass.flac') // a sibling that merely shares the prefix
    ]
    expect(relocatedLanePaths(lanes, move).size).toBe(0)
  })

  it('moves the unsplit song\'s own lane, which no stem map covers', () => {
    expect([...relocatedLanePaths([lane('original', '/lib/Old Song/song.mp3')], move)]).toEqual([
      ['original', '/lib/New Song/song.mp3']
    ])
    // Even when the folder is spelled differently from the song's path.
    const spelled = { ...move, from: ['/private/lib/Old Song'] }
    expect([...relocatedLanePaths([lane('original', '/lib/Old Song/song.mp3')], spelled)]).toEqual([
      ['original', '/lib/New Song/song.mp3']
    ])
  })

  it('finds an added track that reads its own project copy through what the move reports', () => {
    const lanes = [lane('custom-1', '/lib/other/take.wav', { custom: { file: '/lib/other/take.wav' } })]
    const reported = { ...move, custom: [{ id: 'custom-1', file: '/lib/New Song/tracks/take.wav' }] }
    expect([...relocatedLanePaths(lanes, reported)]).toEqual([['custom-1', '/lib/New Song/tracks/take.wav']])
  })

  it('reports only lanes whose path changes', () => {
    const lanes = [lane('vocals', '/lib/New Song/stems/vocals.flac'), lane('drums', undefined)]
    expect(relocatedLanePaths(lanes, move).size).toBe(0)
  })

  it('compares Windows paths the way the file system does: separators and drive-letter case', () => {
    const win = { from: ['C:\\Lib\\Old Song'], to: 'C:\\Lib\\New Song' }
    expect([...relocatedLanePaths([lane('vocals', 'c:\\Lib\\Old Song\\stems\\vocals.flac')], win)]).toEqual([
      ['vocals', 'C:\\Lib\\New Song\\stems\\vocals.flac']
    ])
  })
})

describe('relocateTracks', () => {
  it('moves the path of the lanes it is told about, and an added track\'s own file with it', () => {
    const vocals = lane('vocals', '/lib/Old Song/stems/vocals.flac', { measuring: true })
    const custom = lane('custom-1', '/lib/Old Song/take.wav', { custom: { file: '/lib/Old Song/take.wav' } })
    const bass = lane('bass', '/lib/Old Song/stems/bass.flac')
    const moved = new Map([['vocals', '/lib/New Song/stems/vocals.flac'], ['custom-1', '/lib/New Song/take.wav']])
    const next = relocateTracks([vocals, custom, bass], moved)
    expect(next[0]).toMatchObject({ sourcePath: '/lib/New Song/stems/vocals.flac', measuring: true })
    expect(next[1]).toMatchObject({ sourcePath: '/lib/New Song/take.wav', custom: { file: '/lib/New Song/take.wav' } })
    expect(next[2]).toBe(bass)
  })

  it('does not rewrite the file of an added track that reads somewhere else (a save re-anchored it)', () => {
    const custom = lane('custom-1', '/Users/me/take.mp3', { custom: { file: '/lib/New Song/take.mp3' } })
    const next = relocateTracks([custom], new Map([['custom-1', '/Users/me/take-2.mp3']]))
    expect(next[0].custom).toEqual({ file: '/lib/New Song/take.mp3' })
  })

  it('returns the same array when nothing moved', () => {
    const tracks = [lane('vocals', '/lib/Old Song/stems/vocals.flac')]
    expect(relocateTracks(tracks, new Map())).toBe(tracks)
    expect(relocateTracks(tracks, new Map([['vocals', '/lib/Old Song/stems/vocals.flac']]))).toBe(tracks)
  })
})

describe('the folder-move hand-off in App', () => {
  const app = readFileSync('src/renderer/src/App.tsx', 'utf8')

  it('is taken by a rename and by an import, before the added tracks are re-anchored', () => {
    const calls = [...app.matchAll(/followFolderMove\(res, song\.path, projectDir\)/g)].map((m) => m.index!)
    expect(calls).toHaveLength(2)
    for (const at of calls) {
      const reanchor = app.indexOf('reanchorCustom(res.custom)', at)
      expect(reanchor).toBeGreaterThan(at)
      expect(reanchor - at).toBeLessThan(900) // the same handler, not a later one
    }
    // The save re-anchors too, but does not move the folder: it must not take it.
    const save = app.slice(app.indexOf('const handleSaveProject'), app.indexOf('A silently tracked pitch line'))
    expect(save).not.toContain('followFolderMove')
  })

  it('keeps the lanes the session reads in step with what it wrote, so a re-arm within a tick sees the new paths', () => {
    expect(app).toContain('tracksRef.current = update(tracksRef.current)')
  })

  it('hands the session the move itself, so the engine\'s hidden lanes follow too — not a map built from the rows on screen', () => {
    const follow = app.slice(app.indexOf('const followFolderMove = useCallback('), app.indexOf('Bring a project opened from outside the library in'))
    expect(follow).toContain('statisticsRef.current!.follow(')
    expect(follow).not.toContain('tracksRef.current')
    expect(follow).not.toContain('relocatedLanePaths')
    const session = readFileSync('src/renderer/src/audio/lane-statistics-session.ts', 'utf8')
    const body = session.slice(session.indexOf('  follow(move'), session.indexOf('  noteUserSolo('))
    expect(body).toContain('this.host.engine.lanePaths()')
    expect(body).toContain('this.relocate(relocatedLanePaths([...onScreen, ...hidden], move))')
  })

  it('tells the session about every solo the singer sets, before the engine is asked', () => {
    const solo = app.slice(app.indexOf('const handleSolo = useCallback('), app.indexOf('const handleVolume = useCallback('))
    expect(solo).toContain('statisticsRef.current?.noteUserSolo(id)')
    expect(solo.indexOf('noteUserSolo(id)')).toBeLessThan(solo.indexOf('engine.setSolo(id, solo)'))
    // Unsolo All goes through the same handler, one lane at a time.
    expect(readFileSync('src/renderer/src/components/TrackStack.tsx', 'utf8')).toContain('.forEach(t => onSolo(t.id, false))')
  })

  it('moves the lanes, the engine and the owed statistics together, without moving the song\'s sequence', () => {
    const session = readFileSync('src/renderer/src/audio/lane-statistics-session.ts', 'utf8')
    const relocate = session.slice(session.indexOf('relocate(moved'), session.indexOf('private isCurrent'))
    expect(relocate).toContain('this.host.engine.relocateLanePaths(moved)')
    expect(relocate).toContain('relocateTracks(tracks, moved)')
    expect(relocate).toContain('this.arm(')
    expect(relocate).not.toContain('loadSeq.current')
    expect(relocate).not.toMatch(/\+\+/)
  })
})
