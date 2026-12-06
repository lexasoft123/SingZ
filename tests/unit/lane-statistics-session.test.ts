/**
 * `LaneStatisticsSession` — the late statistics of a progressive open, from the
 * held scan to the screen, the stem inventory the analyses read, the solo a
 * hidden lane would leave behind, and the hand-off when a project folder moves.
 *
 * Nothing here sleeps or reads a clock: the native scan is a promise the test
 * holds and releases, the engine's unsolo is another, and each assertion is
 * made after the microtask queue has drained.
 */
import { describe, expect, it, vi } from 'vitest'
import { estimateKeyFromStems } from '../../src/renderer/src/audio/analysis'
import { SILENT_LANE_RMS, type LaneEntry, type LaneMeasureHost } from '../../src/renderer/src/audio/lane-measure'
import { LANE_ENVELOPE_BUCKETS } from '../../src/renderer/src/audio/lane-envelope'
import { relocatedLanePaths } from '../../src/renderer/src/audio/lane-relocation'
import { patchLaneStatistics } from '../../src/renderer/src/audio/lane-statistics-patch'
import { LaneStatisticsSession, type LaneStatisticsHost } from '../../src/renderer/src/audio/lane-statistics-session'
import type { UITrack } from '../../src/renderer/src/model'
import {
  DESKTOP_PLAYBACK_CAPABILITY,
  DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS,
  DESKTOP_PLAYBACK_CODEC_BASE_MASK,
  DESKTOP_PLAYBACK_CODEC_BASE_TAG,
  type DesktopPlaybackLaneMeasure,
  type DesktopPlaybackLaneMeasureRequest
} from '../../src/shared/types'

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
}

const runtime = () => ({
  available: true,
  playbackCapability: DESKTOP_PLAYBACK_CAPABILITY,
  mediaCodec: {
    abiVersion: 1,
    formatMask: DESKTOP_PLAYBACK_CODEC_BASE_MASK,
    dynamicallyLinkedFfmpeg: false,
    runtimeVersion: '',
    capabilityTag: DESKTOP_PLAYBACK_CODEC_BASE_TAG,
    profile: '',
    target: '',
    extensions: [...DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS]
  }
})

const measuredLane = (id: string, rms = 0.2): DesktopPlaybackLaneMeasure => ({
  id, ok: true, error: 'ok', sampleRate: 44100, channels: 2, frameCount: 44100 * 3, durationSeconds: 3, rms,
  peaks: Float32Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 0.5 : 0.25)),
  envelope: new Float32Array(LANE_ENVELOPE_BUCKETS).fill(0.2)
})
const failedLane = (id: string): DesktopPlaybackLaneMeasure => ({
  ...measuredLane(id), ok: false, error: 'io-error', peaks: new Float32Array(0), envelope: new Float32Array(0)
})

const STEMS = ['vocals', 'drums', 'bass', 'other', 'guitar'] as const
const lane = (id: string, dir = '/lib/Song', over: Partial<UITrack> = {}): UITrack => ({
  id, label: id, color: '#fff', peaks: new Float32Array(0), duration: 180, scale: 1,
  muted: false, solo: false, volume: 1, sourcePath: `${dir}/stems/${id}.flac`, measuring: true, ...over
})

interface Scan {
  request: DesktopPlaybackLaneMeasureRequest
  /** Answer the scan; a lane whose file is gone fails, as the core's open does. */
  answer(rmsById?: Record<string, number>): void
}

function harness(ids: readonly string[] = STEMS, makeTracks?: (ids: readonly string[]) => UITrack[]) {
  let seq = 1
  let tracks = makeTracks ? makeTracks(ids) : ids.map((id) => lane(id))
  let audible = ids.filter((id) => id !== 'original')
  const files = new Set(tracks.map((track) => track.sourcePath!))
  const engineSolo = new Map<string, boolean>()
  // Every lane in the engine's graph, by the file it reads — the screen's rows are only some of them.
  const enginePaths = new Map(tracks.map((track) => [track.id, track.sourcePath!] as const))
  // The singer's solo requests, queued behind the engine's own and not yet applied.
  const userQueue: { id: string; solo: boolean }[] = []
  const scans: Scan[] = []
  const hidden: string[][] = []
  const stuck: { ids: string[]; error: unknown }[] = []
  const warnings: string[] = []
  let unsoloGate: Promise<void> = Promise.resolve()
  let unsoloMode: 'accept' | 'reject' | 'ignore' = 'accept'

  const api = {
    desktopPlaybackCapability: async () => runtime(),
    measureDesktopPlaybackLanes: (request: DesktopPlaybackLaneMeasureRequest) =>
      new Promise<{ ok: true; error: string; lanes: DesktopPlaybackLaneMeasure[] }>((resolve, reject) => {
        failures.push(reject)
        scans.push({
          request,
          answer: (rmsById = {}) =>
            resolve({
              ok: true,
              error: '',
              lanes: request.lanes.map((entry) => (files.has(entry.path) ? measuredLane(entry.id, rmsById[entry.id] ?? 0.2) : failedLane(entry.id)))
            })
        })
      })
  }
  const failures: ((error: Error) => void)[] = []
  const engine = {
    nativeAheadSettled: async () => {},
    setSoloAccepted: vi.fn(async (id: string, solo: boolean) => {
      await unsoloGate
      if (unsoloMode === 'reject') throw new Error('native lane update refused')
      if (unsoloMode === 'accept') engineSolo.set(id, solo)
    }),
    getTrackStates: () => tracks.map((track) => ({ id: track.id, solo: engineSolo.get(track.id) ?? false })),
    lanePaths: () => new Map(enginePaths),
    relocateLanePaths: vi.fn((paths: ReadonlyMap<string, string>) => {
      for (const [id, path] of paths) if (enginePaths.has(id)) enginePaths.set(id, path)
    })
  }
  const host: LaneStatisticsHost = {
    measure: { platform: 'darwin', api: api as unknown as LaneMeasureHost['api'] },
    engine,
    loadSeq: () => seq,
    tracks: () => tracks,
    setTracks: (update) => { tracks = update(tracks) },
    dropFromInventory: (dropped) => { audible = audible.filter((id) => !dropped.includes(id)) },
    onHidden: (list) => { hidden.push(list) },
    onSoloStuck: (list, error) => { stuck.push({ ids: list, error }) },
    warn: (message) => { warnings.push(message) }
  }
  const session = new LaneStatisticsSession(host, 0)
  const entries = (): LaneEntry[] => tracks.map((track) => ({ id: track.id, path: track.sourcePath! }))
  return {
    session, engine, scans, hidden, stuck, warnings, files,
    tracks: () => tracks,
    audible: () => audible,
    entries,
    changeSong: () => { seq += 1 },
    failScans: (error: Error) => { for (const fail of failures) fail(error) },
    solo: (id: string) => {
      engineSolo.set(id, true)
      tracks = tracks.map((track) => (track.id === id ? { ...track, solo: true } : track))
    },
    holdUnsolo: () => {
      let release!: () => void
      unsoloGate = new Promise<void>((resolve) => { release = resolve })
      return release
    },
    unsoloMode: (mode: 'accept' | 'reject' | 'ignore') => { unsoloMode = mode },
    enginePaths: () => new Map(enginePaths),
    engineSolo: (id: string) => engineSolo.get(id) ?? false,
    /** What App's handleSolo does on a click: note it, show it, queue the engine's request. */
    userSolo: (id: string, solo: boolean, note = true) => {
      if (note) session.noteUserSolo(id)
      tracks = tracks.map((track) => (track.id === id ? { ...track, solo } : track))
      userQueue.push({ id, solo })
    },
    /** The engine gets to the singer's queued requests. */
    applyUserQueue: () => { for (const { id, solo } of userQueue.splice(0)) engineSolo.set(id, solo) }
  }
}

// ── finding 1: the analyses and the provisional inventory ──────────────────

describe('the stem inventory an analysis reads', () => {
  // Codex's detector reproduction (.local/decision/pr187-key-check.mjs): the
  // same audio, with and without a quiet guitar whose RMS is under the silence
  // threshold, is two different keys.
  const sr = 44100
  const render = (chords: number[][], gain: number): Float32Array => {
    const data = new Float32Array(chords.length * sr)
    chords.forEach((chord, c) => {
      for (const midi of chord) {
        const hz = 440 * 2 ** ((midi - 69) / 12)
        for (let i = 0; i < sr; i++) data[c * sr + i] += gain * Math.sin((2 * Math.PI * hz * i) / sr)
      }
    })
    return data
  }
  const buffer = (data: Float32Array): AudioBuffer =>
    ({ sampleRate: sr, length: data.length, duration: data.length / sr, numberOfChannels: 1, getChannelData: () => data }) as unknown as AudioBuffer
  const other = render([[48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55], [48, 52, 55], [53, 57, 60], [55, 59, 62], [48, 52, 55]], 0.00001)
  const guitar = render([[55, 59, 62], [48, 52, 55], [50, 54, 57], [55, 59, 62], [55, 59, 62], [48, 52, 55], [50, 54, 57], [55, 59, 62]], 0.001)
  const stems: Record<string, AudioBuffer> = { other: buffer(other), guitar: buffer(guitar) }
  const keyFrom = (ids: readonly string[]) => estimateKeyFromStems(ids.filter((id) => id in stems).map((id) => stems[id]), null)

  it('the fixture is the review\'s: a guitar under the silence threshold still changes the key', () => {
    const rms = Math.sqrt(guitar.reduce((sum, value) => sum + value * value, 0) / guitar.length)
    expect(rms).toBeLessThan(SILENT_LANE_RMS)
    // The negative control: this is the answer the open used to publish and save.
    expect(keyFrom(['vocals', 'drums', 'bass', 'other', 'guitar'])).toEqual({ pc: 7, minor: false })
    expect(keyFrom(['vocals', 'drums', 'bass', 'other'])).toEqual({ pc: 0, minor: false })
  })

  it('holds a key from a stored melody until the pending guitar has answered, then votes without it', async () => {
    const h = harness()
    // The open: lanes on their headers, statistics armed, THEN the analysis of
    // the stored melody starts — with the provisional inventory in hand.
    h.session.arm(1, [h.entries()], true)
    const detector = vi.fn(keyFrom)
    const published: unknown[] = []
    const analysis = (async () => {
      await h.session.inventory.settled(1)
      published.push(detector(h.audible())) // read AFTER the gate, as App's settledInventory does
    })()
    await settle()
    expect(h.scans).toHaveLength(1) // the statistics are held in the core
    expect(h.audible()).toContain('guitar') // provisional
    expect(detector).not.toHaveBeenCalled()
    expect(published).toEqual([]) // nothing published, nothing to save

    h.scans[0].answer({ guitar: SILENT_LANE_RMS / 2 })
    await analysis
    expect(h.audible()).toEqual(['vocals', 'drums', 'bass', 'other'])
    expect(detector).toHaveBeenCalledTimes(1)
    expect(published).toEqual([{ pc: 0, minor: false }]) // what a warm open derives
    expect(h.session.inventory.exact(1)).toBe(true)
  })

  it('does not wait for a slow added track: only the stems\' answer settles the inventory', async () => {
    const h = harness([...STEMS, 'custom-1'], (ids) => ids.map((id) => lane(id, '/lib/Song', id === 'custom-1' ? { sourcePath: '/cloud/take.mp3' } : {})))
    const stems = h.entries().filter((entry) => entry.id !== 'custom-1')
    h.session.arm(1, [stems, [{ id: 'custom-1', path: '/cloud/take.mp3' }]], true)
    const settled = vi.fn()
    void h.session.inventory.settled(1).then(settled)
    await settle()
    h.scans[0].answer()
    await settle()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(h.scans).toHaveLength(2) // the custom track's group is still being asked for
  })

  it('does not wait at all when no optional stem is pending (a warm open, a four-stem song)', async () => {
    const h = harness(['vocals', 'drums', 'bass', 'other'])
    h.session.arm(1, [h.entries()], true)
    const settled = vi.fn()
    void h.session.inventory.settled(1).then(settled)
    await settle()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(h.scans).toHaveLength(1) // still held: the analysis did not wait for it
  })

  it('opens on a failed measure, but says the inventory was not settled by an RMS', async () => {
    const h = harness()
    h.files.delete('/lib/Song/stems/guitar.flac') // its statistics cannot be read
    h.session.arm(1, [h.entries()], true)
    const settled = vi.fn()
    void h.session.inventory.settled(1).then(settled)
    await settle()
    h.scans[0].answer()
    await settle()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(h.audible()).toContain('guitar') // unknown RMS: it stays
    expect(h.session.inventory.exact(1)).toBe(false)
    expect(h.warnings.some((message) => message.includes('guitar'))).toBe(true)
  })

  it('keeps what an analysis was told about its inventory, whatever a later re-measure finds', async () => {
    const h = harness()
    h.files.delete('/lib/Song/stems/guitar.flac') // its statistics cannot be read
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.scans[0].answer()
    await settle()
    // An analysis reads the inventory now: not settled by measurement.
    expect(await h.session.inventory.settled(1)).toBe(false)
    // The project is renamed, the lane is measured again and is silent.
    for (const id of STEMS) h.files.add(`/lib/Renamed/stems/${id}.flac`)
    h.session.relocate(new Map(STEMS.map((id) => [id, `/lib/Renamed/stems/${id}.flac`] as const)))
    await settle()
    h.scans.at(-1)!.answer({ guitar: SILENT_LANE_RMS / 2 })
    await settle()
    // The next analysis is exact; the one that already ran stays not, which is
    // why the answer travels with the inventory instead of being asked at apply time.
    expect(await h.session.inventory.settled(1)).toBe(true)
    expect(h.audible()).not.toContain('guitar')
  })

  it('opens the gate when the scan itself fails to run, rather than hold every analysis for good', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    const settled = vi.fn()
    void h.session.inventory.settled(1).then(settled)
    await settle()
    expect(settled).not.toHaveBeenCalled()
    h.failScans(new Error('ipc down'))
    await settle()
    expect(settled).toHaveBeenCalledTimes(1)
  })

  it('lets an analysis of a song that has gone reach its own song check, rather than hang', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    const stale = vi.fn()
    void h.session.inventory.settled(1).then(stale)
    await settle()
    h.changeSong()
    h.scans[0].answer({ guitar: SILENT_LANE_RMS / 2 })
    await settle()
    expect(stale).toHaveBeenCalledTimes(1)
    expect(h.audible()).toContain('guitar') // the old song's answer is not applied to the new one
    expect(h.tracks().every((track) => track.measuring)).toBe(true)
  })
})

// ── finding 2: a folder that moves under pending statistics ─────────────────

describe('a project folder that moves while its statistics are pending', () => {
  const moved = (dir: string) => new Map(STEMS.map((id) => [id, `${dir}/stems/${id}.flac`] as const))

  it('measures the lanes again at their new paths, so the waveforms arrive without a reopen', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    expect(h.scans).toHaveLength(1)
    expect(h.scans[0].request.lanes.map((entry) => entry.path)).toEqual(STEMS.map((id) => `/lib/Song/stems/${id}.flac`))

    // The singer renames the project while the scan is held.
    h.files.clear()
    for (const path of moved('/lib/Renamed').values()) h.files.add(path)
    h.session.relocate(moved('/lib/Renamed'))
    expect(h.engine.relocateLanePaths).toHaveBeenCalledTimes(1)
    expect([...h.engine.relocateLanePaths.mock.calls[0][0]]).toEqual([...moved('/lib/Renamed')])
    expect(h.tracks().map((track) => track.sourcePath)).toEqual(STEMS.map((id) => `/lib/Renamed/stems/${id}.flac`))
    await settle()
    expect(h.scans).toHaveLength(2)
    expect(h.scans[1].request.lanes.map((entry) => entry.path)).toEqual(STEMS.map((id) => `/lib/Renamed/stems/${id}.flac`))

    // The old scan ends — its file is gone — and must neither patch nor open anything.
    h.scans[0].answer()
    await settle()
    expect(h.tracks().every((track) => track.measuring)).toBe(true)
    expect(h.warnings).toEqual([])

    // The release: the drawings arrive at the new paths.
    h.scans[1].answer({ guitar: 0.2 })
    await settle()
    expect(h.tracks().every((track) => track.measuring === undefined && track.peaks.length > 0)).toBe(true)
    expect(h.tracks().map((track) => track.sourcePath)).toEqual(STEMS.map((id) => `/lib/Renamed/stems/${id}.flac`))
  })

  it('moves every lane the engine holds, including a silent guitar the screen no longer lists', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.scans[0].answer({ guitar: SILENT_LANE_RMS / 2 })
    await settle()
    // The guitar left the rows and the inventory, but not the engine's graph.
    expect(h.tracks().map((track) => track.id)).not.toContain('guitar')
    expect([...h.enginePaths().keys()]).toContain('guitar')

    h.session.follow({ from: ['/lib/Song'], to: '/lib/Renamed' })
    expect([...h.enginePaths()]).toEqual(STEMS.map((id) => [id, `/lib/Renamed/stems/${id}.flac`]))
    // The rows on screen follow too, and nothing is invented for the one that left.
    expect(h.tracks().map((track) => track.sourcePath)).toEqual(['vocals', 'drums', 'bass', 'other'].map((id) => `/lib/Renamed/stems/${id}.flac`))
  })

  it('negative control: handing the engine only the rows on screen leaves the hidden guitar at the path that is gone', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.scans[0].answer({ guitar: SILENT_LANE_RMS / 2 })
    await settle()
    h.session.relocate(relocatedLanePaths(h.tracks(), { from: ['/lib/Song'], to: '/lib/Renamed' }))
    expect(h.enginePaths().get('guitar')).toBe('/lib/Song/stems/guitar.flac')
  })

  it('negative control: with no hand-off the scan fails at the path that is gone and the lanes stay flat for good', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.files.clear() // the folder moved; nobody told the session
    h.scans[0].answer()
    await settle()
    expect(h.tracks().every((track) => track.measuring)).toBe(true)
    expect(h.warnings).toHaveLength(STEMS.length)
    expect(h.scans).toHaveLength(1) // and nothing asks again
  })

  it('leaves a lane that reads a file outside the folder where it was, and still measures it', async () => {
    const h = harness([...STEMS, 'custom-1'], (ids) => ids.map((id) => lane(id, '/lib/Song', id === 'custom-1' ? { sourcePath: '/Users/me/Music/take.mp3', custom: { file: '/lib/Song/take.mp3' } } : {})))
    h.session.arm(1, [h.entries().filter((entry) => entry.id !== 'custom-1'), [{ id: 'custom-1', path: '/Users/me/Music/take.mp3' }]], true)
    await settle()
    h.files.add('/Users/me/Music/take.mp3')
    h.session.relocate(moved('/lib/Renamed')) // custom-1 is not in the map
    await settle()
    expect(h.tracks().find((track) => track.id === 'custom-1')!.sourcePath).toBe('/Users/me/Music/take.mp3')
    for (const path of moved('/lib/Renamed').values()) h.files.add(path)
    h.scans.at(-1)!.answer()
    await settle()
    h.scans.at(-1)!.answer()
    await settle()
    expect(h.tracks().every((track) => track.measuring === undefined)).toBe(true)
    // the stems group was asked first, the added track after it: the same order as the open
    expect(h.scans.slice(-2).map((scan) => scan.request.lanes.map((entry) => entry.id))).toEqual([[...STEMS], ['custom-1']])
  })

  it('only the lanes still owed are asked about again; the ones that landed are not', async () => {
    const h = harness()
    h.session.arm(1, [h.entries().slice(0, 2), h.entries().slice(2)], true)
    await settle()
    h.scans[0].answer() // vocals and drums land
    await settle()
    expect(h.tracks().filter((track) => !track.measuring).map((track) => track.id)).toEqual(['vocals', 'drums'])
    for (const path of moved('/lib/Renamed').values()) h.files.add(path)
    h.session.relocate(moved('/lib/Renamed'))
    await settle()
    const again = h.scans.at(-1)!
    expect(again.request.lanes.map((entry) => entry.id)).toEqual(['bass', 'other', 'guitar'])
    expect(again.request.lanes.every((entry) => entry.path.startsWith('/lib/Renamed/'))).toBe(true)
  })

  it('does not let the stale arm open the inventory gate, nor move the song\'s sequence', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    const settled = vi.fn()
    void h.session.inventory.settled(1).then(settled)
    await settle()
    for (const path of moved('/lib/Renamed').values()) h.files.add(path)
    h.session.relocate(moved('/lib/Renamed'))
    await settle()
    h.scans[0].answer({ guitar: SILENT_LANE_RMS / 2 }) // the OLD arm ends…
    await settle()
    expect(settled).not.toHaveBeenCalled() // …and the analysis keeps waiting for the new one
    h.scans[1].answer({ guitar: SILENT_LANE_RMS / 2 })
    await settle()
    expect(settled).toHaveBeenCalledTimes(1)
    expect(h.audible()).not.toContain('guitar')
  })
})

// ── finding 3: hiding a lane that carries a solo ────────────────────────────

describe('a silent guitar the singer soloed before its RMS arrived', () => {
  const quiet = { guitar: SILENT_LANE_RMS / 2 }

  it('hides a silent lane nobody soloed at once, and never touches the engine\'s solo', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.scans[0].answer(quiet)
    await settle()
    expect(h.tracks().map((track) => track.id)).toEqual(['vocals', 'drums', 'bass', 'other'])
    expect(h.hidden).toEqual([['guitar']])
    expect(h.engine.setSoloAccepted).not.toHaveBeenCalled()
  })

  it('keeps the lane on screen until the engine has ACCEPTED the unsolo, then hides it', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    // The unsolo is in flight: the row — the only control that can clear the solo — is still there.
    expect(h.engine.setSoloAccepted).toHaveBeenCalledWith('guitar', false)
    expect(h.tracks().map((track) => track.id)).toContain('guitar')
    expect(h.hidden).toEqual([])
    // The analyses' inventory does not wait for the engine's answer.
    expect(h.audible()).not.toContain('guitar')
    accept()
    await settle()
    expect(h.tracks().map((track) => track.id)).toEqual(['vocals', 'drums', 'bass', 'other'])
    expect(h.hidden).toEqual([['guitar']])
    expect(h.stuck).toEqual([])
  })

  it('a rejected unsolo leaves the lane on screen, drawn, with its solo showing, and says so', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    h.unsoloMode('reject')
    h.scans[0].answer(quiet)
    await settle()
    const guitar = h.tracks().find((track) => track.id === 'guitar')!
    expect(guitar).toBeDefined() // controllable
    expect(guitar.solo).toBe(true)
    expect(guitar.measuring).toBeUndefined() // and drawn
    expect(guitar.peaks.length).toBeGreaterThan(0)
    expect(h.hidden).toEqual([])
    expect(h.stuck).toHaveLength(1)
    expect(h.stuck[0].ids).toEqual(['guitar'])
    expect(String(h.stuck[0].error)).toContain('native lane update refused')
    expect(h.audible()).not.toContain('guitar') // silent is silent for the analyses
  })

  it('negative control: the old fire-and-forget hid the lane whatever the engine said', () => {
    const rejecting = { setSolo: vi.fn() } // void: a rejection is only logged, the engine keeps the solo
    const tracks = [lane('vocals'), lane('guitar', '/lib/Song', { solo: true })]
    const reads = new Map([['guitar', { duration: 3, peaks: new Float32Array([0.1]), scale: 1, envelope: [], rms: SILENT_LANE_RMS / 2, buffer: null }]])
    const wanted = new Map([['guitar', '/lib/Song/stems/guitar.flac']])
    const { tracks: after, silent } = patchLaneStatistics(tracks, reads, wanted, true)
    for (const id of silent) rejecting.setSolo(id, false)
    expect(after.map((track) => track.id)).toEqual(['vocals']) // hidden…
    expect(rejecting.setSolo).toHaveBeenCalledWith('guitar', false) // …after merely ASKING
  })

  it('keeps the lane when the engine still says it is soloed after accepting (soloed again, or a no-op)', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    h.unsoloMode('ignore') // resolves, and the engine's lane is soloed all the same
    h.scans[0].answer(quiet)
    await settle()
    expect(h.tracks().map((track) => track.id)).toContain('guitar')
    expect(h.tracks().find((track) => track.id === 'guitar')!.solo).toBe(true)
    expect(h.tracks().find((track) => track.id === 'guitar')!.measuring).toBeUndefined()
    expect(h.hidden).toEqual([])
    expect(h.stuck).toEqual([]) // nothing was rejected: the lane is simply the singer's to clear
  })

  it('keeps the row when the singer changed the solo after the release began, though their request is still queued', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    // The singer toggles the still-visible row off and on: both requests queue behind the automatic one.
    h.userSolo('guitar', false)
    h.userSolo('guitar', true)
    accept()
    await settle()
    // The engine accepted the automatic unsolo and has not seen the singer's yet: it says "not soloed".
    expect(h.engineSolo('guitar')).toBe(false)
    expect(h.tracks().map((track) => track.id)).toContain('guitar')
    expect(h.tracks().find((track) => track.id === 'guitar')!.solo).toBe(true) // the singer's last word
    expect(h.hidden).toEqual([])
    expect(h.stuck).toEqual([]) // nothing was refused
    // Their solo then lands on a lane that is still on screen, where it can be cleared.
    h.applyUserQueue()
    expect(h.engineSolo('guitar')).toBe(true)
    expect(h.tracks().map((track) => track.id)).toContain('guitar')
  })

  it('negative control: an unsolo that goes by the engine alone hides the lane the queued solo then takes', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    h.userSolo('guitar', false, false) // a click path that forgot to tell the session
    h.userSolo('guitar', true, false)
    accept()
    await settle()
    h.applyUserQueue()
    expect(h.tracks().map((track) => track.id)).not.toContain('guitar') // hidden...
    expect(h.engineSolo('guitar')).toBe(true) // ...and soloed: everything else is silent, with no row to clear it
  })

  it('hides the lane as before when the singer left the solo alone, whatever else they touched', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    h.userSolo('vocals', true) // another lane: not this one's business
    accept()
    await settle()
    expect(h.tracks().map((track) => track.id)).not.toContain('guitar')
    expect(h.hidden).toEqual([['guitar']])
  })

  it('forgets the singer\'s solos of a song once another song is armed, and keeps them across a re-arm of the same one', async () => {
    const h = harness()
    const revisions = (): number => (h.session as unknown as { soloRevisions: Map<string, number> }).soloRevisions.size
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.session.noteUserSolo('custom-1')
    h.session.noteUserSolo('guitar')
    expect(revisions()).toBe(2)
    // a folder move re-arms the SAME song
    h.session.relocate(new Map(STEMS.map((id) => [id, `/lib/Renamed/stems/${id}.flac`] as const)))
    expect(revisions()).toBe(2)
    // another song takes the window
    h.changeSong()
    h.session.arm(2, [h.entries()], true)
    expect(revisions()).toBe(0)
  })

  it('retires with the song: solo revisions, owed statistics and the waiters of its inventory all go, and a scan in flight lands nowhere', async () => {
    const h = harness()
    const revisions = (): number => (h.session as unknown as { soloRevisions: Map<string, number> }).soloRevisions.size
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.session.noteUserSolo('guitar')
    let released = false
    void h.session.inventory.settled(1).then(() => { released = true })
    await settle()
    expect(released).toBe(false)
    h.session.retire()
    await settle()
    expect(released).toBe(true)
    expect(revisions()).toBe(0)
    h.scans[0].answer(quiet)
    await settle()
    expect(h.tracks().map((track) => track.id)).toContain('guitar') // nothing of the gone song's was hidden
    expect(h.hidden).toEqual([])
    // and nothing is left owed for a later hand-off to measure again
    const scans = h.scans.length
    h.session.relocate(new Map(STEMS.map((id) => [id, `/lib/Renamed/stems/${id}.flac`] as const)))
    await settle()
    expect(h.scans).toHaveLength(scans)
  })

  it('does not hide a lane of a song that has gone while the unsolo was in flight', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    h.changeSong()
    accept()
    await settle()
    expect(h.tracks().map((track) => track.id)).toContain('guitar')
    expect(h.hidden).toEqual([])
  })

  it('asks about the lane again after a folder move that interrupted its unsolo', async () => {
    const h = harness()
    h.session.arm(1, [h.entries()], true)
    await settle()
    h.solo('guitar')
    const accept = h.holdUnsolo()
    h.scans[0].answer(quiet)
    await settle()
    for (const id of STEMS) h.files.add(`/lib/Renamed/stems/${id}.flac`)
    h.session.relocate(new Map(STEMS.map((id) => [id, `/lib/Renamed/stems/${id}.flac`] as const)))
    accept()
    await settle()
    expect(h.tracks().find((track) => track.id === 'guitar')).toBeDefined() // the stale flow hid nothing
    // The lane was still owed, so the new arm measures it at its new path, and lands it.
    expect(h.scans.at(-1)!.request.lanes.map((entry) => entry.id)).toContain('guitar')
    h.scans.at(-1)!.answer(quiet)
    await settle()
    expect(h.tracks().map((track) => track.id)).not.toContain('guitar')
    expect(h.hidden).toEqual([['guitar']])
  })
})
