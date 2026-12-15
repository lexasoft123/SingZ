/**
 * The graph prepared ahead of Play survives a setting that changed nothing.
 *
 * Field log of a song opened on a Mac: `dsp: unload · generation 1` and then
 * `preparing graph · generation 2 · fresh start` about two seconds after the
 * open, with no Play in between. Generation 1 was the graph prepared ahead; a
 * late effect (the beat grid, the metronome, the selection restore) called a
 * setter with the value the engine already held, the setter re-armed the
 * prepare-ahead timer BEFORE its equality early-return, and the perform step
 * discarded the prepared generation without asking whether the new request
 * differed from it. The song then built the identical graph again — seconds of
 * decode — and a Play that landed in that window waited on it.
 *
 * Two layers hold it, and each is pinned on its own below:
 *   1. a setter arms prepare-ahead only after a real change (no timer, so no
 *      device read at all);
 *   2. the perform step keeps the standing generation when the request it would
 *      build is the one that generation was built for — the callers that cannot
 *      tell a no-op in advance (a scrub to where the transport is, a lane
 *      level set to itself, a metronome flag the graph does not carry).
 *
 * The REAL `MultitrackEngine` runs against the REAL `DesktopNativePlaybackClient`;
 * only the preload bridge is a fake, so the assertions are on the IPC the core
 * would receive. A fake client with a stubbed comparison could not catch a
 * projection mismatch, which fails silently as "always different, always rebuild".
 * No wall-clock assertion: time is a fake timer advanced past the 400 ms debounce.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MultitrackEngine } from '../../src/renderer/src/audio/engine'
import {
  DESKTOP_PLAYBACK_CAPABILITY,
  DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS,
  DESKTOP_PLAYBACK_CODEC_BASE_MASK,
  DESKTOP_PLAYBACK_CODEC_BASE_TAG,
  type DesktopPlaybackResult
} from '../../src/shared/types'
import type { BeatInfo } from '../../src/renderer/src/audio/beat'

class Param { value = 0; setTargetAtTime(): void {} }
class Gain { gain = new Param(); connect(): void {}; disconnect(): void {} }
class Context { currentTime = 0; sampleRate = 48000; destination = {}; createGain(): Gain { return new Gain() } }

const grid = (): BeatInfo => ({ beats: [0, 0.5, 1, 1.5, 2], bpm: 120, beatsPerBar: 4, downbeat: 0, downbeats: [0], source: 'auto' })

const result = (generation: string, state: DesktopPlaybackResult['state'] = 'prepared', cleanupComplete?: boolean): DesktopPlaybackResult => ({
  ok: true, errorCode: 'none', error: '', generation, state,
  format: { sampleRate: 48_000, maximumFrames: 4096, nominalBufferFrames: 128, inputChannels: 0, outputChannels: 2 },
  latency: { inputDeviceFrames: 0, outputDeviceFrames: 64, bufferFrames: 128, externalRouteFrames: 0 },
  ...(cleanupComplete === undefined ? {} : { cleanupComplete })
})

interface Bridge {
  /** The graph operations the core received, in order. */
  graph: string[]
  /** How many times the output route was read — what every prepare-ahead
   * decision costs, and what a setter that arms nothing never pays. */
  routeReads: () => number
  /** Move the system's default output, as the user does between prepares. */
  moveOutput: () => void
  /** The lane ids each prepare carried. */
  lanes: string[][]
  /** Hold the next prepare in flight until the returned release is called. */
  holdNextPrepare: () => () => void
}

function installBridge(): Bridge {
  const graph: string[] = []
  const lanes: string[][] = []
  let gate: Promise<void> | null = null
  let generation = 0
  let outputUid = 'speaker'
  const devices = vi.fn(async () => ({
    ok: true, platform: 'darwin', provider: 'coreaudio', defaultInputUid: '', defaultOutputUid: outputUid, error: '',
    devices: [{
      uid: outputUid, label: outputUid, defaultInput: false, defaultOutput: true,
      inputChannels: 0, outputChannels: 2, inputChannelLabels: [], outputChannelLabels: ['L', 'R'],
      nominalSampleRate: 48_000, direction: 'output', accessMode: 'shared', transport: 'built-in',
      monitoringSuitability: 'low-latency', sampleRateRanges: [{ minimumHz: 48_000, maximumHz: 48_000 }],
      bufferFrames: { minimumFrames: 32, maximumFrames: 512, preferredFrames: 128, fundamentalFrames: 1 }
    }]
  }))
  vi.stubGlobal('window', { singz: {
    desktopPlaybackCapability: async () => ({
      available: true, playbackCapability: DESKTOP_PLAYBACK_CAPABILITY,
      mediaCodec: {
        abiVersion: 1, formatMask: DESKTOP_PLAYBACK_CODEC_BASE_MASK, dynamicallyLinkedFfmpeg: false,
        runtimeVersion: '', capabilityTag: DESKTOP_PLAYBACK_CODEC_BASE_TAG, profile: '', target: '',
        extensions: [...DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS]
      }
    }),
    desktopPlaybackProviders: vi.fn(async () => [
      { id: 'coreaudio', label: 'CoreAudio', available: true, errorCode: 'none', detail: '' }]),
    audioHostDevices: devices,
    prepareDesktopPlayback: vi.fn(async (_config: unknown, prepared: Array<{ id: string }>) => {
      const mine = ++generation
      graph.push(`prepare:${mine}`)
      lanes.push(prepared.map(lane => lane.id))
      if (gate) { const held = gate; gate = null; await held }
      return result(String(mine))
    }),
    unloadDesktopPlayback: vi.fn(async (value: string) => { graph.push(`unload:${value}`); return result(value, 'unloaded', true) })
  } })
  return {
    graph, lanes, routeReads: () => devices.mock.calls.length, moveOutput: () => { outputUid = 'headphones' },
    holdNextPrepare: () => {
      let release!: () => void
      gate = new Promise<void>(resolve => { release = resolve })
      return release
    }
  }
}

/** Let the debounce fire and the prepare it starts finish. */
async function settle(engine: MultitrackEngine): Promise<void> {
  await vi.advanceTimersByTimeAsync(400)
  await (engine as unknown as { nativeAheadPending: Promise<void> | null }).nativeAheadPending
}

/** A song opened the way the app opens one: the loader applies the saved
 * settings straight after `load`, and one graph is prepared once they settle. */
async function openSong(bridge: Bridge): Promise<MultitrackEngine> {
  const engine = new MultitrackEngine()
  engine.load([{ id: 'vocals', path: '/stems/vocals.flac', duration: 60, buffer: null }], { graphDocument: null })
  await engine.setBeats(grid())
  await engine.setMetronome({ ...engine.metronome, countInBars: 1 })
  await engine.setRegion({ start: 10, end: 20 }, true)
  await settle(engine)
  expect(bridge.graph).toEqual(['prepare:1'])
  expect((engine as unknown as { nativePlayback: { preparedAhead: boolean } }).nativePlayback.preparedAhead).toBe(true)
  return engine
}

const standing = (engine: MultitrackEngine): boolean =>
  (engine as unknown as { nativePlayback: { preparedAhead: boolean } }).nativePlayback.preparedAhead

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('navigator', { platform: 'MacIntel' })
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('a setting that changed nothing never touches the prepared graph', () => {
  describe('layer 1: a no-op setter arms nothing', () => {
    const noOps: Array<[string, (engine: MultitrackEngine) => Promise<void>]> = [
      ['setBeats (an equal grid, new object)', engine => engine.setBeats(grid())],
      ['setMetronome (an equal config, new object)', engine => engine.setMetronome({ ...engine.metronome })],
      ['setRegion (the same selection and loop)', engine => engine.setRegion({ start: 10, end: 20 }, true)],
      ['setTranspose (the value it already has)', engine => engine.setTranspose(0)],
      ['setTempo (the rate it already has)', engine => engine.setTempo(1)],
      ['setTraining (no training, still none)', engine => engine.setTraining(null)]
    ]
    it.each(noOps)('%s: no timer, no route read, the generation stands', async (_name, noOp) => {
      const bridge = installBridge()
      const engine = await openSong(bridge)
      const reads = bridge.routeReads()
      await noOp(engine)
      expect(vi.getTimerCount()).toBe(0)
      await settle(engine)
      expect(bridge.routeReads()).toBe(reads)
      expect(bridge.graph).toEqual(['prepare:1'])
      expect(standing(engine)).toBe(true)
    })
  })

  describe('layer 2: a re-arm that carries the same request keeps the generation', () => {
    const sameRequest: Array<[string, (engine: MultitrackEngine) => Promise<void> | void]> = [
      // The grid-lines flag is a view setting: the engine holds it, the graph does not carry it.
      ['setMetronome (only the grid-lines flag differs)', engine =>
        engine.setMetronome({ ...engine.metronome, grid: !engine.metronome.grid })],
      ['seek (a scrub to where the transport already is)', engine => engine.seek(engine.position)],
      ['setMuted (the lane is already unmuted)', engine => engine.setMuted('vocals', false)]
    ]
    it.each(sameRequest)('%s: compared against the standing graph, kept', async (_name, act) => {
      const bridge = installBridge()
      const engine = await openSong(bridge)
      const reads = bridge.routeReads()
      await act(engine)
      expect(vi.getTimerCount()).toBe(1) // armed: this is the caller that cannot tell in advance
      await settle(engine)
      expect(bridge.routeReads()).toBeGreaterThan(reads) // and it did compare
      expect(bridge.graph).toEqual(['prepare:1']) // no unload, no second prepare
      expect(standing(engine)).toBe(true)
    })
  })

  describe('a real change re-prepares exactly as before: unload the old graph, prepare the new', () => {
    const changes: Array<[string, (engine: MultitrackEngine) => Promise<void> | void]> = [
      ['setBeats (a different grid)', engine => engine.setBeats({ ...grid(), beats: [0, 0.4, 0.8, 1.2, 1.6], bpm: 150 })],
      ['setMetronome (the count-in changes)', engine => engine.setMetronome({ ...engine.metronome, countInBars: 2 })],
      ['setMetronome (the click volume changes)', engine => engine.setMetronome({ ...engine.metronome, volume: 0.31 })],
      ['setRegion (a different loop)', engine => engine.setRegion({ start: 30, end: 40 }, true)],
      ['setRegion (the loop is dropped)', engine => engine.setRegion(null, false)],
      ['seek (a scrub to a new spot)', engine => engine.seek(12)],
      ['setMuted (a lane is muted)', engine => engine.setMuted('vocals', true)]
    ]
    it.each(changes)('%s', async (_name, change) => {
      const bridge = installBridge()
      const engine = await openSong(bridge)
      await change(engine)
      expect(vi.getTimerCount()).toBe(1)
      await settle(engine)
      expect(bridge.graph).toEqual(['prepare:1', 'unload:1', 'prepare:2'])
      expect(standing(engine)).toBe(true)
    })

    it('the output moved between prepares: the standing graph is for another route, so it is rebuilt', async () => {
      const bridge = installBridge()
      const engine = await openSong(bridge)
      bridge.moveOutput()
      await engine.setMetronome({ ...engine.metronome, grid: !engine.metronome.grid }) // a re-arm that would otherwise keep it
      await settle(engine)
      expect(bridge.graph).toEqual(['prepare:1', 'unload:1', 'prepare:2'])
    })
  })

  it('a no-op after a real change leaves the rebuilt graph alone too (the open sequence end to end)', async () => {
    const bridge = installBridge()
    const engine = await openSong(bridge)
    await engine.setBeats({ ...grid(), bpm: 90, beats: [0, 0.667, 1.333, 2] }) // the beat tracker's answer lands
    await settle(engine)
    expect(bridge.graph).toEqual(['prepare:1', 'unload:1', 'prepare:2'])
    // Then the effects that re-run with the same values: the lyrics, the melody,
    // the selection restore, a new metronome object.
    await engine.setBeats({ ...grid(), bpm: 90, beats: [0, 0.667, 1.333, 2] })
    await engine.setMetronome({ ...engine.metronome })
    await engine.setRegion({ start: 10, end: 20 }, true)
    await settle(engine)
    expect(bridge.graph).toEqual(['prepare:1', 'unload:1', 'prepare:2'])
    expect(standing(engine)).toBe(true)
  })

  it('a take lane set while the first graph is still building ends in a graph that carries the lane', async () => {
    // The loader's prepare and the saved take's prepare queue behind each other;
    // the second finds the first standing and must see that its request differs.
    const bridge = installBridge()
    const release = bridge.holdNextPrepare()
    const engine = new MultitrackEngine()
    engine.load([{ id: 'vocals', path: '/stems/vocals.flac', duration: 60, buffer: null }], { graphDocument: null })
    await vi.advanceTimersByTimeAsync(400)
    expect(bridge.graph).toEqual(['prepare:1'])
    const take = engine.setVoiceTakeLane({ path: '/cache/take.wav' })
    await vi.advanceTimersByTimeAsync(0)
    release()
    await expect(take).resolves.toEqual({ status: 'ready' })
    expect(bridge.graph).toEqual(['prepare:1', 'unload:1', 'prepare:2'])
    expect(bridge.lanes).toEqual([['vocals'], ['vocals', 'voice:take']])
    expect(standing(engine)).toBe(true)
  })
})
