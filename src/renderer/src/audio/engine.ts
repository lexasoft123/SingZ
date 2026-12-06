import { clampNativeTranspose, clampPlaybackRate } from './native-playback-limits'
import { recordRendererDecode } from './decode-guard'
import { VOICE_TAKE_LANE_ID, type VoiceMonitorPlaybackContext, type VoiceTakeLaneState, type VoiceTakeLaneSource, type VoiceTakeLaneControl } from '../../../shared/voice-take'
import { sanitizeSongVolume } from './song-volume'
import type { BoxRetainedPlaybackRecovery } from '../../../shared/box-contract'
import SignalsmithStretch, { type StretchNode } from 'signalsmith-stretch'
import {
  accentIndex,
  barLengthAt,
  beatIndexAtOrAfter,
  beatTime,
  MET_DEFAULTS,
  type BeatInfo,
  type MetronomeConfig
} from './beat'
import { DesktopTrainingCueController } from './training-audio'
import type {
  DesktopNativePlaybackClient,
  DesktopNativeRecoveryErrorCode
} from './desktop-native-playback'
import type { DesktopNativePlaybackEngineRequest } from './desktop-native-playback'
import type { AcceptedControlHost } from './accepted-controls'
import { detectedDesktopPlatform, type DesktopNativePlaybackPolicy } from './native-playback-preference'
import type { DesktopPlaybackProvider, DesktopPlaybackStatus } from '../../../shared/types'
import type { ParsedGraphDocument } from '../../../shared/graph-document'
import { transientNativePrepareFailure, type DesktopNativePlaybackFailure } from './native-playback-failure'

export interface EngineTrackInput {
  id: string
  /** Null once the lane's samples have been let go — see `releaseLaneBuffers`. */
  buffer: AudioBuffer | null
  /** Seconds. Carried, not read off `buffer` — see UITrack.duration. */
  duration: number
  /** Main-authorized source used by the portable native session. */
  path?: string
}

interface EngineTrack {
  id: string
  buffer: AudioBuffer | null
  duration: number
  path?: string
  gain: GainNode
  volume: number
  muted: boolean
  solo: boolean
}

export interface TrackState {
  id: string
  muted: boolean
  solo: boolean
  volume: number
}

export type EnginePlayRequestReason =
  | 'toggle'
  | 'auto-resume'
  | 'pre-roll-restart'
  | 'seek-restart'

export type EnginePlaybackErrorCode =
  | 'provider-failure'
  | DesktopNativeRecoveryErrorCode
  | 'playback-failure'

export interface EnginePlaybackError {
  reason: EnginePlayRequestReason
  code: EnginePlaybackErrorCode
  provider: DesktopPlaybackProvider | null
  message: string
  cause: unknown
  failure?: DesktopNativePlaybackFailure
  /** Focus recovery controls only after an explicit playback action. */
  userInitiated?: boolean
}

const PROVIDER_PLAYBACK_ERROR_CODES = new Set<EnginePlaybackErrorCode>([
  'provider-failure',
  'provider-recovery-conflict',
  'provider-recovery-unavailable',
  'provider-cleanup-incomplete',
  'provider-route-restore-incomplete'
])

/**
 * Vocal-training schedule: the chosen stems duck (gain 0) while the singer
 * carries them. 'period' alternates hear/sing every periodSec of song time
 * (first phase is always hear); 'windows' ducks inside explicit song-time
 * ranges (computed from lyric lines by the app).
 */
export type TrainingSpec =
  | { mode: 'period'; periodSec: number; stems: string[] }
  | { mode: 'windows'; windows: { s: number; e: number }[]; stems: string[] }

const CLICK_LOOKAHEAD = 0.18 // clicks are queued this far ahead on the audio clock
const CLICK_TICK_MS = 60
// Grid-less (rubato) count-in: each chosen "bar" is 3 ticks, one per second
// of wall clock — free-tempo songs have no beat to count on.
const SEC_COUNT_TICKS = 3
const SEC_COUNT_PERIOD = 1

/**
 * Sample-synchronized multitrack player. All tracks are AudioBufferSources
 * scheduled on the same AudioContext clock; mute/solo/volume are GainNode
 * ramps so toggling mid-playback is click-free.
 */
export class MultitrackEngine {
  private ctx: AudioContext
  private desiredOutputId = ''
  private trainingConfiguredOutputId: string | null = null
  private confirmedOutputId = ''
  private nativePlayback: DesktopNativePlaybackClient | null = null
  /** The prepare-ahead debounce: the loader and the settings that follow a
   * load (grid, metronome, transpose, tempo, training, region, faders) each
   * reschedule it, so the graph prepared ahead of Play is the settled one. */
  private aheadTimer: ReturnType<typeof setTimeout> | null = null
  private nativeAheadPending: Promise<void> | null = null
  /** Bumped by every discard, song switch and load: a prepare ahead that
   * crosses one of those between its awaits finds the epoch moved and gives
   * up, instead of arriving after the discard it was meant to obey. */
  private aheadEpoch = 0
  /** The app shell's word: only the songs section may prepare ahead. In
   * training and monitoring the device belongs to capture, and an idle song
   * holding the playback lease there is a "native audio busy" nobody asked
   * for. */
  private aheadAllowed = true
  private nativePlaybackUnload: Promise<void> | null = null
  private nativePlaybackUnloadError: unknown = null
  private pendingPlayRequests = new Set<Promise<void>>()
  private teardownPending: Promise<void> | null = null
  private teardownStarted = false
  private playRequestEpoch = 0
  private requestedPlaybackError: EnginePlaybackError | null = null
  private nativeAudioProvider: Extract<DesktopPlaybackProvider, 'wasapi' | 'asio'> = 'wasapi'
  /** Full verified JS document. Opaque state remains here; the native facade
   * creates the bounded projection immediately before each prepare/rebuild. */
  private graphDocument: ParsedGraphDocument | null = null
  private retainedProjectIdentity: { dir: string; songPath: string } | null = null
  private master: GainNode
  private outputBus: GainNode
  // Keep channels separate: a mono analyser would hide opposite-phase peaks.
  private outputMeterSplit: ChannelSplitterNode | null = null
  private outputMeters: AnalyserNode[] = []
  private outputMeterSamples = new Float32Array(8192)

  private voiceTakeSource: VoiceTakeLaneSource | null = null
  private voiceTakeControl: VoiceTakeLaneControl = { gain: 0.891, muted: false, solo: false, suppressed: false }
  private voiceTakeRecording = false
  private voiceTakeState: VoiceTakeLaneState = { status: 'idle' }
  private voiceTakeChanges: Promise<unknown> = Promise.resolve()
  get voiceTakeLaneState(): VoiceTakeLaneState { return this.voiceTakeState }
  get voiceTakeOutputRate(): number { return this.ctx.sampleRate }
  private publishVoiceTakeState = (state: VoiceTakeLaneState): void => {
    if (JSON.stringify(state) === JSON.stringify(this.voiceTakeState)) return
    this.voiceTakeState = state
    this.emit()
  }

  /** A transient native source, intentionally absent from tracks, track state,
   * canonical graphDocument, project save and stem export. */
  setVoiceTakeLane(source: VoiceTakeLaneSource | null): Promise<VoiceTakeLaneState> {
    if (!source && !this.voiceTakeSource) return Promise.resolve({ status: 'idle' })
    const epoch = this._songEpoch
    const run = this.voiceTakeChanges.catch(() => {}).then(async () => {
      const assertCurrent = (): void => {
        if (this.teardownStarted || epoch !== this._songEpoch || this.voiceTakeRecording)
          throw Object.assign(new Error('Take lane change cancelled'), { name: 'AbortError' })
      }
      assertCurrent()
      const { inspectDesktopNativePlayback } = await import('./desktop-native-playback')
      assertCurrent()
      await Promise.allSettled([...this.pendingPlayRequests])
      assertCurrent()
      let candidateState: VoiceTakeLaneState = { status: 'idle' }
      const decision = await inspectDesktopNativePlayback({ ...this.nativePlaybackRequest(false),
        voiceTake: source ? { ...source, ...this.voiceTakeControl } : undefined,
        onVoiceTakeState: state => { candidateState = state } })
      assertCurrent()
      this.voiceTakeSource = source
      if (!source) this.publishVoiceTakeState({ status: 'idle' })
      if (this.nativePlayback?.active || this.nativePlayback?.preparedAhead) {
        if (decision.backend === 'native') {
          try {
            await this.nativePlayback.reconfigure({ lanes: decision.prepare.lanes, graphDocument: decision.prepare.graphDocument })
            this.publishVoiceTakeState(candidateState)
          } catch (error) {
            this.voiceTakeSource = null
            this.publishVoiceTakeState({ status: 'error', reason: 'prepare-failed' })
            // The song keeps its ordinary preparation path if an optional
            // take cannot be opened/prepared by the native runtime.
            const base = await inspectDesktopNativePlayback(this.nativePlaybackRequest(false))
            if (base.backend === 'native') await this.nativePlayback.reconfigure({ lanes: base.prepare.lanes, graphDocument: base.prepare.graphDocument })
            else throw error
          }
        } else {
          this.publishVoiceTakeState(source ? { status: 'omitted', reason: 'native-unavailable' } : { status: 'idle' })
        }
      } else {
        // Exactly one prepare when stopped. Cancel the older loader debounce.
        if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
        this.aheadTimer = null
        await this.prepareNativeAhead()
      }
      return this.voiceTakeState
    })
    this.voiceTakeChanges = run
    return run
  }

  /** M/S/level and suppression are callback controls, never a voice rebuild.
   * Recording clears Solo as well as Mute, so an old solo cannot mute stems. */
  async setVoiceTakeControl(control: VoiceTakeLaneControl, recording = false): Promise<void> {
    this.voiceTakeRecording = recording
    this.voiceTakeControl = { ...control }
    await this.voiceTakeChanges.catch(() => {})
    const current = this.voiceTakeControl
    if (this.voiceTakeState.status === 'ready' && (this.nativePlayback?.active || this.nativePlayback?.preparedAhead)) {
      await this.nativePlayback.updateLane(VOICE_TAKE_LANE_ID, { gain: current.gain,
        muted: current.muted || current.suppressed, solo: current.solo && !current.suppressed })
    }
  }

  private tracks: EngineTrack[] = []
  private sources: AudioBufferSourceNode[] = []
  /** Reads a lane's file back off disk — see `setLaneReader`. */
  private readLaneFile: ((path: string) => Promise<ArrayBuffer>) | null = null
  private generation = 0
  private startedAt = 0
  private startOffset = 0
  private _playing = false
  private listeners = new Set<() => void>()
  private stretch: StretchNode | null = null
  private stretchPromise: Promise<StretchNode> | null = null
  private pendingStretches = new Set<StretchNode>()
  private stretchEpoch = 0
  private stretchTimeouts = new Set<ReturnType<typeof setTimeout>>()
  /** Rejecters for every in-flight stretch wait. Teardown settles them so a
   * worklet that never boots cannot leave setTranspose/setTempo pending. */
  private stretchWaiters = new Set<(reason: Error) => void>()
  private stretchLatency = 0
  private stretchOn = false
  private semitones = 0
  private rate = 1
  private region: { start: number; end: number } | null = null
  private regionLoop = false
  private boundTimer: ReturnType<typeof setInterval> | null = null
  /** Native seeks issued, numbered, so a receipt that comes back after a
   *  newer seek was issued cannot write its older target over it. */
  private seekSeq = 0
  /** Native seeks issued and not yet settled. While any is in flight the
   *  engine's start and the client's position can disagree, and the
   *  selection watcher does not judge. */
  private seeksOutstanding = 0
  private training: TrainingSpec | null = null
  private ducked = new Set<string>()
  private trainTimer: ReturnType<typeof setInterval> | null = null
  private beatsInfo: BeatInfo | null = null
  private met: MetronomeConfig = { ...MET_DEFAULTS }
  private clickGain: GainNode
  /** Exercise cues bypass pitch/stretch processing but follow the user's master volume. */
  private trainingGain: GainNode
  private trainingCues: DesktopTrainingCueController | null = null
  /** Output level for everything the singer hears, mix and click alike. */
  private masterVol = 1
  private clickBufs: { accent: AudioBuffer; beat: AudioBuffer } | null = null
  private clickNodes: { node: AudioBufferSourceNode; at: number }[] = []
  private clickTimer: ReturnType<typeof setInterval> | null = null
  /** Beat index of the next click (negative during a count-in), null = none due. */
  private nextClickIdx: number | null = null
  /** How many times the loop region has wrapped since play() for the click walker. */
  private clickLap = 0
  /** First beat index at/after the play position — where a count-in hands over. */
  private startBeatIdx: number | null = null
  private countInfo: { firstCtx: number; periodCtx: number; clickCtx: number[]; total: number; perBar: number } | null =
    null

  /** Clicks scheduled since launch (diagnostics/E2E). */
  clickCount = 0

  duration = 0

  constructor(private readonly nativePlaybackPolicy: DesktopNativePlaybackPolicy = {}) {
    // Boot inventory must precede Chromium claiming an exclusive endpoint.
    // Each surface reconciles its native, browser, or default route afterward.
    this.ctx = new AudioContext({
      latencyHint: 'interactive', sinkId: { type: 'none' }
    } as AudioContextOptions)
    this.master = this.ctx.createGain()
    this.outputBus = this.ctx.createGain()
    this.clickGain = this.ctx.createGain()
    this.trainingGain = this.ctx.createGain()
    this.master.connect(this.outputBus)
    this.outputBus.connect(this.ctx.destination)
    // Clicks bypass the master bus: transpose/tempo correction and stem
    // gains must never color the metronome.
    this.clickGain.gain.value = this.met.volume
    this.clickGain.connect(this.outputBus)
    this.trainingGain.gain.value = this.masterVol
    this.trainingGain.connect(this.outputBus)
  }

  /** Native status is the transport's word. A song that played to its end
   * is Completed in the callback domain while the control domain still says
   * Playing, and the core refuses resume() from there: park the renderer at
   * the end and hand the core a Pause, so the next Play seeks and resumes. */
  private onNativeStatus(status: DesktopPlaybackStatus | null): void {
    if (status && (status.state === 'terminal' || status.state === 'quarantined') &&
        this._playing && this.nativePlayback?.active) {
      const frame = Number(status.audibleProjectionQuality === 'current'
        ? status.audibleProjectFrame : status.renderedProjectFrame)
      if (Number.isFinite(frame)) this.startOffset = Math.max(0, Math.min(this.duration,
        frame / (status.format.sampleRate || this.ctx.sampleRate)))
      this._playing = false
      this.cancelPendingClicks()
      this.countInfo = null
      this.nextClickIdx = null
      this.startBeatIdx = null
      this.syncBoundWatcher()
      this.syncTrainWatcher()
      this.syncClickWatcher()
      const message = status.error || (Number(status.xruns) > 0
        ? 'Audio playback stopped after a buffer underrun. Press Play to retry.'
        : `Audio playback stopped (${status.terminalReason || status.hostState}). Press Play to retry.`)
      this.requestedPlaybackError = { reason: 'toggle', code: 'provider-failure',
        provider: this.nativePlayback.recoveryProviderId, message, cause: status,
        failure: { code: status.terminalReason === 'device-lost' || status.hostState === 'device-lost'
          ? 'device-lost' : status.state === 'quarantined' ? 'recovery-required' : 'provider-failure', detail: message } }
      console.error('Native playback stopped:', message)
    }
    if (status?.transportState === 'completed' && this._playing && this.nativePlayback?.active) {
      this._playing = false
      this.startOffset = this.duration
      this.syncBoundWatcher()
      this.syncTrainWatcher()
      void this.nativePlayback.pause().catch((error) => {
        console.error('Native pause after the song completed failed:', error)
      })
    }
    this.emit()
  }

  /** Bumps on every load(), retained attach and retireForSongSwitch(). The renderer's
   * rollbacks compare it, so a native mutation issued for the song being
   * left can never restore that song's grid, region or training into the
   * next one — the cross-song contamination class docs/PROJECT-RULES.md records. */
  private _songEpoch = 0
  /** True from retireForSongSwitch() until the next load() or retained attach:
   *  the tracks on hand belong to the song being left. See both for why. */
  private betweenSongs = false
  get songEpoch(): number {
    return this._songEpoch
  }

  /** The loader calls this before it resets a single control for the next
   * song. Native is retired FIRST, so the resets that follow (transpose 0,
   * tempo 1, beats null) become no-ops instead of three structural rebuilds
   * of the song being left — one of which fails when the click is on and
   * would roll the OLD grid into the NEW song's UI. */
  retireForSongSwitch(): void {
    if (this.teardownStarted) return
    // Between songs from here until load() installs the next one's lanes.
    // The loader resets a dozen controls in that window and every one of them
    // re-arms the prepare-ahead timer, which then fires while `this.tracks`
    // still holds the song being LEFT: a full graph built for the wrong song,
    // 2.3 s of blocked main, discarded unused — or, when the two songs differ
    // in length, refused outright by the core as a start position outside the
    // timeline. The epochs cannot see it, because a re-arm captures whatever
    // they are at the time.
    this.betweenSongs = true
    this.voiceTakeSource = null
    this.voiceTakeState = { status: 'idle' }
    this._songEpoch++
    this._playing = false
    this.aheadEpoch++
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    if (this.nativePlayback?.active || this.nativePlayback?.preparedAhead)
      this.beginNativePlaybackUnload()
  }

  setRetainedProjectIdentity(identity: { dir: string; songPath: string } | null): void {
    this.retainedProjectIdentity = identity ? { ...identity } : null
  }

  async attachRetained(
    graphDocument: ParsedGraphDocument | null,
    confirm: () => Promise<BoxRetainedPlaybackRecovery | null>,
    commit: () => void
  ): Promise<boolean> {
    if (this.teardownStarted) return false
    if (this.tracks.length > 0 || this._playing || this.pendingPlayRequests.size > 0 ||
        this.nativePlaybackUnload || this.nativePlayback?.active ||
        this.nativePlayback?.preparedAhead || this.nativePlayback?.recoveryPending) {
      throw new Error('Retained playback needs a fresh audio engine.')
    }
    const generation = ++this.generation
    this.playRequestEpoch++
    this.aheadEpoch++
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    const module = await this.ensureNativePlayback()
    if (this.teardownStarted || generation !== this.generation) return false
    const recovery = await confirm()
    if (!recovery) return false
    if (this.teardownStarted || generation !== this.generation) return false
    const request = module.client.attachRetained(recovery, graphDocument)
    for (const track of this.tracks) track.gain.disconnect()
    this.tracks = request.lanes.map(lane => {
      const gain = this.ctx.createGain()
      gain.connect(this.master)
      return {
        id: lane.id,
        buffer: null,
        duration: request.durationSeconds,
        path: lane.path,
        gain,
        volume: lane.gain,
        muted: lane.muted,
        solo: lane.solo
      }
    })
    this.duration = request.durationSeconds
    this.startOffset = request.positionSeconds
    this.graphDocument = graphDocument
    this.retainedProjectIdentity = request.retainedProject ?? null
    this.masterVol = request.masterGain
    this.semitones = request.transpose
    this.rate = request.playbackRate
    this.beatsInfo = request.beat
    this.met = { ...request.metronome }
    this.training = request.training
    this.region = request.loop ? { ...request.loop } : null
    this.regionLoop = request.loop !== null
    if (request.preferredOutputUid !== undefined) {
      this.desiredOutputId = request.preferredOutputUid
      this.confirmedOutputId = request.preferredOutputUid
    }
    this.master.gain.value = this.masterVol
    this.clickGain.gain.value = this.met.volume * this.masterVol
    this.trainingGain.gain.value = this.masterVol
    this._playing = recovery.status.transportState === 'playing' || recovery.status.transportState === 'pre-roll'
    this._songEpoch++
    this.betweenSongs = false
    this.ducked.clear()
    this.clearRequestedPlaybackError()
    this.applyGains(true)
    commit()
    this.syncBoundWatcher()
    this.syncTrainWatcher()
    this.trainTick()
    this.emit()
    return true
  }

  /** The engine's request for the native graph, as Play builds it. The
   * position is the remembered start unless a caller names another — the
   * count-in restart names the spot the transport is parked at. */
  private nativePlaybackRequest(
    countIn: boolean,
    positionSeconds = this.startOffset
  ): DesktopNativePlaybackEngineRequest {
    return {
      preferredOutputUid: this.desiredOutputId,
      lanes: this.tracks,
      ...(this.voiceTakeSource ? { voiceTake: { ...this.voiceTakeSource, ...this.voiceTakeControl } } : {}),
      onVoiceTakeState: this.publishVoiceTakeState,
      beat: this.beatsInfo,
      metronome: this.met,
      countIn,
      positionSeconds,
      durationSeconds: this.duration,
      sampleRate: this.ctx.sampleRate,
      masterGain: this.masterVol,
      playbackRate: this.rate,
      transpose: this.semitones,
      training: this.training,
      loop: this.regionLoop ? this.region : null,
      nativeAudioProvider: this.nativeAudioProvider,
      graphDocument: this.graphDocument,
      ...(this.retainedProjectIdentity ? { retainedProject: { ...this.retainedProjectIdentity } } : {}),
      streamLanes: this.nativePlaybackPolicy.streamLanes
    }
  }

  /** Prepare the native graph ahead of Play (the phones prepare at open):
   * debounced past the settings the loader applies after a load, skipped
   * while playing or while native already owns a generation. Play adopts
   * the prepared generation when its request still matches, and prepares
   * afresh otherwise — never slower than before, ~1.5 s faster when the
   * singer presses Play on the song as it opened.
   *
   * A setter arms this only after a REAL change. The same value again (an
   * effect re-running with a new object, a selection restored to itself)
   * changes nothing the graph was built from, and re-arming on it is what let
   * a no-op unload the prepared generation and build the same one again. The
   * perform step below still compares before it discards, for the callers
   * that cannot tell (a scrub to where the transport already is). */
  private scheduleNativePrepareAhead(): void {
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    if (this.teardownStarted || this._playing || this.tracks.length === 0 ||
        !this.aheadAllowed || this.betweenSongs) return
    this.aheadTimer = setTimeout(() => {
      this.aheadTimer = null
      const songEpoch = this._songEpoch
      const aheadEpoch = this.aheadEpoch
      void this.prepareNativeAhead().catch((error) => {
        if (songEpoch === this._songEpoch && aheadEpoch === this.aheadEpoch && !this.betweenSongs && !this.teardownStarted) this.reportPlaybackFailure(error)
      })
    }, 400)
  }

  private prepareNativeAhead(): Promise<void> {
    // The loader and saved-take conformance both prepare while stopped. Their
    // ownership checks must run in the same lane, not before the native queue:
    // two callers can otherwise both see no graph and the second gets busy.
    const previous = this.nativeAheadPending
    const epoch = this._songEpoch
    const ahead = this.aheadEpoch
    const pending = (async () => {
      if (previous) await previous.catch(() => {})
      if (epoch !== this._songEpoch || ahead !== this.aheadEpoch) return
      await this.performNativePrepareAhead()
    })()
    this.nativeAheadPending = pending
    const settled = (): void => {
      if (this.nativeAheadPending === pending) this.nativeAheadPending = null
    }
    void pending.then(settled, settled)
    return pending
  }

  private async performNativePrepareAhead(): Promise<void> {
    if (this.teardownStarted || this._playing || this.tracks.length === 0 ||
        this.pendingPlayRequests.size > 0 || !this.aheadAllowed || this.betweenSongs) return
    const epoch = this._songEpoch
    const ahead = this.aheadEpoch
    // Play waits for nativeAheadPending and adopts this graph. Its pending
    // request must not invalidate the build it is waiting to use.
    const stale = (): boolean =>
      epoch !== this._songEpoch || ahead !== this.aheadEpoch || this._playing ||
      !this.aheadAllowed || this.teardownStarted ||
      this.betweenSongs
    // Six attempts, at most 2.7 seconds of backoff. Play joins this promise;
    // genuine graph/codec/device failures still reach the panel on attempt one.
    const backoffMs = [100, 200, 400, 800, 1200]
    for (let attempt = 0; !stale(); attempt++) {
      try {
        // Leaving the preceding song can still be finishing its exact unload.
        if (this.nativePlaybackUnload) await this.nativePlaybackUnload
        const module = await this.ensureNativePlayback()
        if (stale()) return
        if (module.client.recoveryPending) {
          throw Object.assign(new Error('Native prepare-ahead is awaiting recovery.'), {
            failure: { code: 'recovery-required', detail: 'Native prepare-ahead is awaiting recovery.' }
          })
        }
        let prepared: boolean
        if (module.client.retainedPrepared) {
          const { withVoiceTakeLane } = await import('./desktop-native-playback')
          prepared = await module.client.reprepareRetainedAhead(withVoiceTakeLane(this.nativePlaybackRequest(true)).request)
        } else {
          if (module.client.active) return
          // The request may be the very one the standing generation was built
          // for (a late setting restored to what it already was). Unloading it
          // to build the identical graph costs seconds of decode and, when
          // Play lands inside that window, a Play that waits on the rebuild.
          // Asked without the voice-take callback: this probe publishes nothing.
          let kept = false
          if (module.client.preparedAhead) {
            const next = await module.decide({ ...this.nativePlaybackRequest(true), onVoiceTakeState: undefined })
            kept = next !== null && await module.client.aheadMatches(next)
            if (!kept) await module.client.discardAhead()
          }
          if (kept) prepared = true
          else {
            if (stale()) return
            prepared = await module.prepareAhead(module.client, this.nativePlaybackRequest(true))
          }
        }
        // A song switch/discard queues behind the native prepare and takes it
        // with it. Never retry or publish an old song's error in the new one.
        if (stale()) { await module.client.discardAhead(); return }
        if (!prepared && module.client.lastFailure) {
          throw Object.assign(new Error(module.client.lastFailure.detail), { failure: module.client.lastFailure })
        }
        return
      } catch (error) {
        if (stale()) return
        const failure = (error as { failure?: DesktopNativePlaybackFailure })?.failure
        if (!transientNativePrepareFailure(failure) || attempt >= backoffMs.length) {
          this.reportPlaybackFailure(error)
          return
        }
        await new Promise(resolve => setTimeout(resolve, backoffMs[attempt]))
      }
    }
  }

  /** Drop a graph prepared ahead of Play: the app is leaving the song for
   * monitoring or training, where the device must be free. Not gated on
   * `preparedAhead` — the facade serializes, so a prepare in flight is
   * discarded the moment it lands. */
  async discardNativeAhead(): Promise<void> {
    this.aheadEpoch++
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    if (this.nativePlayback) await this.nativePlayback.discardAhead()
  }

  /** The app shell says which section is up: preparing ahead is a songs-
   * section thing, and leaving it lets a prepared graph go. */
  setNativeAheadAllowed(allowed: boolean): void {
    if (this.aheadAllowed === allowed) return
    this.aheadAllowed = allowed
    if (allowed) this.scheduleNativePrepareAhead()
    else void this.discardNativeAhead().catch((error) => {
      console.error('Native prepare-ahead discard failed:', error)
    })
  }

  private async ensureNativePlayback(): Promise<{
    client: DesktopNativePlaybackClient
    tryStart: typeof import('./desktop-native-playback').tryStartDesktopNativePlayback
    prepareAhead: typeof import('./desktop-native-playback').prepareDesktopNativePlaybackAhead
    decide: typeof import('./desktop-native-playback').decideDesktopNativePlayback
    RecoveryError: typeof import('./desktop-native-playback').DesktopNativeRecoveryError
  }> {
    const module = await import('./desktop-native-playback')
    this.nativePlayback ??= new module.DesktopNativePlaybackClient(
      (status) => this.onNativeStatus(status)
    )
    return {
      client: this.nativePlayback,
      tryStart: module.tryStartDesktopNativePlayback,
      prepareAhead: module.prepareDesktopNativePlaybackAhead,
      decide: module.decideDesktopNativePlayback,
      RecoveryError: module.DesktopNativeRecoveryError
    }
  }

  /** Start or retry one client-owned unload without leaving a rejecting
   * promise unobserved. A failed promise and its typed error remain available
   * for the next deliberate load/play/teardown boundary. */
  private beginNativePlaybackUnload(): Promise<void> | null {
    // An ahead generation is not active — it never opened — but it holds
    // decoded lanes and the addon's playback lease, and it goes with the
    // song like an active one (the facade's unload handles the ahead-only
    // case: no output to restore).
    if (!this.nativePlayback?.active && !this.nativePlayback?.preparedAhead) return null
    if (this.nativePlaybackUnload && this.nativePlaybackUnloadError === null) {
      return this.nativePlaybackUnload
    }
    const operation = this.nativePlayback.unload()
    this.nativePlaybackUnload = operation
    this.nativePlaybackUnloadError = null
    void operation.then(() => {
      if (this.nativePlaybackUnload !== operation) return
      this.nativePlaybackUnload = null
      this.nativePlaybackUnloadError = null
      this.emit()
    }, (error) => {
      if (this.nativePlaybackUnload !== operation) return
      this.nativePlaybackUnloadError = error
      console.error('Native playback cleanup needs an explicit retry:', error)
      this.emit()
    })
    return operation
  }

  /** Await an in-flight unload and make at most one explicit retry for a
   * previously observed failure. */
  private async settleNativePlaybackUnload(): Promise<void> {
    const first = this.nativePlaybackUnload
    if (!first) return
    try {
      await first
    } catch (error) {
      if (this.nativePlaybackUnload === first && this.nativePlaybackUnloadError === null) {
        this.nativePlaybackUnloadError = error
      }
    }
    if (this.nativePlaybackUnloadError === null) return
    if (!this.nativePlayback?.active) throw this.nativePlaybackUnloadError
    const retry = this.beginNativePlaybackUnload()
    if (retry) await retry
  }

  /** Stop every renderer-owned transport primitive without publishing an
   * intermediate safe state. Native cleanup still owns the verdict about
   * whether the physical route can be released. */
  private stopTransportForTeardown(): void {
    this.generation++
    this._playing = false
    this.trainingCues?.dispose()
    this.cancelStretchForTeardown()
    this.stopSources()
    for (const click of this.clickNodes) {
      click.node.onended = null
      try {
        click.node.stop()
      } catch {
        // never started or already stopped
      }
      click.node.disconnect()
    }
    this.clickNodes = []
    this.nextClickIdx = null
    this.countInfo = null
    this.startBeatIdx = null
    this.syncBoundWatcher()
    this.syncTrainWatcher()
    this.syncClickWatcher()
  }

  private async performTeardown(): Promise<void> {
    this.stopTransportForTeardown()

    // A play may still be waiting for AudioContext.resume(), the lazy native
    // module, or native prepare. Its generation has already been revoked.
    // Wait for it to observe that revocation, then retire any generation it
    // managed to prepare before returning from the bridge.
    const pendingPlays = [...this.pendingPlayRequests]
    if (pendingPlays.length > 0) await Promise.allSettled(pendingPlays)
    if (!this.nativePlaybackUnload) this.beginNativePlaybackUnload()

    let cleanupError: unknown = null
    try {
      await this.settleNativePlaybackUnload()
    } catch (error) {
      cleanupError = error
    }


    // No late completion may resurrect renderer transport state. Emit only
    // after native cleanup and route restoration have produced their final
    // success/recovery verdict.
    this.stopTransportForTeardown()
    this.emit()
    if (cleanupError !== null) throw cleanupError
  }

  /** App teardown is an explicit recovery boundary. Repeated callers share
   * the same cleanup transaction; a typed final failure remains retryable. */
  teardown(): Promise<void> {
    if (this.teardownPending) return this.teardownPending
    // Admission closes before performTeardown takes its pending-play snapshot.
    // This engine instance is app-lifetime state and is not reusable after
    // teardown, including when cleanup remains retained for an exact retry.
    this.teardownStarted = true
    this.playRequestEpoch++
    const operation = this.performTeardown()
    this.teardownPending = operation
    // A successful app-lifetime teardown remains the permanent idempotent
    // result. Only a typed cleanup failure reopens this exact retry boundary.
    void operation.catch(() => {
      if (this.teardownPending === operation) this.teardownPending = null
    })
    return operation
  }

  /** Closing the TV retires this UI, not its independently owned song.
   * Already admitted plays/mutations settle before the native facade detaches;
   * no public pause, unload or browser-output restoration is issued here. */
  detachPersistentPlayback(): Promise<void> {
    if (window.singz.boxAudioPersistent !== true) return Promise.reject(new Error('Persistent Box audio is not configured.'))
    if (this.teardownPending) return this.teardownPending
    this.teardownStarted = true
    this.aheadAllowed = false
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    const operation = (async () => {
      // Do not revoke generation before accepted native Play has drained: its
      // supersession cleanup would unload the very song being preserved.
      await Promise.allSettled([...this.pendingPlayRequests])
      if (this.nativePlaybackUnload) await this.nativePlaybackUnload
      await this.nativePlayback?.detachPersistentPlayback()
      this.playRequestEpoch++
      this.stopTransportForTeardown()
      this.listeners.clear()
    })()
    this.teardownPending = operation
    // As in teardown(): a failed detach must stay retryable rather than make
    // every later detach or teardown replay the same rejection.
    void operation.catch(() => {
      if (this.teardownPending === operation) this.teardownPending = null
    })
    return operation
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private emit(): void {
    for (const fn of this.listeners) fn()
  }

  get playbackError(): EnginePlaybackError | null {
    return this.requestedPlaybackError
  }

  /** The public play() promise remains rejectable for callers that await it.
   * Product actions that cannot await use this boundary so a provider or
   * cleanup rejection is observed immediately and becomes renderer state. */
  private requestPlay(reason: EnginePlayRequestReason, opts: { countIn?: boolean } = {}): void {
    if (this.teardownStarted) return
    const requestEpoch = ++this.playRequestEpoch
    void this.play({ ...opts, reason }).catch((cause: unknown) => {
      if (!this.teardownStarted && requestEpoch === this.playRequestEpoch && (this.requestedPlaybackError?.cause !== cause || this.requestedPlaybackError?.reason !== reason))
        this.reportPlaybackFailure(cause, reason, reason === 'toggle')
    })
  }

  /** Only a deliberate Retry enters recovery; the persistent panel stays up until success. */
  async retryPlayback(): Promise<void> {
    const songEpoch = this._songEpoch
    const current = (): boolean => !this.teardownStarted && songEpoch === this._songEpoch
    try {
      await this.discardNativeAhead()
      if (!current()) return
      if (this.nativePlayback?.active && !this.nativePlayback.recoveryPending) await this.nativePlayback.unload()
      if (!current()) return
      await this.play()
    } catch (cause) {
      if (current() && this.requestedPlaybackError?.cause !== cause) this.reportPlaybackFailure(cause, 'toggle', true)
      throw cause
    }
  }

  private reportPlaybackFailure(cause: unknown, reason: EnginePlayRequestReason = 'toggle', userInitiated = false): void {
    const candidate = cause as { code?: unknown; provider?: unknown; failure?: DesktopNativePlaybackFailure }
    const code = typeof candidate?.code === 'string' &&
      PROVIDER_PLAYBACK_ERROR_CODES.has(candidate.code as EnginePlaybackErrorCode)
      ? candidate.code as EnginePlaybackErrorCode : 'playback-failure'
    const provider = candidate?.provider === 'asio' || candidate?.provider === 'wasapi' ||
      candidate?.provider === 'coreaudio' || candidate?.provider === 'alsa' ? candidate.provider : null
    const message = cause instanceof Error ? cause.message : String(cause)
    this._playing = false
    this.stopSources()
    this.cancelPendingClicks()
    this.nextClickIdx = null
    this.countInfo = null
    this.startBeatIdx = null
    this.syncBoundWatcher()
    this.syncTrainWatcher()
    this.syncClickWatcher()
    this.requestedPlaybackError = { reason, code, provider, message, cause, userInitiated,
      failure: candidate?.failure ?? this.nativePlayback?.lastFailure ?? { code: 'prepare-failed', detail: message } }
    console.error('Playback request failed: ' + JSON.stringify({ reason, code, message, userInitiated,
      failure: this.requestedPlaybackError.failure }))
    this.emit()
  }

  private clearRequestedPlaybackError(): void {
    this.requestedPlaybackError = null
  }

  /** Which backend is rendering right now: true while a native desktop
   *  generation is active, false on Web Audio. Read by the E2E hook so a
   *  driver can prove which backend a pass actually measured. */
  get nativeActive(): boolean {
    return this.nativePlayback?.active === true
  }

  get playing(): boolean {
    if (this.nativePlayback?.active) return this._playing && this.nativePlayback.transportActive
    return this._playing
  }

  get context(): AudioContext {
    return this.ctx
  }

  /** Inject the one sanitized AudioPrefs provider value. The engine does not
   * read a second localStorage mirror, so UI and product selection cannot
   * silently diverge after restore. */
  setNativeAudioProvider(provider: Extract<DesktopPlaybackProvider, 'wasapi' | 'asio'>): void {
    this.nativeAudioProvider = provider === 'asio' ? 'asio' : 'wasapi'
    this.trainingConfiguredOutputId = null
  }

  /** Create the one active cue controller; replacing it cleans up the previous owner's nodes. */
  createTrainingCueController(): DesktopTrainingCueController {
    if (this.teardownStarted) throw new Error('Audio engine is disposed.')
    this.trainingCues?.dispose()
    this.trainingCues = new DesktopTrainingCueController(this.ctx, this.trainingGain, async () => {
      if (this.nativePlayback?.active && !this.nativePlayback.transportParked)
        await this.nativePlayback.pause()
      this.pause()
      await this.configureTrainingOutput()
      await this.publishServiceMasterGain(this.masterVol)
    })
    return this.trainingCues
  }

  private async configureTrainingOutput(): Promise<void> {
    const platform = detectedDesktopPlatform()
    const provider: DesktopPlaybackProvider = platform === 'win32' ? this.nativeAudioProvider : platform === 'linux' ? 'alsa' : 'coreaudio'
    const routeKey = `${provider}:${this.desiredOutputId}`
    if (this.nativePlayback?.active || this.trainingConfiguredOutputId === routeKey) return
    const requested = this.desiredOutputId
    const uid = requested
    const result = await window.singz.configureDesktopTrainingOutput(uid, provider)
    if (!result.ok) throw new Error(result.error || 'The training output could not open.')
    if (requested === this.desiredOutputId) this.trainingConfiguredOutputId = routeKey
  }

  /** Native output context; the renderer never owns a browser output. */
  async voiceMonitorPlaybackContext(): Promise<VoiceMonitorPlaybackContext> {
    return { webAudioPlaying: false, browserOutputUid: '', selectedOutputUid: this.desiredOutputId }
  }

  /** Native output UID (empty = system default). */
  get outputDeviceId(): string { return this.desiredOutputId }

  async setOutput(uid: string): Promise<void> {
    this.desiredOutputId = uid
    try {
      if (this.nativePlayback?.active && !this.nativePlayback.retainedPrepared) {
        await this.nativePlayback.reconfigure({ preferredOutputUid: uid }, { refreshRoute: true })
      } else {
        await this.discardNativeAhead()
        if (detectedDesktopPlatform() !== 'linux' || uid) await this.configureTrainingOutput()
      }
      this.confirmedOutputId = uid
      this.scheduleNativePrepareAhead()
    } catch (error) {
      this.desiredOutputId = this.confirmedOutputId
      throw error
    }
  }

  get nativeMonitorOwnsOutput(): boolean {
    return this.nativePlayback?.active === true
  }

  get position(): number {
    if (this.nativePlayback?.active) {
      // A retained never-opened generation cannot advance its native clock.
      // A paused Box scrub updates startOffset and prepares its replacement
      // after the debounce, so keep the UI on that requested position while
      // the old status still reports the pre-scrub frame.
      if (this.nativePlayback.retainedPrepared) return this.startOffset
      // Projected between status polls and pre-empted by an accepted seek,
      // as the phones' clock is — the poll is 50 ms over IPC, and reading
      // the raw last status put that under every seek read-back.
      const seconds = this.nativePlayback.audibleSeconds()
      return seconds === null ? this.startOffset : Math.max(0, Math.min(this.duration, seconds))
    }
    if (!this._playing) return this.startOffset
    // Track what the listener hears: stretch-node latency plus device output
    // latency (real seconds), converted to song time by the playback rate.
    const lag = (this.stretchOn ? this.stretchLatency : 0) + (this.ctx.outputLatency || 0)
    const elapsed =
      this.startOffset + (this.ctx.currentTime - this.startedAt - lag) * this.rate
    const r = this.regionLoop ? this.region : null
    if (r && this.startOffset < r.end && elapsed > r.end) {
      // Sources loop natively at r.end -> r.start; fold the linear clock.
      return r.start + ((elapsed - r.end) % (r.end - r.start))
    }
    return Math.min(this.duration, Math.max(this.startOffset, elapsed))
  }

  get transpose(): number {
    return this.semitones
  }

  get tempo(): number {
    return this.rate
  }

  get beats(): BeatInfo | null {
    return this.beatsInfo
  }

  get metronome(): MetronomeConfig {
    return this.met
  }

  /** Live count-in progress for the transport dots (null when not counting). */
  get countInStatus(): { total: number; done: number; perBar: number } | null {
    if (this.nativePlayback?.active) return this._playing ? this.nativeCountInStatus() : null
    const c = this.countInfo
    if (c === null || !this._playing) return null
    // Dots flip when clicks are HEARD: the render clock leads the ear by the
    // output-route latency (Bluetooth headphones bite on desktop too). Click
    // times carry the stretch-bus latency already; the music start does not,
    // so the cutoff adds it before comparing.
    const now = this.ctx.currentTime - (this.ctx.outputLatency || 0)
    if (now >= this.startedAt + (this.stretchOn ? this.stretchLatency : 0)) return null
    // On the clicks themselves, not an even division of the runway: a first
    // beat 0.3 s into the song makes the two differ by 210 ms on the last dot.
    let done = 0
    for (const at of c.clickCtx) if (now >= at) done++
    return { total: c.total, done: Math.min(c.total, done), perBar: c.perBar }
  }

  /** The dots under native playback. The core owns the count-in — how many
   *  clicks, how they group, where the ear is on the runway to the landing —
   *  and this lays the same beats the Web Audio path would have clicked over
   *  it, so a dot lights when the ear reaches THAT click's beat, exactly as
   *  `countInStatus` lights them from `clickCtx`. Where the two disagree on
   *  the count (a grid edited under a prepared plan) the runway is divided
   *  evenly instead, the shape the telemetry alone allows. Before this the
   *  dots never showed under native at all: `countInfo` is the Web Audio
   *  schedule, and native never builds one. */
  private nativeCountInStatus(): { total: number; done: number; perBar: number } | null {
    const heard = this.nativePlayback?.countInHeard()
    if (!heard) return null
    const offsets = this.nativeCountInOffsets(heard.landingSeconds)
    let done: number
    if (offsets.length === heard.total) {
      done = 0
      for (const offset of offsets) if (heard.secondsToLanding >= offset) done++
    } else if (heard.preRollSeconds > 0) {
      const elapsed = Math.max(0, heard.preRollSeconds + heard.secondsToLanding)
      done = Math.floor((elapsed * heard.total) / heard.preRollSeconds) + 1
    } else {
      done = 0
    }
    return { total: heard.total, done: Math.max(0, Math.min(heard.total, done)), perBar: heard.perBar }
  }

  /** The count-in clicks the core planned before `anchorSec`, in project
   *  seconds relative to it (negative): the real preceding beats on a grid —
   *  bar length AT the entry beat, as the planner and the Web Audio path
   *  both take it — or the gridless ticks one output second apart, which in
   *  project time is a playback rate each. */
  private nativeCountInOffsets(anchorSec: number): number[] {
    const bars = this.met.countInBars
    if (!(bars > 0)) return []
    const g = this.beatsInfo
    if (g === null) {
      const ticks = bars * SEC_COUNT_TICKS
      return Array.from({ length: ticks }, (_, k) => -(ticks - k) * SEC_COUNT_PERIOD * this.rate)
    }
    const entryBeat = beatIndexAtOrAfter(g, anchorSec)
    const count = bars * barLengthAt(g, entryBeat)
    return Array.from({ length: count }, (_, k) => beatTime(g, entryBeat - count + k) - anchorSec)
  }

  async setBeats(info: BeatInfo | null): Promise<void> {
    if (JSON.stringify(info) === JSON.stringify(this.beatsInfo)) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({ beat: info })
      this.beatsInfo = info
      this.emit()
      return
    }
    this.beatsInfo = info
    if (!this.restartPendingStart() && this._playing) {
      this.cancelPendingClicks()
      this.armClicksFromCurrent()
    }
    this.emit()
  }

  /** Final service peak for native playback, or the Web Audio output peak. */
  readOutputPeak(): { peak: number; clipped: boolean; clipCount?: number } {
    if (this.nativePlayback?.active) {
      const status = this.nativePlayback.status
      return { peak: this._playing ? status?.outputPeak ?? 0 : 0, clipped: false, clipCount: status?.outputClippedBlocks ?? 0 }
    }
    if (!this._playing) return { peak: 0, clipped: false }
    if (!this.outputMeterSplit) {
      this.outputMeterSplit = this.ctx.createChannelSplitter(2)
      this.outputBus.connect(this.outputMeterSplit)
      this.outputMeters = [this.ctx.createAnalyser(), this.ctx.createAnalyser()]
      this.outputMeters.forEach((meter, channel) => {
        meter.fftSize = 8192
        this.outputMeterSplit!.connect(meter, channel)
      })
    }
    let peak = 0
    for (const meter of this.outputMeters) {
      meter.getFloatTimeDomainData(this.outputMeterSamples)
      for (const sample of this.outputMeterSamples) peak = Math.max(peak, Math.abs(sample))
    }
    return { peak, clipped: peak >= 1 }
  }

  get masterVolume(): number {
    return this.masterVol
  }

  /**
   * Master output level. The click bypasses the master bus (so tempo/pitch
   * processing never colors it) but not the master *volume* — pulling
   * everything down has to take the metronome with it.
   */
  setMasterVolume(v: number): void {
    this.scheduleNativePrepareAhead()
    const target = sanitizeSongVolume(v)
    const epoch = this._songEpoch
    if (this.nativePlayback?.active) {
      void this.nativePlayback.setMasterGain(target).then(() => {
        if (epoch !== this._songEpoch) return
        this.masterVol = target
        this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02)
        this.clickGain.gain.setTargetAtTime(this.met.volume * target, this.ctx.currentTime, 0.02)
        this.trainingGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02)
        this.emit()
      }).catch((error) => console.error('Native master-gain update failed:', error))
      return
    }
    this.masterVol = target
    void this.publishServiceMasterGain(target).catch(error => console.error('Native master-gain update failed:', error))
    this.master.gain.setTargetAtTime(this.masterVol, this.ctx.currentTime, 0.02)
    this.clickGain.gain.setTargetAtTime(this.met.volume * this.masterVol, this.ctx.currentTime, 0.02)
    this.trainingGain.gain.setTargetAtTime(this.masterVol, this.ctx.currentTime, 0.02)
    this.emit()
  }

  async setMasterVolumeAccepted(v: number): Promise<void> {
    if (!this.nativePlayback?.active) {
      const epoch = this._songEpoch
      await this.publishServiceMasterGain(sanitizeSongVolume(v))
      if (epoch !== this._songEpoch) throw new Error('The song changed before master gain was accepted.')
    }
    const { setMasterVolumeAccepted } = await import('./accepted-controls')
    return setMasterVolumeAccepted(this.acceptedControlHost(), sanitizeSongVolume(v))
  }

  private async publishServiceMasterGain(gain: number): Promise<void> {
    const { setDesktopServiceMasterGain } = await import('./desktop-native-playback')
    await setDesktopServiceMasterGain(gain)
  }

  async setMetronome(m: MetronomeConfig): Promise<void> {
    if (JSON.stringify(m) === JSON.stringify(this.met)) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({ metronome: m })
      this.met = m
      this.clickGain.gain.setTargetAtTime(m.volume * this.masterVol, this.ctx.currentTime, 0.02)
      this.emit()
      return
    }
    const structural = m.click !== this.met.click || m.countInBars !== this.met.countInBars
    this.met = m
    this.clickGain.gain.setTargetAtTime(m.volume * this.masterVol, this.ctx.currentTime, 0.02)
    if (structural && !this.restartPendingStart() && this._playing) {
      this.cancelPendingClicks()
      this.armClicksFromCurrent()
    }
    this.emit()
  }

  /** One immediate click — popover feedback (volume preview, tap confirmation). */
  previewClick(accent = false): Promise<import('../../../shared/types').DesktopPreviewClickResult> | void {
    if (this.teardownStarted) return
    if (typeof window.singz?.previewDesktopClick === 'function') {
      return window.singz.previewDesktopClick(accent, this.met.volume).then(result => {
        if (!result.ok) console.error('Metronome preview could not start:', result.errorCode, result.error)
        return result
      }).catch((error: unknown): import('../../../shared/types').DesktopPreviewClickResult => {
        const failure = { ok: false, errorCode: 'output-unavailable', error: String(error) } as const
        console.error('Metronome preview could not start:', failure.errorCode, failure.error)
        return failure
      })
    }
    const failure = { ok: false, errorCode: 'addon-unavailable', error: 'Native click preview is unavailable' } as const
    console.error('Metronome preview could not start:', failure.errorCode, failure.error)
    return Promise.resolve(failure)
  }

  /**
   * Play region: with loop, sources wrap natively at the region edges (every
   * stem on the same sample — no gap); without loop, playback that started
   * inside the region stops at its end. Live-updatable while playing.
   */
  async setRegion(region: { start: number; end: number } | null, loop: boolean): Promise<void> {
    const targetRegion = region && region.end - region.start > 0.05 ? region : null
    const targetLoop = loop && targetRegion !== null
    if (targetLoop === this.regionLoop &&
        targetRegion?.start === this.region?.start && targetRegion?.end === this.region?.end &&
        (targetRegion !== null) === (this.region !== null)) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({
        loop: targetLoop ? targetRegion : null
      })
      this.region = targetRegion
      this.regionLoop = targetLoop
      this.syncBoundWatcher()
      this.emit()
      return
    }
    this.region = targetRegion
    this.regionLoop = targetLoop
    for (const src of this.sources) this.applyLoop(src)
    this.syncBoundWatcher()
    if (this._playing && this.ctx.currentTime >= this.startedAt) {
      this.cancelPendingClicks()
      this.armClicksFromCurrent()
    }
  }

  private applyLoop(src: AudioBufferSourceNode): void {
    const r = this.regionLoop ? this.region : null
    if (r && src.buffer) {
      src.loopStart = Math.max(0, r.start)
      src.loopEnd = Math.min(r.end, src.buffer.duration)
      src.loop = src.loopEnd - src.loopStart > 0.05
    } else {
      src.loop = false
    }
  }

  /** A selection without loop bounds playback: stop when its end is reached. */
  private syncBoundWatcher(): void {
    const active = this._playing && this.region !== null && !this.regionLoop
    if (active && this.boundTimer === null) {
      this.boundTimer = setInterval(() => {
        const r = this.region
        if (!this._playing || !r || this.regionLoop || this.seeksOutstanding > 0) return
        if (this.startOffset < r.end && this.position >= r.end - 0.015) {
          this.pause()
          this.startOffset = Math.min(r.end, this.duration)
          this.emit()
        }
      }, 25)
    } else if (!active && this.boundTimer !== null) {
      clearInterval(this.boundTimer)
      this.boundTimer = null
    }
  }

  /**
   * Arm or clear the vocal-training schedule. Ducking is a separate layer on
   * the per-stem gains — user mute/solo/volume are untouched and restored
   * exactly when training ends.
   */
  async setTraining(spec: TrainingSpec | null): Promise<void> {
    if (JSON.stringify(spec) === JSON.stringify(this.training)) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({ training: spec })
      this.training = spec
      this.ducked.clear()
      this.syncTrainWatcher()
      this.trainTick()
      return
    }
    this.training = spec
    this.syncTrainWatcher()
    this.trainTick()
  }

  /** Stems currently ducked by the training schedule. */
  get duckedStems(): string[] {
    return [...this.ducked]
  }

  get acceptedRegion(): { region: { start: number; end: number } | null; loop: boolean } {
    return { region: this.region ? { ...this.region } : null, loop: this.regionLoop }
  }

  get acceptedTraining(): TrainingSpec | null {
    if (this.training === null) return null
    return this.training.mode === 'period'
      ? { ...this.training, stems: [...this.training.stems] }
      : {
          ...this.training,
          windows: this.training.windows.map((window) => ({ ...window })),
          stems: [...this.training.stems]
        }
  }

  private duckAt(pos: number): boolean {
    const tr = this.training
    if (!tr) return false
    if (tr.mode === 'period') return Math.floor(pos / tr.periodSec) % 2 === 1
    for (const w of tr.windows) if (pos >= w.s && pos < w.e) return true
    return false
  }

  /** Apply the schedule at the current position; a no-op while nothing changes. */
  private trainTick(): void {
    const tr = this.training
    const want = tr && this.duckAt(this.position) ? tr.stems : []
    if (want.length === this.ducked.size && want.every((id) => this.ducked.has(id))) return
    this.ducked = new Set(want)
    this.applyGains()
    this.emit()
  }

  private syncTrainWatcher(): void {
    const active = this._playing && this.training !== null
    if (active && this.trainTimer === null) {
      this.trainTimer = setInterval(() => this.trainTick(), 50)
    } else if (!active && this.trainTimer !== null) {
      clearInterval(this.trainTimer)
      this.trainTimer = null
    }
  }

  /* ---- Metronome click pipeline ----------------------------------------- */

  /** Woodblock-ish clicks, synthesized once per context (no assets). */
  private makeClickBuffers(): { accent: AudioBuffer; beat: AudioBuffer } {
    const sr = this.ctx.sampleRate
    const mk = (freq: number, amp: number): AudioBuffer => {
      const n = Math.round(sr * 0.055)
      const buf = this.ctx.createBuffer(1, n, sr)
      const d = buf.getChannelData(0)
      for (let i = 0; i < n; i++) {
        const t = i / sr
        d[i] = amp * Math.min(1, t / 0.0015) * Math.exp(-t / 0.012) * Math.sin(2 * Math.PI * freq * t)
      }
      return buf
    }
    return { accent: mk(1568, 0.9), beat: mk(1046.5, 0.62) }
  }

  private scheduleClick(at: number, accent: boolean): void {
    if (this.clickBufs === null) this.clickBufs = this.makeClickBuffers()
    const src = this.ctx.createBufferSource()
    src.buffer = accent ? this.clickBufs.accent : this.clickBufs.beat
    src.connect(this.clickGain)
    src.onended = () => src.disconnect()
    src.start(Math.max(at, this.ctx.currentTime))
    this.clickNodes.push({ node: src, at })
    this.clickCount++
  }

  private cancelPendingClicks(): void {
    const now = this.ctx.currentTime
    for (const c of this.clickNodes) {
      if (c.at > now + 0.002) {
        c.node.onended = null
        try {
          c.node.stop()
        } catch {
          // raced its own end
        }
        c.node.disconnect()
      }
    }
    this.clickNodes = this.clickNodes.filter((c) => c.at <= now + 0.002)
  }

  /**
   * Context time when song time `songT` sounds, `lap` region-loop wraps in.
   * Clicks bypass the stretch node, so its latency is added back to stay
   * simultaneous with the (delayed) stems. Valid for pre-start (count-in)
   * song times too: they map to the pre-roll before `startedAt`.
   */
  private clickCtxTime(songT: number, lap: number): number {
    const r = this.regionLoop ? this.region : null
    const linear = r && lap > 0 ? r.end + (lap - 1) * (r.end - r.start) + (songT - r.start) : songT
    const lat = this.stretchOn ? this.stretchLatency : 0
    return this.startedAt + (linear - this.startOffset) / this.rate + lat
  }

  /** Step the click walker one beat forward (loop wraps, region/song ends). */
  private advanceClick(): void {
    const g = this.beatsInfo
    if (g === null || this.nextClickIdx === null) return
    const idx = this.nextClickIdx + 1
    // A count-in without the playback click ends where the music enters.
    if (!this.met.click && this.startBeatIdx !== null && idx >= this.startBeatIdx) {
      this.nextClickIdx = null
      return
    }
    const t = beatTime(g, idx)
    const r = this.region
    if (r && this.startOffset < r.end && t > r.end - 1e-6) {
      if (this.regionLoop) {
        const wrapped = beatIndexAtOrAfter(g, r.start)
        if (beatTime(g, wrapped) < r.end - 1e-6) {
          this.clickLap++
          this.nextClickIdx = wrapped
        } else {
          this.nextClickIdx = null // no beat inside the loop
        }
      } else {
        this.nextClickIdx = null // playback stops at the selection end
      }
      return
    }
    this.nextClickIdx = t > this.duration ? null : idx
  }

  /** Re-derive the next click from what sounds right now (seek/rate/region/beat edits). */
  private armClicksFromCurrent(): void {
    const g = this.beatsInfo
    this.countInfo = null
    this.startBeatIdx = null
    this.nextClickIdx = null
    if (this._playing && g !== null && this.met.click) {
      const linear = this.startOffset + (this.ctx.currentTime - this.startedAt) * this.rate
      const r = this.regionLoop ? this.region : null
      let lap = 0
      let pos = linear
      if (r && this.startOffset < r.end && linear > r.end) {
        const len = r.end - r.start
        lap = 1 + Math.floor((linear - r.end) / len)
        pos = r.start + ((linear - r.end) % len)
      }
      let idx = beatIndexAtOrAfter(g, Math.max(0, pos))
      if (r && beatTime(g, idx) > r.end - 1e-6) {
        const wrapped = beatIndexAtOrAfter(g, r.start)
        if (beatTime(g, wrapped) < r.end - 1e-6) {
          lap++
          idx = wrapped
        } else {
          idx = Number.NaN
        }
      }
      if (Number.isFinite(idx) && beatTime(g, idx) <= this.duration) {
        this.nextClickIdx = idx
        this.clickLap = lap
      }
    }
    this.syncClickWatcher()
  }

  private clickTick(): void {
    if (!this._playing || this.beatsInfo === null) return
    const now = this.ctx.currentTime
    if (this.clickNodes.length > 0) {
      this.clickNodes = this.clickNodes.filter((c) => c.at > now - 0.5)
    }
    const horizon = now + CLICK_LOOKAHEAD
    let guard = 96 // hard cap per tick (degenerate region/beat combinations)
    while (this.nextClickIdx !== null && guard-- > 0) {
      const at = this.clickCtxTime(beatTime(this.beatsInfo, this.nextClickIdx), this.clickLap)
      if (at > horizon) return
      if (at >= now - 0.02) {
        this.scheduleClick(
          at,
          this.met.accent && accentIndex(this.beatsInfo, this.nextClickIdx) === 0
        )
      }
      this.advanceClick()
    }
    if (this.nextClickIdx === null) this.syncClickWatcher()
  }

  private syncClickWatcher(): void {
    const active = this._playing && this.beatsInfo !== null && this.nextClickIdx !== null
    if (active && this.clickTimer === null) {
      this.clickTimer = setInterval(() => this.clickTick(), CLICK_TICK_MS)
    } else if (!active && this.clickTimer !== null) {
      clearInterval(this.clickTimer)
      this.clickTimer = null
    }
  }

  /**
   * A tempo-rate/grid/count-in change while the pre-roll is still pending:
   * rebuild the whole start (sources have not sounded yet, so restarting is
   * inaudible and keeps every schedule consistent).
   */
  private restartPendingStart(): boolean {
    if (!this._playing || this.ctx.currentTime >= this.startedAt - 1e-3) return false
    const off = this.startOffset
    this.stopSources()
    this.cancelPendingClicks()
    this._playing = false
    this.countInfo = null
    this.startBeatIdx = null
    this.nextClickIdx = null
    this.startOffset = off
    this.requestPlay('pre-roll-restart')
    return true
  }

  /**
   * Pitch-shift the whole mix (one Signalsmith Stretch node on the master bus:
   * phase-coherent across stems, duration unchanged, per-stem mutes stay live).
   */
  private disposeStretchNode(node: StretchNode | null): void {
    if (!node) return
    try { node.schedule({ active: false }) } catch { /* node did not finish initializing */ }
    try { node.stop() } catch { /* node was never started or already stopped */ }
    try { node.disconnect() } catch { /* node was never connected */ }
  }

  private cancelStretchForTeardown(): void {
    this.stretchEpoch++
    for (const timeout of this.stretchTimeouts) clearTimeout(timeout)
    this.stretchTimeouts.clear()
    // Clearing the 5 s timeout alone would leave a never-booting worklet's
    // Promise.race pending forever. Settle every waiter now; each one sees
    // teardownStarted and returns without touching the graph.
    const reason = new Error('Audio engine is disposed.')
    for (const reject of this.stretchWaiters) reject(reason)
    this.stretchWaiters.clear()
    for (const node of this.pendingStretches) this.disposeStretchNode(node)
    this.pendingStretches.clear()
    this.disposeStretchNode(this.stretch)
    this.stretch = null
    this.stretchPromise = null
    this.stretchLatency = 0
    this.stretchOn = false
    try { this.master.disconnect() } catch { /* already disconnected */ }
  }

  /** Create the stretch worklet once; concurrent callers share the same promise. */
  private ensureStretch(): Promise<StretchNode> {
    if (this.teardownStarted) return Promise.reject(new Error('Audio engine is disposed.'))
    if (!this.stretchPromise) {
      const expectedEpoch = this.stretchEpoch
      const operation = (async () => {
        const node = await SignalsmithStretch(this.ctx)
        this.pendingStretches.add(node)
        if (this.teardownStarted || expectedEpoch !== this.stretchEpoch) {
          this.disposeStretchNode(node)
          this.pendingStretches.delete(node)
          throw new Error('Stretch initialization was cancelled.')
        }
        let latency = 0
        try {
          const l = node.latency()
          latency = typeof l === 'number' ? l : ((await l) ?? 0)
        } catch {
          latency = 0
        }
        if (this.teardownStarted || expectedEpoch !== this.stretchEpoch) {
          this.disposeStretchNode(node)
          this.pendingStretches.delete(node)
          throw new Error('Stretch initialization was cancelled.')
        }
        node.connect(this.outputBus)
        this.stretchLatency = latency
        this.stretch = node
        this.pendingStretches.delete(node)
        return node
      })()
      this.stretchPromise = operation
      void operation.catch(() => {
        if (this.stretchPromise === operation) this.stretchPromise = null
      })
    }
    return this.stretchPromise
  }

  async setTranspose(st: number): Promise<void> {
    if (this.teardownStarted) return
    const target = clampNativeTranspose(st)
    if (target === this.semitones) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({ transpose: target })
      this.semitones = target
      this.emit()
      return
    }
    this.semitones = target
    await this.applyStretchState()
    if (this.teardownStarted) return
    this.emit()
  }

  /**
   * Playback speed with pitch preserved: every stem source runs at `rate`
   * (varispeed, sample-locked), and the master-bus stretch node corrects the
   * resulting pitch shift by -12*log2(rate) on top of the user's transpose.
   */
  async setTempo(rate: number): Promise<void> {
    if (this.teardownStarted) return
    const target = clampPlaybackRate(rate, this.nativeActive)
    if (Math.abs(target - this.rate) < 0.0001) return
    this.scheduleNativePrepareAhead()
    if (this.nativePlayback?.active) {
      await this.nativePlayback.reconfigure({ playbackRate: target })
      this.rate = target
      this.emit()
      return
    }
    this.applyRate(target)
    await this.applyStretchState()
    if (this.teardownStarted) return
    this.emit()
  }

  /** Re-anchor the clock at the current position, then switch the rate. */
  private applyRate(rate: number): void {
    if (this._playing && this.ctx.currentTime < this.startedAt - 1e-3) {
      // Still in the count-in pre-roll: nothing has sounded, restart it
      // wholesale at the new rate (re-anchoring here would teleport the start).
      this.rate = rate
      this.restartPendingStart()
      return
    }
    if (this._playing) {
      this.startOffset = this.position
      this.startedAt = this.ctx.currentTime
    }
    this.rate = rate
    for (const src of this.sources) src.playbackRate.value = rate
    if (this._playing) {
      this.cancelPendingClicks()
      this.armClicksFromCurrent()
    }
  }

  /** Click times include the stretch latency — re-derive when it flips on/off. */
  private rearmClicksAfterLatencyFlip(wasOn: boolean): void {
    if (this.stretchOn !== wasOn && this._playing && this.ctx.currentTime >= this.startedAt) {
      this.cancelPendingClicks()
      this.armClicksFromCurrent()
    }
  }

  private async applyStretchState(): Promise<void> {
    if (this.teardownStarted) return
    const expectedEpoch = this.stretchEpoch
    const semitones = this.semitones
    const rate = this.rate
    const wasOn = this.stretchOn
    if (semitones === 0 && rate === 1) {
      this.stretchOn = false
      this.stretch?.schedule({ active: false })
      this.master.disconnect()
      this.master.connect(this.outputBus)
      this.rearmClicksAfterLatencyFlip(wasOn)
      return
    }
    let timeout: ReturnType<typeof setTimeout> | null = null
    let waiter: ((reason: Error) => void) | null = null
    try {
      // A worklet that never finishes booting (e.g. CSP blocking its WASM)
      // must fail loudly, not leave the mix silently unprocessed.
      const stretch = await Promise.race([
        this.ensureStretch(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('stretch worklet did not start within 5s')), 5000)
          this.stretchTimeouts.add(timeout)
          waiter = reject
          this.stretchWaiters.add(reject)
        })
      ])
      if (this.teardownStarted || expectedEpoch !== this.stretchEpoch ||
          this.semitones !== semitones || this.rate !== rate) return // superseded
      this.master.disconnect()
      this.master.connect(stretch)
      stretch.schedule({ active: true, semitones: semitones - 12 * Math.log2(rate) })
      this.stretchOn = true
      this.rearmClicksAfterLatencyFlip(wasOn)
    } catch (err) {
      if (this.teardownStarted || expectedEpoch !== this.stretchEpoch) return
      this.stretchEpoch++
      for (const node of this.pendingStretches) this.disposeStretchNode(node)
      this.pendingStretches.clear()
      this.stretchPromise = null
      console.error('Pitch/tempo processing unavailable:', err)
      this.semitones = 0
      this.applyRate(1)
      this.stretchOn = false
      this.master.disconnect()
      this.master.connect(this.outputBus)
      this.rearmClicksAfterLatencyFlip(wasOn)
    } finally {
      if (timeout !== null) {
        clearTimeout(timeout)
        this.stretchTimeouts.delete(timeout)
      }
      if (waiter !== null) this.stretchWaiters.delete(waiter)
    }
  }

  decode(data: ArrayBuffer): Promise<AudioBuffer> {
    return this.ctx.decodeAudioData(data)
  }

  getTrackStates(): TrackState[] {
    return this.tracks.map(({ id, muted, solo, volume }) => ({ id, muted, solo, volume }))
  }

  /** The decoded buffer of one lane, if its samples happen to be resident —
   *  null while that lane isn't loaded AND null once it has been released to
   *  the native graph. Callers that actually need the samples want
   *  `ensureTrackBuffer`; this one is for the paths that can do without. */
  getTrackBuffer(id: string): AudioBuffer | null {
    return this.tracks.find((t) => t.id === id)?.buffer ?? null
  }

  /**
   * How a released lane gets its samples back. Injected rather than reached
   * for: the engine has never spoken to `window.singz`, and a decode helper
   * is not the reason to start.
   */
  setLaneReader(read: ((path: string) => Promise<ArrayBuffer>) | null): void {
    this.readLaneFile = read
  }

  /** True while every lane's samples are in the renderer — the state before
   *  any release, and the state Web Audio needs to be in to play. */
  get lanesResident(): boolean {
    return this.tracks.every((t) => t.buffer !== null)
  }

  /**
   * Resolves once the graph prepared ahead of Play has been built — or at once
   * when none is armed or running — for work that should not decode the same
   * files beside it (the progressive open's statistics scans). It only
   * observes the prepare-ahead scheduler: it never arms, cancels or awaits
   * anything on its behalf. Gives up after `maxMs`, when the song changes or
   * the engine goes, and never rejects: a prepare that never runs (another
   * section is up, Play was pressed, it failed) must not hold a lane's
   * waveform back for good.
   */
  async nativeAheadSettled(maxMs: number): Promise<void> {
    const song = this._songEpoch
    const deadline = performance.now() + maxMs
    // A timer, never the pending promise itself: awaiting a promise that is
    // already settled but not yet cleared would spin the microtask queue and
    // freeze the renderer, and what clears it is the prepare-ahead's business.
    while (song === this._songEpoch && !this.teardownStarted && performance.now() < deadline &&
           (this.aheadTimer !== null || this.nativeAheadPending !== null)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    }
  }

  /**
   * The file each of the engine's lanes reads, by id — EVERY lane in its
   * graph, including one the screen no longer lists (a silent guitar or piano
   * the progressive open dropped from the rows but not from the graph).
   */
  lanePaths(): Map<string, string> {
    const paths = new Map<string, string>()
    for (const t of this.tracks) if (t.path !== undefined) paths.set(t.id, t.path)
    return paths
  }

  /**
   * Point lanes at the files a project folder move left them in: a rename or
   * an import that relocated the folder. Only the path changes — the lane
   * list, the mix and the position stay, which is what `load` would reset —
   * and the graph prepared ahead of Play (whose request names the old paths)
   * is rebuilt at the new ones, where a lane that is read again or streamed
   * would otherwise open a file that is gone.
   */
  relocateLanePaths(paths: ReadonlyMap<string, string>): void {
    let moved = false
    for (const t of this.tracks) {
      const next = paths.get(t.id)
      if (next === undefined || t.path === undefined || t.path === next) continue
      t.path = next
      moved = true
    }
    if (moved) this.scheduleNativePrepareAhead()
  }

  /**
   * Let go of the renderer's copy of every lane.
   *
   * Under native playback the song is decoded TWICE: once in the core, which
   * reads the stem FILES and does the playing, and once here, where Chromium
   * decoded them for a Web Audio graph that is now silent. The second copy is
   * ~130 MB per minute of a six-lane song (docs/DESKTOP-LANE-RESIDENCY.md).
   *
   * Only safe because native REFUSES a song any of whose lanes has no
   * readable path (`desktopNativePlaybackSupported` checks every lane), so
   * anything released here can always be decoded again from disk. A lane with
   * no path is left alone.
   */
  releaseLaneBuffers(): void {
    if (!this.nativePlayback?.active) return
    for (const t of this.tracks) {
      if (t.path) t.buffer = null
    }
  }

  /** One lane's samples, decoding them again if they were let go. Null when
   *  there is no such lane, or when its file can no longer be read. */
  async ensureTrackBuffer(id: string): Promise<AudioBuffer | null> {
    const t = this.tracks.find((track) => track.id === id)
    if (!t) return null
    if (t.buffer) return t.buffer
    if (!t.path || !this.readLaneFile) return null
    const path = t.path
    try {
      const decoded = await this.decode(await this.readLaneFile(path))
      recordRendererDecode(decoded, `lane ${id}`)
      // The song may have changed while that ran; only fill the lane this
      // decode was for, and only if it is still the one holding that path.
      const live = this.tracks.find((track) => track.id === id)
      if (live && live.path === path && !live.buffer) live.buffer = decoded
      return decoded
    } catch (error) {
      console.error(`Could not re-read lane ${id} from ${path}:`, error)
      return null
    }
  }

  /**
   * Every lane's samples, back in the renderer. Web Audio cannot start
   * without them, so `performPlay` awaits this before falling back — a mix
   * missing a lane is worse than a slow start, and silently missing one is
   * worse than either. False when any lane could not be restored.
   */
  async ensureLaneBuffers(): Promise<boolean> {
    if (this.lanesResident) return true
    const ids = this.tracks.map((t) => t.id)
    const restored = await Promise.all(ids.map((id) => this.ensureTrackBuffer(id)))
    return restored.every((b) => b !== null)
  }

  load(
    list: EngineTrackInput[],
    opts: {
      position?: number
      play?: boolean
      /** Omitted only for a same-song lane hot-swap. New-song loads pass the
       * verified document or explicit null so an old graph cannot leak. */
      graphDocument?: ParsedGraphDocument | null
    } = {}
  ): void {
    // Teardown is terminal for this app-lifetime engine: a late song load
    // must not allocate graph nodes, replace state or wake dead subscribers.
    if (this.teardownStarted) return
    this.clearRequestedPlaybackError()
    // The lanes below are this song's, so preparing ahead means something
    // again (see retireForSongSwitch).
    this.betweenSongs = false
    this._songEpoch++
    this.aheadEpoch++
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    if (this.nativePlayback?.active || this.nativePlayback?.preparedAhead)
      this.beginNativePlaybackUnload()
    this.stopSources()
    this.cancelPendingClicks()
    this.nextClickIdx = null
    this.countInfo = null
    this.startBeatIdx = null
    this.ducked.clear() // fresh tracks start unducked; the schedule re-applies on play
    if (Object.prototype.hasOwnProperty.call(opts, 'graphDocument')) {
      this.graphDocument = opts.graphDocument ?? null
    }
    for (const t of this.tracks) t.gain.disconnect()
    this.tracks = list.map((t) => {
      const gain = this.ctx.createGain()
      gain.connect(this.master)
      return {
        id: t.id, buffer: t.buffer, duration: t.duration, path: t.path,
        gain, volume: 1, muted: false, solo: false
      }
    })
    this.duration = this.tracks.reduce((d, t) => Math.max(d, t.duration), 0)
    this.startOffset = Math.min(opts.position ?? 0, this.duration)
    this._playing = false
    this.applyGains(true)
    this.emit()
    // Mid-session reloads (post-split hot-swap) resume without a count-in.
    if (opts.play) this.requestPlay('auto-resume', { countIn: false })
    else this.scheduleNativePrepareAhead()
  }

  get starting(): boolean { return this.pendingPlayRequests.size > 0 && !this._playing }

  /** Confirm command acceptance without waiting for the native render snapshot. */
  async playAccepted(): Promise<void> {
    const operation = this.play()
    const generation = this.generation
    await operation
    if (this.teardownStarted || generation !== this.generation || !this._playing) {
      throw new Error('Playback was superseded.')
    }
  }

  play(opts: { countIn?: boolean; reason?: EnginePlayRequestReason } = {}): Promise<void> {
    if (this.teardownStarted) return Promise.resolve()
    const songEpoch = this._songEpoch
    const play = this.performPlay(opts)
    const generation = this.generation
    const operation = play.catch((cause: unknown) => {
      if (!this.teardownStarted && songEpoch === this._songEpoch && generation === this.generation) this.reportPlaybackFailure(cause, opts.reason, opts.reason === undefined || opts.reason === 'toggle')
      throw cause
    })
    this.pendingPlayRequests.add(operation)
    this.emit()
    return operation.finally(() => {
      this.pendingPlayRequests.delete(operation)
      if (!this.teardownStarted) this.emit()
    })
  }

  private async performPlay(opts: { countIn?: boolean }): Promise<void> {
    const requestGeneration = ++this.generation
    if (this.nativePlaybackUnload) await this.settleNativePlaybackUnload()
    if (requestGeneration !== this.generation) return
    const nativeRecoveryPending = this.nativePlayback?.recoveryPending === true
    if (this.nativePlayback?.active && !this.nativePlayback.retainedPrepared && !nativeRecoveryPending) {
      // Anything fetched back since the last Play — the lyrics editor asks
      // for the vocals, a re-split asks for the full mix — has served its
      // purpose and is resident again. The core is still the one playing, so
      // this Play is the moment to let it go a second time.
      this.releaseLaneBuffers()
      // Play after the song ran out restarts it: the core's resume() only
      // continues a paused transport, and a seek while paused stays paused,
      // so seek first — to the region start when looping, else the top.
      // Already running: there is nothing to ask for, and asking is worse
      // than useless — resume() only continues a PAUSED transport. Adopt the
      // core's truth instead. (resume() survives this race too, since the
      // status behind the check is up to a poll old; this spares the round
      // trip and the warning line in the ordinary case.)
      //
      // The SNAPSHOT alone will not do, and getting that wrong here would
      // rebuild the very bug below it the other way up. The core publishes
      // transportState from its render callback, so a pause that is queued
      // but not yet drained still reads 'playing' — adopting that would set
      // `_playing` true, show Pause, send no command, and leave the singer
      // looking at a Pause button over a silent song with nothing to correct
      // it. `transportParked` is the facade's own answer to exactly this
      // question: it weighs the INTENT, not the picture. Anything it is not
      // sure about falls through to resume(), which is idempotent now.
      const live = this.nativePlayback.status?.transportState
      if (!this.nativePlayback.transportParked && (live === 'playing' || live === 'pre-roll')) {
        this._playing = true
        this.clearRequestedPlaybackError()
        // Adopting a transport that is already running is still entering
        // 'playing': the selection bound and the training schedule belong to
        // that state, not to the command that happened to reach it.
        this.syncBoundWatcher()
        this.syncTrainWatcher()
        this.emit()
        return
      }
      const atEnd = this.nativePlayback.status?.transportState === 'completed' ||
        this.startOffset >= this.duration - 0.01
      const restart = this.regionLoop && this.region ? this.region.start : 0
      // Every Play with the count-in on COUNTS IN, from wherever the singer
      // is — legacy does (it schedules a fresh pre-roll on each play) and the
      // phones do (a paused native transport is stopped, parked and prepared
      // again anchored at the paused spot). A prepared plan's count-in is
      // fixed at prepare, so resume() cannot count in: before this, the
      // desktop counted in on the FIRST Play of a song and never again — not
      // after a scrub, not after a Pause — which reached a singer as "the
      // count-in is broken". Paused inside its own count-in, the position
      // reads the landing (the facade holds the bar there), so it counts in
      // again to the same landing. When native cannot take the request any
      // more (it decides on the live graph, transpose and tempo) the plain
      // resume below is still the right fallback.
      if (opts.countIn !== false && this.met.countInBars > 0) {
        const from = atEnd ? restart : this.position
        const prepare = await (await this.ensureNativePlayback()).decide(this.nativePlaybackRequest(true, from), failure => { this.nativePlayback!.lastFailure = failure })
        if (requestGeneration !== this.generation) return
        if (prepare) {
          await this.nativePlayback.restartWithCountIn(prepare)
          if (requestGeneration !== this.generation) return
          this.startOffset = from
          this._playing = true
          this.clearRequestedPlaybackError()
          this.syncBoundWatcher()
          this.syncTrainWatcher()
          this.emit()
          return
        }
        throw Object.assign(new Error(this.nativePlayback.lastFailure?.detail ?? 'Native count-in preparation failed.'), { failure: this.nativePlayback.lastFailure })
      }
      if (atEnd) {
        await this.nativePlayback.seek(restart)
        if (requestGeneration !== this.generation) return
        this.startOffset = restart
      }
      await this.nativePlayback.resume()
      if (requestGeneration !== this.generation) return
      this._playing = true
      this.clearRequestedPlaybackError()
      // Arm the watchers, as every other path into playing does. Without
      // this a plain resume played with NO selection bound and NO training
      // schedule: a song's first Play takes the fresh-start path below and
      // stopped at the end of a non-looping selection, and every Play after
      // it — each one a resume — ran straight past. "The first few times it
      // plays just the selection, then the cursor leaves it and plays on" is
      // the field report this is here for. `togglePlay` already seeks back to
      // the selection's start when the cursor sits at its end; what was
      // missing was anything to stop it at the end again.
      this.syncBoundWatcher()
      this.syncTrainWatcher()
      this.emit()
      return
    }
    if (this._playing || this.tracks.length === 0) return
    this.trainingCues?.cancel()
    // A recovery retry deliberately keeps Chromium on the silent sink. It
    // must not reacquire WASAPI before retrying the exact native provider.
    if (requestGeneration !== this.generation) return
    if (this.startOffset >= this.duration - 0.01) this.startOffset = 0

    const nativeModule = await this.ensureNativePlayback()
    if (requestGeneration !== this.generation) return
    // A quarantined native generation is not resumable. Retire it while the
    // renderer keeps the silent output lease, then let the ordinary native
    // selection path retry only the same provider. No WebAudio route is
    // restored or started inside this recovery request.
    if (nativeRecoveryPending && nativeModule.client.recoveryMode === 'cleanup-required') {
      await nativeModule.client.cleanupForRetry()
      if (requestGeneration !== this.generation) return
    }
    if (this.aheadTimer !== null) clearTimeout(this.aheadTimer)
    this.aheadTimer = null
    const pendingAhead = this.nativeAheadPending
    if (pendingAhead) await pendingAhead
    if (requestGeneration !== this.generation) return
    const nativeRequest = this.nativePlaybackRequest(opts.countIn !== false)
    if (nativeModule.client.retainedPrepared || nativeModule.client.preparedAhead) {
      await nativeModule.client.prepareRetainedForPlay(nativeRequest)
      if (requestGeneration !== this.generation) return
    }
    const nativeStarted = await nativeModule.tryStart(
      nativeModule.client,
      nativeRequest
    )
    if (requestGeneration !== this.generation) return
    if (nativeStarted) {
      this._playing = true
      this.clearRequestedPlaybackError()
      this.syncBoundWatcher()
      // The core is playing from the stem files now, so the renderer's decode
      // of the same six lanes is dead weight — let it go BEFORE the emit, so
      // subscribers hear one notification and see one consistent picture.
      this.releaseLaneBuffers()
      this.syncTrainWatcher()
      this.emit()
      return
    }
    const failure = nativeModule.client.lastFailure ?? {
      code: 'prepare-failed' as const, detail: 'Native playback could not prepare this song.'
    }
    throw Object.assign(new Error(failure.detail), { failure })
  }


  pause(): void {
    void this.pauseAccepted().catch(error => console.error('Native pause failed:', error))
  }

  pauseAccepted(): Promise<void> {
    // A play request can be awaiting AudioContext.resume() without having
    // created sources or set _playing yet. Pausing still revokes that request.
    this.generation++
    if (this.nativePlayback?.active) {
      // Nothing to pause when the transport is KNOWN to be parked and no play
      // is in flight: the core refuses the command and it reads as a failure.
      // Mid-rebuild (no status yet) the pause must still queue behind the
      // rebuild, which would otherwise restart playback under a paused UI.
      if (this.nativePlayback.transportParked && this.pendingPlayRequests.size === 0) {
        this._playing = false
        this.startOffset = this.position
        this.syncBoundWatcher()
        this.syncTrainWatcher()
        this.emit()
        return Promise.resolve()
      }
      return this.nativePlayback.pause().then(() => {
        this._playing = false
        // Remember where it parked, as the Web Audio path does: the position
        // a Play after this counts in to, and what the song reopens at once
        // the native graph is gone. Paused inside a count-in this reads the
        // landing, never the pre-roll frame.
        this.startOffset = this.position
        this.syncBoundWatcher()
        this.syncTrainWatcher()
        this.emit()
      })
    }
    if (!this._playing) return Promise.resolve()
    this.startOffset = this.position
    this._playing = false
    this.stopSources()
    this.cancelPendingClicks()
    this.nextClickIdx = null
    this.countInfo = null
    this.startBeatIdx = null
    this.syncBoundWatcher()
    this.syncTrainWatcher()
    this.syncClickWatcher()
    this.emit()
    return Promise.resolve()
  }

  toggle(): void {
    if (this.playing) this.pause()
    else this.requestPlay('toggle')
  }

  seek(t: number): void {
    const clamped = Math.max(0, Math.min(t, this.duration))
    if (this.nativePlayback?.active && !this.nativePlayback.retainedPrepared) {
      // `startOffset` moves NOW, not when the seek's receipt comes back. The
      // native client reports the target as `position` from the moment the
      // seek is issued, while this used to update `startOffset` two IPC round
      // trips later — and in between, the selection watcher saw the OLD
      // start (before the selection's end) beside the NEW position (past it)
      // and paused the song: click a lyric line past a playing selection,
      // or press → across its end, and the song stopped where it landed.
      // Only a song's first native Play armed that watcher until every path
      // into playing did, so the window reached every Play at once; measured
      // in a model of this seek, 4 watcher phases in 25 paused at 2 ms per
      // round trip and 20 in 25 at 10 ms, against 20-60 ms on a busy main.
      //
      // Seeks also OVERLAP — a held arrow key repeats every ~33 ms and a seek
      // is two round trips — and that broke the fix above both ways: the
      // FIRST seek's receipt wrote its older target over the second's start,
      // and a seek queued behind another moved the start before the client's
      // position had moved at all, so the watcher paused the song either way
      // (a model of this against the real engine: every phase paused at
      // 30 ms a round trip, in both directions). Each seek is numbered, and
      // only the latest may touch the start when it settles; and while any
      // seek is still in flight the watcher does not judge.
      const seq = ++this.seekSeq
      const previous = this.startOffset
      this.startOffset = clamped
      this.seeksOutstanding++
      void this.nativePlayback.seek(clamped).then(
        () => {
          if (seq === this.seekSeq) this.startOffset = clamped
          this.trainTick()
          this.emit()
        },
        (error) => {
          // A refused seek left the transport where it was: put the start
          // back, unless a newer seek has been issued since.
          if (seq === this.seekSeq) this.startOffset = previous
          console.error('Native seek failed:', error)
        }
      ).finally(() => {
        this.seeksOutstanding--
      }).catch((error) => console.error('Native seek bookkeeping failed:', error))
      return
    }
    if (this._playing) {
      this.stopSources()
      this.cancelPendingClicks()
      this._playing = false
      this.startOffset = clamped
      // Seeks restart playback in place — a count-in belongs to a deliberate
      // play, not to scrubbing around.
      this.requestPlay('seek-restart', { countIn: false })
    } else {
      this.startOffset = clamped
      this.trainTick() // keep the ducked-lane preview honest while paused
      this.emit()
      // A scrub before Play changes the start the graph must be prepared
      // for; the one prepared ahead would be unloaded at Play otherwise.
      this.scheduleNativePrepareAhead()
    }
  }

  seekBy(dt: number): void {
    this.seek(this.position + dt)
  }

  setMuted(id: string, muted: boolean): void {
    this.scheduleNativePrepareAhead()
    const t = this.tracks.find((track) => track.id === id)
    if (!t) return
    const epoch = this._songEpoch
    if (this.nativePlayback?.active) {
      void this.nativePlayback.updateLane(t.id, { muted }).then((accepted) => {
        if (epoch !== this._songEpoch) return
        t.volume = accepted.gain
        t.muted = accepted.muted
        t.solo = accepted.solo
        this.applyGains()
        this.emit()
      }).catch((error) => console.error('Native lane mute update failed:', error))
      return
    }
    t.muted = muted
    this.applyGains()
    this.emit()
  }

  setSolo(id: string, solo: boolean): void {
    this.scheduleNativePrepareAhead()
    const t = this.tracks.find((track) => track.id === id)
    if (!t) return
    const epoch = this._songEpoch
    if (this.nativePlayback?.active) {
      void this.nativePlayback.updateLane(t.id, { solo }).then((accepted) => {
        if (epoch !== this._songEpoch) return
        t.volume = accepted.gain
        t.muted = accepted.muted
        t.solo = accepted.solo
        this.applyGains()
        this.emit()
      }).catch((error) => console.error('Native lane solo update failed:', error))
      return
    }
    t.solo = solo
    this.applyGains()
    this.emit()
  }

  setVolume(id: string, volume: number): void {
    this.scheduleNativePrepareAhead()
    const t = this.tracks.find((track) => track.id === id)
    if (!t) return
    const target = Math.max(0, Math.min(1, volume))
    const epoch = this._songEpoch
    if (this.nativePlayback?.active) {
      void this.nativePlayback.updateLane(t.id, { gain: target }).then((accepted) => {
        if (epoch !== this._songEpoch) return
        t.volume = accepted.gain
        t.muted = accepted.muted
        t.solo = accepted.solo
        this.applyGains()
        this.emit()
      }).catch((error) => console.error('Native lane volume update failed:', error))
      return
    }
    t.volume = target
    this.applyGains()
    this.emit()
  }

  setMutedAccepted(id: string, muted: boolean): Promise<void> {
    return this.setLaneAccepted(id, { muted })
  }

  setSoloAccepted(id: string, solo: boolean): Promise<void> {
    return this.setLaneAccepted(id, { solo })
  }

  setVolumeAccepted(id: string, volume: number): Promise<void> {
    return this.setLaneAccepted(id, { gain: Math.max(0, Math.min(1, volume)) })
  }

  private async setLaneAccepted(id: string, patch: { gain?: number; muted?: boolean; solo?: boolean }): Promise<void> {
    const { setLaneAccepted } = await import('./accepted-controls')
    return setLaneAccepted(this.acceptedControlHost(), id, patch)
  }

  private acceptedControlHost(): AcceptedControlHost {
    return {
      schedule: () => this.scheduleNativePrepareAhead(),
      epoch: () => this._songEpoch,
      native: () => this.nativePlayback,
      lane: id => this.tracks.find(track => track.id === id),
      applyLane: (track, accepted) => {
        track.volume = accepted.gain
        track.muted = accepted.muted
        track.solo = accepted.solo
        this.applyGains()
        this.emit()
      },
      applyMaster: target => {
        this.masterVol = target
        this.master.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02)
        this.clickGain.gain.setTargetAtTime(this.met.volume * target, this.ctx.currentTime, 0.02)
        this.trainingGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02)
        this.emit()
      }
    }
  }

  private applyGains(instant = false): void {
    const anySolo = this.tracks.some((t) => t.solo)
    for (const t of this.tracks) {
      const audible = !t.muted && (!anySolo || t.solo) && !this.ducked.has(t.id)
      const target = audible ? t.volume : 0
      if (instant) {
        t.gain.gain.value = target
      } else {
        t.gain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02)
      }
    }
  }

  private stopSources(): void {
    this.generation++
    for (const s of this.sources) {
      s.onended = null
      try {
        s.stop()
      } catch {
        // never started or already stopped
      }
      s.disconnect()
    }
    this.sources = []
  }
}
