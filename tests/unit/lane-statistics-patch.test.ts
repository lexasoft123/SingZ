import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { SILENT_LANE_RMS, type LaneRead } from '../../src/renderer/src/audio/lane-measure'
import { patchLaneStatistics, releaseHiddenSolos } from '../../src/renderer/src/audio/lane-statistics-patch'
import type { UITrack } from '../../src/renderer/src/model'

/** A lane as a progressive open leaves it: its length, a flat line, no envelope. */
const head = (id: string, over: Partial<UITrack> = {}): UITrack => ({
  id, label: id, color: '#fff', peaks: new Float32Array(0), duration: 180, scale: 1,
  muted: false, solo: false, volume: 1, sourcePath: `/song/${id}.flac`, measuring: true, ...over
})
const read = (over: Partial<LaneRead> = {}): LaneRead => ({
  duration: 180, peaks: new Float32Array([0.2, 0.9, 0.4]), scale: 1.1, envelope: Array.from({ length: 96 }, (_, i) => i / 96),
  rms: 0.2, buffer: null, ...over
})
const wanted = (...ids: string[]) => new Map(ids.map((id) => [id, `/song/${id}.flac`]))

describe('the late statistics patch of a progressive open', () => {
  it('fills in the drawing and nothing else, and clears the pending flag', () => {
    const vocals = head('vocals', { muted: true, volume: 0.4, label: 'Lead' })
    const result = patchLaneStatistics([vocals], new Map([['vocals', read({ duration: 999 })]]), wanted('vocals'), true)
    expect(result.silent).toEqual([])
    const [patched] = result.tracks
    expect([...patched.peaks]).toEqual([...new Float32Array([0.2, 0.9, 0.4])])
    expect(patched.scale).toBe(1.1)
    expect(patched.envelope).toHaveLength(96)
    expect(patched.measuring).toBeUndefined()
    // The graph was adopted by this length, and the singer's mix hangs on the rest.
    expect(patched.duration).toBe(180)
    expect(patched).toMatchObject({ id: 'vocals', label: 'Lead', muted: true, volume: 0.4, sourcePath: '/song/vocals.flac' })
  })

  it('touches only the lanes it was asked about, keeping the rest by identity and in order', () => {
    const [a, b, c] = [head('vocals'), head('drums'), head('bass')]
    const { tracks } = patchLaneStatistics([a, b, c], new Map([['drums', read()]]), wanted('drums'), true)
    expect(tracks.map((t) => t.id)).toEqual(['vocals', 'drums', 'bass'])
    expect(tracks[0]).toBe(a)
    expect(tracks[2]).toBe(c)
    expect(tracks[1].measuring).toBeUndefined()
  })

  it('leaves a lane that has moved to another path as it is — its statistics are another file\'s', () => {
    // A lane replaced by another file (a re-split's new vocals, a swapped stem) is a new path.
    const moved = head('riff', { sourcePath: '/song/stems/riff-2.wav' })
    const result = patchLaneStatistics([moved], new Map([['riff', read()]]), wanted('riff'), true)
    expect(result.tracks).toEqual([moved])
    expect(result.tracks[0].measuring).toBe(true)
    expect(result.tracks[0].peaks).toHaveLength(0)
  })

  it('never overwrites a lane that is no longer waiting', () => {
    const filled = head('vocals', { measuring: undefined, peaks: new Float32Array([0.5]), scale: 2, envelope: [0.1] })
    const result = patchLaneStatistics([filled], new Map([['vocals', read()]]), wanted('vocals'), true)
    expect(result.tracks[0]).toBe(filled)
    expect(result.tracks[0].scale).toBe(2)
  })

  it('leaves a lane whose statistics failed on its header, still waiting', () => {
    const [stuck] = patchLaneStatistics([head('vocals')], new Map(), wanted('vocals'), true).tracks
    expect(stuck.measuring).toBe(true)
    expect(stuck.envelope).toBeUndefined()
  })

  it('returns the same array when nothing matched, so a late group costs no render', () => {
    const tracks = [head('vocals')]
    expect(patchLaneStatistics(tracks, new Map([['other', read()]]), wanted('other'), true).tracks).toBe(tracks)
    expect(patchLaneStatistics(tracks, new Map(), new Map(), true).tracks).toBe(tracks)
  })

  describe('silent optional stems', () => {
    const quiet = read({ rms: SILENT_LANE_RMS / 2 })
    const edge = read({ rms: SILENT_LANE_RMS })

    it('hides a silent guitar or piano on a cold open, and says which', () => {
      const tracks = [head('vocals'), head('guitar'), head('piano'), head('drums')]
      const result = patchLaneStatistics(
        tracks,
        new Map([['guitar', quiet], ['piano', read()], ['drums', read()]]),
        wanted('guitar', 'piano', 'drums'),
        true
      )
      expect(result.silent).toEqual(['guitar'])
      expect(result.tracks.map((t) => t.id)).toEqual(['vocals', 'piano', 'drums'])
    })

    it('keeps a lane at exactly the threshold, as the warm open does', () => {
      const result = patchLaneStatistics([head('guitar')], new Map([['guitar', edge]]), wanted('guitar'), true)
      expect(result.silent).toEqual([])
      expect(result.tracks.map((t) => t.id)).toEqual(['guitar'])
    })

    it('only ever hides the optional stems — a silent vocals or custom lane stays', () => {
      const result = patchLaneStatistics(
        [head('vocals'), head('custom-1')],
        new Map([['vocals', quiet], ['custom-1', quiet]]),
        wanted('vocals', 'custom-1'),
        true
      )
      expect(result.silent).toEqual([])
      expect(result.tracks.map((t) => t.id)).toEqual(['vocals', 'custom-1'])
      expect(result.tracks.every((t) => t.measuring === undefined)).toBe(true)
    })

    it('hides nothing when the caller does not ask (a custom-track scan, an unsplit song)', () => {
      const result = patchLaneStatistics([head('guitar')], new Map([['guitar', quiet]]), wanted('guitar'), false)
      expect(result.silent).toEqual([])
      expect(result.tracks.map((t) => t.id)).toEqual(['guitar'])
      expect(result.tracks[0].measuring).toBeUndefined()
    })
  })
})

describe('a lane hidden with a solo on it', () => {
  // The engine's anySolo is over its own lanes, and the hidden lane is still
  // one of them: left soloed it would silence every lane that stays.
  it('has its solo released in the engine, and only its solo', () => {
    const engine = { setSolo: vi.fn() }
    const tracks = [head('vocals'), head('guitar', { solo: true }), head('piano', { solo: true }), head('drums', { solo: true })]
    const released = releaseHiddenSolos(engine, tracks, ['guitar', 'piano'])
    expect(released).toEqual(['guitar', 'piano'])
    expect(engine.setSolo.mock.calls).toEqual([['guitar', false], ['piano', false]])
  })

  it('leaves lanes nobody soloed alone — setSolo re-arms the prepare-ahead', () => {
    const engine = { setSolo: vi.fn() }
    const tracks = [head('guitar'), head('drums', { solo: true })]
    expect(releaseHiddenSolos(engine, tracks, ['guitar', 'ghost'])).toEqual([])
    expect(engine.setSolo).not.toHaveBeenCalled()
  })

  it('is what the late patch does before it retires a silent lane', () => {
    const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
    const release = app.indexOf('releaseHiddenSolos(engine, tracksRef.current, silent)')
    const forget = app.indexOf('audibleIdsRef.current = audibleIdsRef.current.filter((id) => !silent.includes(id))')
    expect(release).toBeGreaterThan(0)
    expect(forget).toBeGreaterThan(release)
  })
})
