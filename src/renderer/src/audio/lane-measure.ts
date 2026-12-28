/** Native lane measurements provide duration and waveforms without a playback decode.
 * Offline analysis and editor decodes remain separate callers. */
import type { DesktopPlaybackLaneMeasure, DesktopPlaybackLaneMeasureRequest, SingzApi } from '../../../shared/types'
import { LANE_ENVELOPE_BUCKETS, laneEnvelope } from './lane-envelope'
import { detectedDesktopPlatform } from './native-playback-preference'
import {
  PEAKS_MAXIMUM,
  PEAKS_MINIMUM,
  PEAKS_PER_SECOND,
  computePeaks,
  normalizePeaks
} from './peaks'

/** A lane's drawing statistics and length, however they were obtained. */
export interface LaneRead {
  duration: number
  /** Normalized for drawing, `scale` beside it — see normalizePeaks. */
  peaks: Float32Array
  scale: number
  /** The phones' seek-bar envelope, saved into project.json. */
  envelope: number[]
  /** Whole-lane RMS: the silent guitar/piano test. */
  rms: number
  /** Chromium's decode when this lane was decoded; null when the core
   *  measured it and nothing in the renderer holds its samples. */
  buffer: AudioBuffer | null
}

/**
 * A lane known by its HEADER alone: the length and the format are exact, the
 * picture (peaks, envelope) and the silent-lane test are still owed. This is
 * all a song needs to open — the timeline, the loop default, the seek clamps
 * and the native graph's adoption signature are made of durations — and it
 * costs an open of the file where the statistics cost a decode of it.
 */
export interface LaneHead {
  duration: number
  frames: number
  sampleRate: number
  channels: number
}

/** A lane whose RMS is under this is hidden when it is a guitar or piano lane. */
export const SILENT_LANE_RMS = 0.004

/**
 * The silent-lane test as the decode path has always taken it: channel 0,
 * every `step`th sample. The measured path reads every sample of every
 * channel; both are "is there anything here at all", and a lane that is
 * silent is silent either way.
 */
export function sampledRms(buffer: AudioBuffer): number {
  if (buffer.length === 0 || buffer.numberOfChannels === 0) return 0
  const data = buffer.getChannelData(0)
  let energy = 0
  const step = Math.max(1, Math.floor(data.length / 200000))
  let n = 0
  for (let j = 0; j < data.length; j += step) {
    energy += data[j] * data[j]
    n++
  }
  return Math.sqrt(energy / Math.max(1, n))
}

export function laneReadFromBuffer(buffer: AudioBuffer): LaneRead {
  const { peaks, scale } = computePeaks(buffer)
  return {
    duration: buffer.duration,
    peaks,
    scale,
    envelope: laneEnvelope(buffer),
    rms: sampledRms(buffer),
    buffer
  }
}

export interface LaneEntry {
  id: string
  path: string
}

/** What the measure talks to: the preload API, and the platform the
 *  decision is made for — detected, unless a test says otherwise. */
export interface LaneMeasureHost {
  api: Pick<SingzApi, 'desktopPlaybackCapability' | 'measureDesktopPlaybackLanes'>
  platform?: ReturnType<typeof detectedDesktopPlatform>
  /** Admission over the complete song, shared by each partial lane read. */
  applies?: boolean
}

const liveHost = (): LaneMeasureHost => ({ api: window.singz })

/** Load one capability snapshot for admission of required or optional lanes. */
async function laneAdmissionSelector(host: LaneMeasureHost): Promise<
  (lanes: LaneEntry[]) => import('./desktop-native-playback').DesktopPlaybackBackendDecision
> {
  const platform = host.platform ?? detectedDesktopPlatform()
  const { DesktopNativePlaybackError, selectDesktopPlaybackBackend } = await import('./desktop-native-playback')
  let runtime
  try { runtime = await host.api.desktopPlaybackCapability() }
  catch (error) { throw new DesktopNativePlaybackError('addon-unavailable', String(error)) }
  return lanes => selectDesktopPlaybackBackend(platform, {
    playbackRate: 1,
    transpose: 0,
    training: null,
    lanes,
    runtime,
    requestedProvider: platform === 'win32' ? undefined : platform === 'linux' ? 'alsa' : 'coreaudio'
  })
}

/** Required song lanes must be admitted; an unsupported stem blocks opening. */
export async function desktopLaneMeasureApplies(
  lanes: LaneEntry[],
  host: LaneMeasureHost = liveHost()
): Promise<boolean> {
  const decision = (await laneAdmissionSelector(host))(lanes)
  if (decision.backend !== 'native') throw Object.assign(new Error(decision.reason), { failure: decision.failure })
  return true
}

/** The measure's request for these lanes, at the renderer's own peak policy. */
export function laneMeasureRequest(lanes: LaneEntry[]): DesktopPlaybackLaneMeasureRequest {
  return {
    lanes: lanes.map(({ id, path }) => ({ id, path })),
    peaksPerSecond: PEAKS_PER_SECOND,
    minimumPeaks: PEAKS_MINIMUM,
    maximumPeaks: PEAKS_MAXIMUM
  }
}

export interface LaneMeasureOutcome {
  /** The lanes the core could measure, by id. */
  lanes: Map<string, LaneRead>
  /** A header probe's lanes that came back without statistics: readable, with
   *  their drawing still to be measured. A lane the lane-measure cache already
   *  held is in `lanes`, complete, whichever way it was asked for. */
  heads: Map<string, LaneHead>
  /**
   * True when a later measure superseded this one — the singer opened
   * another song while it ran, and the addon answered every lane
   * `cancelled`. Nothing about this song is wanted any more, least of all a
   * decode of it: the caller drops the song on its own load guard instead.
   */
  superseded: boolean
  errors?: Map<string, unknown>
}

/** A probe's lane without statistics: the header, and nothing else in it. */
function headOf(lane: DesktopPlaybackLaneMeasure): LaneHead | null {
  if (
    !lane.ok || lane.peaks?.length !== 0 || lane.envelope?.length !== 0 ||
    !Number.isFinite(lane.durationSeconds) || lane.durationSeconds <= 0 ||
    !Number.isInteger(lane.sampleRate) || lane.sampleRate <= 0 ||
    !Number.isInteger(lane.channels) || lane.channels <= 0 ||
    !Number.isInteger(lane.frameCount) || lane.frameCount <= 0
  ) return null
  return { duration: lane.durationSeconds, frames: lane.frameCount, sampleRate: lane.sampleRate, channels: lane.channels }
}

/**
 * Measure native lanes, preserving per-lane failures for a named error.
 * `probe` asks for the headers only (`statistics: false`): a lane the core has
 * measured before still comes back whole, in `lanes`; one it has not comes
 * back in `heads`, readable and with its drawing owed.
 */
export async function measureLanes(
  lanes: LaneEntry[],
  host: LaneMeasureHost = liveHost(),
  options: { probe?: boolean } = {}
): Promise<LaneMeasureOutcome> {
  const out = new Map<string, LaneRead>()
  const heads = new Map<string, LaneHead>()
  if (lanes.length === 0) return { lanes: out, heads, superseded: false }
  const applies = host.applies ?? (await desktopLaneMeasureApplies(lanes, host))
  if (!applies) return { lanes: out, heads, superseded: false }
  let result
  try {
    result = await host.api.measureDesktopPlaybackLanes(
      options.probe ? { ...laneMeasureRequest(lanes), statistics: false } : laneMeasureRequest(lanes)
    )
  }
  catch (error) { throw Object.assign(new Error(String(error)), { failure: { code: 'prepare-failed', detail: String(error) } }) }
  if (!result.ok) throw Object.assign(new Error(result.error), { failure: { code: 'prepare-failed', detail: result.error } })
  if (result.lanes.length > 0 && result.lanes.every((lane) => !lane.ok && lane.error === 'cancelled')) {
    return { lanes: out, heads, superseded: true }
  }
  const errors = new Map<string, unknown>()
  for (const lane of result.lanes) {
    if (options.probe) {
      const head = headOf(lane)
      if (head) { heads.set(lane.id, head); continue }
    }
    // Never draw malformed metadata or turn a failed native lane into a browser decode.
    if (
      !lane.ok ||
      !Number.isFinite(lane.durationSeconds) || lane.durationSeconds <= 0 ||
      !(lane.peaks instanceof Float32Array) || lane.peaks.length === 0 ||
      !(lane.envelope instanceof Float32Array) || lane.envelope.length !== LANE_ENVELOPE_BUCKETS ||
      !Number.isFinite(lane.rms)
    ) {
      const detail = `${lane.id}: ${lane.error || 'invalid lane measurement'}`
      errors.set(lane.id, Object.assign(new Error(detail), { failure: { code: ['invalid-argument', 'cancelled', 'io-error', 'unsupported-format', 'malformed-data', 'limit-exceeded', 'resource-exhausted'].includes(lane.error) ? lane.error : 'format-unreadable', laneId: lane.id,
        detail, format: lanes.find(entry => entry.id === lane.id)?.path.split('.').pop() } }))
      continue
    }
    const { peaks, scale } = normalizePeaks(lane.peaks)
    out.set(lane.id, {
      duration: lane.durationSeconds,
      peaks,
      scale,
      envelope: Array.from(lane.envelope),
      rms: lane.rms,
      buffer: null
    })
  }
  return { lanes: out, heads, superseded: false, errors }
}

export interface LaneReadOptions {
  /**
   * Open on the lanes' headers and leave their statistics for later
   * (`measureLaneStatistics`): the call resolves with every readable lane in
   * `reads` (complete — the cache held them) or `heads` (header only). Without
   * it every lane is measured whole before the call returns, which is what the
   * Box transport and the one-shot callers want.
   */
  progressive?: boolean
}

export interface LaneReadResult {
  /** Lanes with their statistics: measured, or held by the lane-measure cache. */
  reads: Map<string, LaneRead>
  /** Progressive only: readable lanes whose statistics are still to come. */
  heads: Map<string, LaneHead>
  errors: Map<string, unknown>
  superseded: boolean
}

/** Read drawing metadata without decoding an unreadable lane in Chromium. */
export async function readLanes(
  lanes: LaneEntry[],
  _decode: (path: string) => Promise<AudioBuffer>,
  host: LaneMeasureHost = liveHost(),
  options: LaneReadOptions = {}
): Promise<LaneReadResult> {
  const measured = await measureLanes(lanes, host, { probe: options.progressive === true })
  const reads = measured.lanes
  const heads = measured.heads
  const errors = new Map<string, unknown>()
  if (measured.superseded) return { reads, heads, errors, superseded: true }
  for (const lane of lanes) {
    if (reads.has(lane.id) || heads.has(lane.id)) continue
    const detail = `${lane.id}: native lane measurement is unavailable`
    errors.set(lane.id, measured.errors?.get(lane.id) ?? Object.assign(new Error(detail), {
      failure: { code: 'format-unreadable', laneId: lane.id, detail, format: lane.path.split('.').pop() }
    }))
  }
  return { reads, heads, errors, superseded: false }
}


/** Custom tracks are optional: reject only the offending track, never its song.
 * Admission includes the required stems and already-admitted tracks so the
 * complete playable set still respects the native lane limit. */
export async function readOptionalLanes(
  lanes: LaneEntry[],
  decode: (path: string) => Promise<AudioBuffer>,
  host: LaneMeasureHost = liveHost(),
  requiredLanes: LaneEntry[] = [],
  options: LaneReadOptions = {}
): Promise<LaneReadResult> {
  const errors = new Map<string, unknown>()
  if (lanes.length === 0) return { reads: new Map(), heads: new Map(), errors, superseded: false }
  try {
    const decide = await laneAdmissionSelector(host)
    const admitted: LaneEntry[] = []
    for (const lane of lanes) {
      const decision = decide([...requiredLanes, ...admitted, lane])
      if (decision.backend === 'native') admitted.push(lane)
      else errors.set(lane.id, Object.assign(new Error(decision.reason), { failure: decision.failure }))
    }
    const read = await readLanes(admitted, decode, { ...host, applies: true }, options)
    for (const [id, error] of read.errors) errors.set(id, error)
    return { ...read, errors }
  } catch (error) {
    for (const lane of lanes) if (!errors.has(lane.id)) errors.set(lane.id, error)
    return { reads: new Map(), heads: new Map(), errors, superseded: false }
  }
}

/** How many times a statistics scan that a later measure cancelled is asked
 *  for again while its song is still the open one. */
const STATISTICS_ATTEMPTS = 3

export interface LaneStatisticsOptions {
  /** Hold the first scan back until this settles — the graph's prepare, so the
   *  two decodes of a cold lane do not compete. A rejection only releases it. */
  after?: Promise<unknown>
  /** False once the song these lanes belong to is gone: nothing more is asked
   *  for, and nothing already asked for is delivered. */
  isCurrent: () => boolean
  /** One group's statistics: the lanes measured, and why any was not. */
  onGroup: (reads: Map<string, LaneRead>, errors: Map<string, unknown>) => void
}

/**
 * The statistics a progressive open left owed, one group at a time and never
 * two at once: the core keeps one scan current and a later call cancels the
 * one before it, so the stems' group is read first (it is the one the singer
 * is looking at) and the added tracks' after it. Resolves when every group has
 * answered or the song has gone; never rejects — a lane whose picture cannot
 * be measured keeps its placeholder, which is no reason for the song to fail.
 */
export async function measureLaneStatistics(
  groups: LaneEntry[][],
  host: LaneMeasureHost,
  options: LaneStatisticsOptions
): Promise<void> {
  if (options.after) await options.after.then(() => undefined, () => undefined)
  for (const group of groups) {
    if (group.length === 0) continue
    for (let attempt = 0; ; ++attempt) {
      if (!options.isCurrent()) return
      let outcome: LaneMeasureOutcome
      try {
        // The song-wide admission was decided when the probe was.
        outcome = await measureLanes(group, { ...host, applies: true })
      } catch (error) {
        if (!options.isCurrent()) return
        options.onGroup(new Map(), new Map(group.map((lane) => [lane.id, error])))
        break
      }
      // Whatever has since replaced this song must not receive its statistics.
      if (!options.isCurrent()) return
      if (outcome.superseded) {
        if (attempt + 1 < STATISTICS_ATTEMPTS) continue
        options.onGroup(new Map(), new Map(group.map((lane) => [lane.id, new Error(`${lane.id}: its measure was superseded`)])))
        break
      }
      const errors = new Map(outcome.errors ?? [])
      for (const lane of group) {
        if (!outcome.lanes.has(lane.id) && !errors.has(lane.id)) errors.set(lane.id, new Error(`${lane.id}: no statistics`))
      }
      options.onGroup(outcome.lanes, errors)
      break
    }
  }
}
