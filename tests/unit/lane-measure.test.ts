import { readFileSync } from 'node:fs'
/** Native open metadata rejects unsupported or unreadable lanes without a browser playback decode. */
import { describe, expect, it, vi } from 'vitest'

import {
  desktopLaneMeasureApplies,
  laneMeasureRequest,
  laneReadFromBuffer,
  measureLaneStatistics,
  measureLanes,
  readLanes,
  readOptionalLanes,
  sampledRms,
  SILENT_LANE_RMS,
  type LaneMeasureHost
} from '../../src/renderer/src/audio/lane-measure'
import { LANE_ENVELOPE_BUCKETS } from '../../src/renderer/src/audio/lane-envelope'
import { bucketsFor, PEAKS_MAXIMUM, PEAKS_MINIMUM, PEAKS_PER_SECOND } from '../../src/renderer/src/audio/peaks'
import {
  DESKTOP_PLAYBACK_CAPABILITY,
  DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS,
  DESKTOP_PLAYBACK_CODEC_BASE_MASK,
  DESKTOP_PLAYBACK_CODEC_BASE_TAG,
  type DesktopPlaybackLaneMeasure,
  type DesktopPlaybackLaneMeasureRequest,
  type DesktopPlaybackRuntimeCapability
} from '../../src/shared/types'

/** A stand-in for AudioBuffer with what the read asks of one. */
function buffer(channels: Float32Array[], sampleRate = 44100): AudioBuffer {
  const length = channels[0]?.length ?? 0
  return {
    length,
    numberOfChannels: channels.length,
    sampleRate,
    duration: length / sampleRate,
    getChannelData: (c: number) => channels[c]
  } as unknown as AudioBuffer
}

const tone = (frames: number, amplitude: number, hz = 440, rate = 44100): Float32Array =>
  Float32Array.from({ length: frames }, (_, i) => amplitude * Math.sin((2 * Math.PI * hz * i) / rate))

const baseRuntime = (): DesktopPlaybackRuntimeCapability => ({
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

const measured = (id: string, over: Partial<DesktopPlaybackLaneMeasure> = {}): DesktopPlaybackLaneMeasure => ({
  id,
  ok: true,
  error: 'ok',
  sampleRate: 44100,
  channels: 2,
  frameCount: 44100 * 3,
  durationSeconds: 3,
  rms: 0.2,
  peaks: Float32Array.from({ length: 3000 }, (_, i) => (i % 2 === 0 ? 0.5 : 0.25)),
  envelope: new Float32Array(LANE_ENVELOPE_BUCKETS).fill(0.2),
  ...over
})

const host = (over: Partial<LaneMeasureHost['api']> = {}, platform: LaneMeasureHost['platform'] = 'darwin'): LaneMeasureHost => ({
  platform,
  api: {
    desktopPlaybackCapability: async () => baseRuntime(),
    measureDesktopPlaybackLanes: async (request) => ({
      ok: true,
      error: '',
      lanes: request.lanes.map((lane) => measured(lane.id))
    }),
    ...over
  }
})

const flacLanes = [
  { id: 'vocals', path: '/lib/song/stems/vocals.flac' },
  { id: 'drums', path: '/lib/song/stems/drums.flac' }
]

describe('sampledRms and laneReadFromBuffer', () => {
  it('reads silence as silence and a tone as its RMS', () => {
    expect(sampledRms(buffer([new Float32Array(44100)]))).toBe(0)
    expect(sampledRms(buffer([tone(44100, 0.5)]))).toBeCloseTo(0.5 / Math.SQRT2, 2)
    expect(sampledRms(buffer([]))).toBe(0)
  })

  it('is the decode path in one object: peaks at bucketsFor, the envelope, the buffer kept', () => {
    const b = buffer([tone(44100 * 3, 0.4), tone(44100 * 3, 0.1)])
    const read = laneReadFromBuffer(b)
    expect(read.duration).toBe(3)
    expect(read.peaks.length).toBe(bucketsFor(3))
    expect(read.peaks.length).toBe(3000)
    expect(read.envelope.length).toBe(LANE_ENVELOPE_BUCKETS)
    expect(read.buffer).toBe(b)
    expect(read.rms).toBeGreaterThan(SILENT_LANE_RMS)
    // Normalized: the loudest bucket reads full height.
    expect(Math.max(...read.peaks)).toBeCloseTo(1, 5)
    expect(read.scale).toBeCloseTo(1 / 0.4, 3)
  })
})

describe('laneMeasureRequest', () => {
  it('sends the renderer peak policy with the lanes', () => {
    expect(laneMeasureRequest(flacLanes)).toEqual({
      lanes: flacLanes,
      peaksPerSecond: PEAKS_PER_SECOND,
      minimumPeaks: PEAKS_MINIMUM,
      maximumPeaks: PEAKS_MAXIMUM
    })
    expect(PEAKS_PER_SECOND).toBe(1000)
    expect(PEAKS_MINIMUM).toBe(2400)
    expect(PEAKS_MAXIMUM).toBe(400_000)
  })
})

describe('desktopLaneMeasureApplies', () => {
  it('is the facade backend decision with neutral controls', async () => {
    expect(await desktopLaneMeasureApplies(flacLanes, host())).toBe(true)
    expect(await desktopLaneMeasureApplies(flacLanes, host({}, 'win32'))).toBe(true)
  })

  it('rejects a platform without a native provider', async () => { await expect(desktopLaneMeasureApplies(flacLanes, host({}, 'other'))).rejects.toMatchObject({ failure: { code: 'provider-unavailable' } }) })

  it('names unavailable native runtimes and unsupported lane formats', async () => {
 await expect(desktopLaneMeasureApplies(flacLanes, host({ desktopPlaybackCapability: async () => ({ ...baseRuntime(), available: false }) }))).rejects.toMatchObject({ failure: { code: 'addon-unavailable' } })
 await expect(desktopLaneMeasureApplies(flacLanes, host({ desktopPlaybackCapability: async () => { throw new Error('no addon') } }))).rejects.toMatchObject({ failure: { code: 'addon-unavailable' } })
 await expect(desktopLaneMeasureApplies([...flacLanes, { id: 'custom-riff', path: '/lib/custom.mp3' }], host())).rejects.toMatchObject({ failure: { code: 'graph-rejected', laneId: 'custom-riff', format: 'mp3' } })
 })
})

describe('measureLanes', () => {
  it('returns the lanes the core measured, normalized for drawing', async () => {
    const { lanes: reads, superseded } = await measureLanes(flacLanes, host())
    expect(superseded).toBe(false)
    expect([...reads.keys()]).toEqual(['vocals', 'drums'])
    const vocals = reads.get('vocals')!
    expect(vocals.duration).toBe(3)
    expect(vocals.buffer).toBeNull()
    expect(vocals.rms).toBe(0.2)
    expect(vocals.envelope).toHaveLength(LANE_ENVELOPE_BUCKETS)
    expect(vocals.envelope[0]).toBeCloseTo(0.2, 6)
    // normalizePeaks: 0.5 is the loudest bucket, lifted to 1 at scale 2.
    expect(vocals.scale).toBe(2)
    expect(vocals.peaks[0]).toBe(1)
    expect(vocals.peaks[1]).toBe(0.5)
  })

  it('keeps refused lanes out of drawing metadata', async () => {
    const { lanes: reads } = await measureLanes(
      flacLanes,
      host({
        measureDesktopPlaybackLanes: async (request) => ({
          ok: true,
          error: '',
          lanes: request.lanes.map((lane) =>
            lane.id === 'drums'
              ? measured(lane.id, { ok: false, error: 'unsupported-format', peaks: new Float32Array(0), envelope: new Float32Array(0) })
              : measured(lane.id)
          )
        })
      })
    )
    expect([...reads.keys()]).toEqual(['vocals'])
  })

  it('refuses a wrongly shaped lane rather than drawing it', async () => {
    const wrong: Partial<DesktopPlaybackLaneMeasure>[] = [
      { envelope: new Float32Array(95) },
      { peaks: new Float32Array(0) },
      { durationSeconds: 0 },
      { durationSeconds: Number.NaN },
      { rms: Number.NaN },
      { peaks: [0.5, 0.5] as unknown as Float32Array }
    ]
    for (const over of wrong) {
      const { lanes: reads } = await measureLanes(
        [flacLanes[0]],
        host({
          measureDesktopPlaybackLanes: async () => ({ ok: true, error: '', lanes: [measured('vocals', over)] })
        })
      )
      expect(reads.size, JSON.stringify(Object.keys(over))).toBe(0)
    }
  })

  it('publishes a typed preparation failure when measurement is unavailable', async () => {
 await expect(measureLanes(flacLanes, host({ measureDesktopPlaybackLanes: async () => { throw new Error('ipc down') } }))).rejects.toMatchObject({ failure: { code: 'prepare-failed' } })
 await expect(measureLanes(flacLanes, host({ measureDesktopPlaybackLanes: async () => ({ ok: false, error: 'no addon', lanes: [] }) }))).rejects.toMatchObject({ failure: { code: 'prepare-failed', detail: 'no addon' } })
 })

  it('asks nothing when the measure does not apply, or there is nothing to measure', async () => { const measure=vi.fn(); await expect(measureLanes(flacLanes,host({measureDesktopPlaybackLanes:measure},'other'))).rejects.toThrow(); expect((await measureLanes([],host({measureDesktopPlaybackLanes:measure}))).lanes.size).toBe(0); expect(measure).not.toHaveBeenCalled() })

  it('takes the song-wide gate over its own, in both directions', async () => {
    const measure = vi.fn(async (request: DesktopPlaybackLaneMeasureRequest) => ({
      ok: true,
      error: '',
      lanes: request.lanes.map((lane) => measured(lane.id))
    }))
    // Six FLAC stems on their own would say native; the song also has an mp3
    // custom track, so the caller decided "legacy" over all seven and the
    // stems must not be measured — Play would refuse native and decode them
    // in front of the first sound.
    expect((await measureLanes(flacLanes, { ...host({ measureDesktopPlaybackLanes: measure }), applies: false })).lanes.size).toBe(0)
    expect(measure).not.toHaveBeenCalled()
    // And a caller that decided "native" over the whole song is not second-
    // guessed over a part of it.
    expect((await measureLanes(flacLanes, { ...host({ measureDesktopPlaybackLanes: measure }), applies: true })).lanes.size).toBe(2)
  })

  it('reports a superseded measure rather than decoding the song being left', async () => {
    const outcome = await measureLanes(
      flacLanes,
      host({
        measureDesktopPlaybackLanes: async (request) => ({
          ok: true,
          error: '',
          lanes: request.lanes.map((lane) =>
            measured(lane.id, { ok: false, error: 'cancelled', peaks: new Float32Array(0), envelope: new Float32Array(0) })
          )
        })
      })
    )
    expect(outcome.superseded).toBe(true)
    expect(outcome.lanes.size).toBe(0)
    const decode = vi.fn()
    const read = await readLanes(
      flacLanes,
      decode,
      host({
        measureDesktopPlaybackLanes: async (request) => ({
          ok: true,
          error: '',
          lanes: request.lanes.map((lane) =>
            measured(lane.id, { ok: false, error: 'cancelled', peaks: new Float32Array(0), envelope: new Float32Array(0) })
          )
        })
      })
    )
    expect(read.superseded).toBe(true)
    expect(decode).not.toHaveBeenCalled()
  })
})

describe('readLanes', () => {
  it('uses native measurement for supported ALSA lanes on Linux without Chromium decoding', async () => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => key === 'singz.desktop.native-playback' ? '1' : null
    })
    try {
      const decode = vi.fn(async () => buffer([tone(44100, 0.5)]))
      const measure = vi.fn(async (request: DesktopPlaybackLaneMeasureRequest) => ({
        ok: true,
        error: '',
        lanes: request.lanes.map((lane) => measured(lane.id))
      }))
      const { reads, errors, superseded } = await readLanes(
        flacLanes,
        decode,
        host({ measureDesktopPlaybackLanes: measure }, 'linux')
      )
      expect(superseded).toBe(false)
      expect(errors.size).toBe(0)
      expect([...reads.keys()]).toEqual(['vocals', 'drums'])
      expect(measure).toHaveBeenCalledTimes(1)
      expect(measure).toHaveBeenCalledWith(laneMeasureRequest(flacLanes))
      expect(decode).not.toHaveBeenCalled()
      expect([...reads.values()].every((lane) => lane.buffer === null)).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports each refused native lane without decoding it in Chromium', async () => {
 const decode=vi.fn(async()=>buffer([tone(4410,.5)]))
 const {reads,errors}=await readLanes(flacLanes,decode,host({measureDesktopPlaybackLanes:async request=>({ok:true,error:'',lanes:request.lanes.map(lane=>measured(lane.id,lane.id==='vocals'?{}:{ok:false,error:'io-error'}))})}))
 expect([...reads.keys()]).toEqual(['vocals']); expect([...errors.keys()]).toEqual(['drums']); expect(errors.get('drums')).toMatchObject({failure:{code:'io-error',laneId:'drums'}}); expect(decode).not.toHaveBeenCalled()
 })

  it('refuses unavailable native measurement without decoding any lane', async () => { const decode=vi.fn(async()=>buffer([tone(4410,.5)])); await expect(readLanes(flacLanes,decode,host({},'other'))).rejects.toMatchObject({failure:{code:'provider-unavailable'}}); expect(decode).not.toHaveBeenCalled() })
})


describe('optional custom lane admission', () => {
  it('opens required FLAC stems while dropping unsupported MP3 and M4A custom tracks', async () => {
    const measure = vi.fn(async (request: DesktopPlaybackLaneMeasureRequest) => ({
      ok: true, error: '', lanes: request.lanes.map(lane => measured(lane.id))
    }))
    const api = host({ measureDesktopPlaybackLanes: measure })
    const decode = vi.fn(async () => { throw new Error('Browser decode is forbidden') })
    expect(await desktopLaneMeasureApplies(flacLanes, api)).toBe(true)
    const stems = await readLanes(flacLanes, decode, { ...api, applies: true })
    const extras = await readOptionalLanes([
      { id: 'harmony', path: '/song/harmony.mp3' },
      { id: 'reference', path: '/song/reference.m4a' },
      { id: 'guide', path: '/song/guide.wav' }
    ], decode, api, flacLanes)
    expect([...stems.reads.keys()]).toEqual(['vocals', 'drums'])
    expect([...extras.reads.keys()]).toEqual(['guide'])
    expect([...extras.errors.keys()]).toEqual(['harmony', 'reference'])
    for (const id of ['harmony', 'reference']) expect(extras.errors.get(id)).toMatchObject({
      failure: { code: 'graph-rejected', laneId: id }
    })
    expect(measure.mock.calls.map(([request]) => request.lanes.map(lane => lane.id))).toEqual([
      ['vocals', 'drums'], ['guide']
    ])
    expect(decode).not.toHaveBeenCalled()
  })

  it('still rejects an unsupported required stem instead of dropping it', async () => {
    await expect(desktopLaneMeasureApplies([{ id: 'vocals', path: '/song/vocals.m4a' }], host()))
      .rejects.toMatchObject({ failure: { code: 'graph-rejected', laneId: 'vocals' } })
  })

  it('drops an optional track that would exceed the native lane limit', async () => {
    const required = Array.from({ length: 15 }, (_, index) => ({ id: `stem-${index}`, path: `/song/${index}.flac` }))
    const read = await readOptionalLanes([
      { id: 'first', path: '/song/first.wav' }, { id: 'overflow', path: '/song/overflow.wav' }
    ], vi.fn(), host(), required)
    expect([...read.errors.keys()]).toEqual(['overflow'])
    expect(read.errors.get('overflow')).toMatchObject({ failure: { code: 'graph-rejected' } })
  })
})


it('wires project open and post-split stem admission independently of optional custom tracks', () => {
  const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
  const requiredCalls = [...app.matchAll(/desktopLaneMeasureApplies\(\[([\s\S]*?)\]\)/g)]
  expect(requiredCalls.length).toBe(3)
  for (const [, lanes] of requiredCalls) {
    expect(lanes).not.toContain('.custom')
    expect(lanes).not.toContain('kept.map')
  }
  expect(app.match(/await (?:checked\()?readOptionalLanes\(/g)).toHaveLength(2)
  expect(app).toContain("setNotice(t('app.load.laneMissing'")
})

/**
 * The progressive open: a song opens on its lanes' HEADERS and the drawing
 * statistics land afterwards. The host below answers a header probe
 * (`statistics: false`) at once and HOLDS every statistics request until the
 * test releases it — the shape of one lane whose first read waits on a cloud
 * download — so these tests decide by what resolved, never by how long it took.
 */
describe('progressive open', () => {
  const probed = (id: string, over: Partial<DesktopPlaybackLaneMeasure> = {}): DesktopPlaybackLaneMeasure =>
    measured(id, { rms: 0, peaks: new Float32Array(0), envelope: new Float32Array(0), ...over })

  function heldHost(probe: (id: string) => DesktopPlaybackLaneMeasure = probed) {
    const requests: DesktopPlaybackLaneMeasureRequest[] = []
    const held: { request: DesktopPlaybackLaneMeasureRequest; release: (result?: DesktopPlaybackLaneMeasure[]) => void }[] = []
    let heldArrived!: () => void
    const arrived = new Promise<'held'>((resolve) => { heldArrived = () => resolve('held') })
    const api: LaneMeasureHost['api'] = {
      desktopPlaybackCapability: async () => baseRuntime(),
      measureDesktopPlaybackLanes: (request) => {
        requests.push(request)
        if (request.statistics === false) {
          return Promise.resolve({ ok: true, error: '', lanes: request.lanes.map((lane) => probe(lane.id)) })
        }
        return new Promise((resolve) => {
          held.push({
            request,
            release: (lanes) => resolve({ ok: true, error: '', lanes: lanes ?? request.lanes.map((lane) => measured(lane.id)) })
          })
          heldArrived()
        })
      }
    }
    return { host: { platform: 'darwin' as const, api }, requests, held, arrived }
  }

  it('opens on the headers while a lane\'s statistics are still being read', async () => {
    const { host: fake, held, arrived } = heldHost()
    const open = readLanes(flacLanes, vi.fn(), fake, { progressive: true })
    // Whichever settles first decides it: today's open asks for the full
    // measure, which is held, so the open never resolves and `arrived` wins.
    const first = await Promise.race([open.then(() => 'open' as const), arrived])
    expect(first).toBe('open')
    const read = await open
    expect(read.superseded).toBe(false)
    expect(read.errors.size).toBe(0)
    expect([...read.heads.keys()]).toEqual(['vocals', 'drums'])
    expect(read.heads.get('vocals')).toMatchObject({ duration: 3, sampleRate: 44100, channels: 2 })
    expect(read.reads.size).toBe(0)
    expect(held).toHaveLength(0)
  })

  it('asks for a probe only when progressive, and for the full request otherwise', async () => {
    const { host: fake, requests } = heldHost()
    await readLanes(flacLanes, vi.fn(), fake, { progressive: true })
    expect(requests[0]).toEqual({ ...laneMeasureRequest(flacLanes), statistics: false })
    // Box and every one-shot caller still send the four-key request its wire
    // schema validates, with no `statistics` key at all.
    const complete = { platform: 'darwin' as const, api: { ...fake.api, measureDesktopPlaybackLanes: vi.fn(async (request: DesktopPlaybackLaneMeasureRequest) => ({
      ok: true, error: '', lanes: request.lanes.map((lane) => measured(lane.id))
    })) } }
    const whole = await readLanes(flacLanes, vi.fn(), complete)
    expect(complete.api.measureDesktopPlaybackLanes).toHaveBeenCalledWith(laneMeasureRequest(flacLanes))
    expect(Object.keys(complete.api.measureDesktopPlaybackLanes.mock.calls[0][0])).not.toContain('statistics')
    expect([...whole.reads.keys()]).toEqual(['vocals', 'drums'])
    expect(whole.heads.size).toBe(0)
  })

  it('keeps a lane the cache already measured whole, beside lanes known by header', async () => {
    const { host: fake } = heldHost((id) => (id === 'vocals' ? measured(id) : probed(id)))
    const read = await readLanes(flacLanes, vi.fn(), fake, { progressive: true })
    expect([...read.reads.keys()]).toEqual(['vocals'])
    expect(read.reads.get('vocals')).toMatchObject({ duration: 3, rms: 0.2, buffer: null })
    expect(read.reads.get('vocals')!.peaks.length).toBeGreaterThan(0)
    expect([...read.heads.keys()]).toEqual(['drums'])
  })

  it('refuses a probe that is not a header: no length, or statistics of the wrong shape', async () => {
    for (const over of [
      { durationSeconds: 0 },
      { durationSeconds: Number.NaN },
      { frameCount: 0 },
      { sampleRate: 0 },
      { channels: 0 },
      { envelope: new Float32Array(95) },
      { peaks: new Float32Array(0), envelope: new Float32Array(96) }
    ] as Partial<DesktopPlaybackLaneMeasure>[]) {
      const { host: fake } = heldHost((id) => probed(id, over))
      const read = await readLanes([flacLanes[0]], vi.fn(), fake, { progressive: true })
      expect(read.heads.size, JSON.stringify(Object.keys(over))).toBe(0)
      expect(read.reads.size).toBe(0)
      expect([...read.errors.keys()]).toEqual(['vocals'])
    }
    const refused = heldHost((id) => probed(id, { ok: false, error: 'io-error', durationSeconds: 0, frameCount: 0 }))
    const read = await readLanes([flacLanes[0]], vi.fn(), refused.host, { progressive: true })
    expect(read.errors.get('vocals')).toMatchObject({ failure: { code: 'io-error', laneId: 'vocals' } })
  })

  it('a failed custom-track probe drops only that track, never the song', async () => {
    const { host: fake } = heldHost((id) => (id === 'riff' ? probed(id, { ok: false, error: 'io-error', durationSeconds: 0, frameCount: 0 }) : probed(id)))
    const stems = await readLanes(flacLanes, vi.fn(), { ...fake, applies: true }, { progressive: true })
    const extras = await readOptionalLanes([
      { id: 'guide', path: '/song/guide.wav' },
      { id: 'riff', path: '/song/riff.wav' }
    ], vi.fn(), fake, flacLanes, { progressive: true })
    expect([...stems.heads.keys()]).toEqual(['vocals', 'drums'])
    expect(stems.errors.size).toBe(0)
    expect([...extras.heads.keys()]).toEqual(['guide'])
    expect([...extras.errors.keys()]).toEqual(['riff'])
    expect(extras.superseded).toBe(false)
    // A stem that cannot be probed is the song's failure, as it always was:
    // the caller finds it in neither map and throws.
    const lost = heldHost((id) => (id === 'drums' ? probed(id, { ok: false, error: 'malformed-data', durationSeconds: 0, frameCount: 0 }) : probed(id)))
    const sunk = await readLanes(flacLanes, vi.fn(), lost.host, { progressive: true })
    expect(sunk.heads.has('drums') || sunk.reads.has('drums')).toBe(false)
    expect(sunk.errors.get('drums')).toMatchObject({ failure: { code: 'malformed-data', laneId: 'drums' } })
  })

  it('reports a superseded probe without delivering anything', async () => {
    const { host: fake } = heldHost((id) => probed(id, { ok: false, error: 'cancelled', durationSeconds: 0, frameCount: 0 }))
    const read = await readLanes(flacLanes, vi.fn(), fake, { progressive: true })
    expect(read.superseded).toBe(true)
    expect(read.heads.size + read.reads.size).toBe(0)
  })

  describe('measureLaneStatistics', () => {
    const settle = async (): Promise<void> => { for (let i = 0; i < 20; ++i) await Promise.resolve() }
    const never = (): boolean => true

    it('patches the lane when its statistics arrive, and not before', async () => {
      const { host: fake, held, requests } = heldHost()
      const onGroup = vi.fn()
      const run = measureLaneStatistics([flacLanes], fake, { isCurrent: never, onGroup })
      await settle()
      expect(held).toHaveLength(1)
      expect(held[0].request).toEqual(laneMeasureRequest(flacLanes))
      expect(onGroup).not.toHaveBeenCalled()
      held[0].release()
      await run
      expect(onGroup).toHaveBeenCalledTimes(1)
      const [reads, errors] = onGroup.mock.calls[0]
      expect([...reads.keys()]).toEqual(['vocals', 'drums'])
      expect(reads.get('vocals')).toMatchObject({ duration: 3, rms: 0.2, buffer: null })
      expect(reads.get('vocals').peaks[0]).toBe(1)
      expect(errors.size).toBe(0)
      expect(requests.every((request) => request.statistics !== false)).toBe(true)
    })

    it('drops the statistics of a song that has been superseded', async () => {
      const { host: fake, held } = heldHost()
      let current = true
      const onGroup = vi.fn()
      const run = measureLaneStatistics([flacLanes], fake, { isCurrent: () => current, onGroup })
      await settle()
      current = false
      held[0].release()
      await run
      expect(onGroup).not.toHaveBeenCalled()
      // And a song already gone is not even asked about.
      const again = heldHost()
      await measureLaneStatistics([flacLanes], again.host, { isCurrent: () => false, onGroup })
      expect(again.requests).toHaveLength(0)
    })

    it('waits for the graph prepare before it reads anything', async () => {
      const { host: fake, requests, held } = heldHost()
      let prepared!: () => void
      const after = new Promise<void>((resolve) => { prepared = resolve })
      const run = measureLaneStatistics([flacLanes], fake, { after, isCurrent: never, onGroup: vi.fn() })
      await settle()
      expect(requests).toHaveLength(0)
      prepared()
      await settle()
      expect(requests).toHaveLength(1)
      held[0].release()
      await run
      // A prepare that fails only releases it.
      const failing = heldHost()
      const rejected = measureLaneStatistics([flacLanes], failing.host, { after: Promise.reject(new Error('prepare failed')), isCurrent: never, onGroup: vi.fn() })
      await settle()
      expect(failing.requests).toHaveLength(1)
      failing.held[0].release()
      await rejected
    })

    it('reads one group at a time, so the core never cancels the first with the second', async () => {
      const { host: fake, requests, held } = heldHost()
      const groups = [flacLanes, [{ id: 'riff', path: '/song/riff.wav' }]]
      const onGroup = vi.fn()
      const run = measureLaneStatistics(groups, fake, { isCurrent: never, onGroup })
      await settle()
      expect(requests).toHaveLength(1)
      held[0].release()
      await settle()
      expect(onGroup).toHaveBeenCalledTimes(1)
      expect(requests).toHaveLength(2)
      expect(requests[1].lanes.map((lane) => lane.id)).toEqual(['riff'])
      held[1].release()
      await run
      expect(onGroup.mock.calls.map(([reads]) => [...reads.keys()])).toEqual([['vocals', 'drums'], ['riff']])
    })

    it('asks again when a later measure cancelled it while its song is still open, and then gives up', async () => {
      const cancelled = (id: string): DesktopPlaybackLaneMeasure => measured(id, { ok: false, error: 'cancelled', peaks: new Float32Array(0), envelope: new Float32Array(0) })
      const { host: fake, held } = heldHost()
      const onGroup = vi.fn()
      const run = measureLaneStatistics([flacLanes], fake, { isCurrent: never, onGroup })
      await settle()
      held[0].release(flacLanes.map((lane) => cancelled(lane.id)))
      await settle()
      expect(held).toHaveLength(2)
      expect(onGroup).not.toHaveBeenCalled()
      held[1].release()
      await run
      expect([...onGroup.mock.calls[0][0].keys()]).toEqual(['vocals', 'drums'])

      const stubborn = heldHost()
      const given = vi.fn()
      const second = measureLaneStatistics([flacLanes], stubborn.host, { isCurrent: never, onGroup: given })
      for (let attempt = 0; attempt < 3; ++attempt) {
        await settle()
        stubborn.held[attempt].release(flacLanes.map((lane) => cancelled(lane.id)))
      }
      await second
      expect(stubborn.held).toHaveLength(3)
      expect(given).toHaveBeenCalledTimes(1)
      expect(given.mock.calls[0][0].size).toBe(0)
      expect([...given.mock.calls[0][1].keys()]).toEqual(['vocals', 'drums'])
    })

    it('says why a lane got no statistics instead of failing the song', async () => {
      const { host: fake, held } = heldHost()
      const onGroup = vi.fn()
      const run = measureLaneStatistics([flacLanes], fake, { isCurrent: never, onGroup })
      await settle()
      held[0].release([measured('vocals'), measured('drums', { ok: false, error: 'io-error', peaks: new Float32Array(0), envelope: new Float32Array(0) })])
      await run
      const [reads, errors] = onGroup.mock.calls[0]
      expect([...reads.keys()]).toEqual(['vocals'])
      expect(errors.get('drums')).toMatchObject({ failure: { code: 'io-error', laneId: 'drums' } })

      const down = {
        platform: 'darwin' as const,
        api: { desktopPlaybackCapability: async () => baseRuntime(), measureDesktopPlaybackLanes: async () => { throw new Error('ipc down') } }
      }
      const failed = vi.fn()
      await expect(measureLaneStatistics([flacLanes], down, { isCurrent: never, onGroup: failed })).resolves.toBeUndefined()
      expect([...failed.mock.calls[0][1].keys()]).toEqual(['vocals', 'drums'])
    })
  })

  it('is wired into the open and the hot-swap and nowhere else', () => {
    const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
    // Stems and added tracks, on the open and on the post-split swap.
    expect(app.match(/progressive: true/g)).toHaveLength(4)
    // ...which each arm the late statistics once: the open of a split project,
    // the open of an unsplit one (its added tracks), the swap — and the
    // vocal re-split's commit, the one other place that moves `loadSeq` and
    // keeps lanes (so lanes still on their headers would be orphaned).
    expect(app.match(/armLaneStatistics\(/g)).toHaveLength(4)
    // Every `++loadSeq` that keeps lanes re-arms; the open replaces them all,
    // and the delete clears the song.
    expect(app.match(/\+\+loadSeq\.current/g)).toHaveLength(3)
    // The Box transport takes complete reads or none.
    expect(readFileSync('src/renderer/src/box/transport.ts', 'utf8')).not.toContain('progressive')
  })
})
