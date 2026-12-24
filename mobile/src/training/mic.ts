import { Platform } from 'react-native'
import {
  frequencyToFractionalMidi,
  type TrainingPitchObservation
} from '../gen/training-lib'
import {
  acquireAndroidAudioInputSession,
  androidAudioInputStats,
  listAndroidAudioInputs,
  subscribeAndroidAudioInputFrames,
  subscribeAndroidAudioInputState,
  type AndroidAudioInputFrame,
  type AndroidAudioInputDevice,
  type AndroidAudioInputLease,
  type AndroidAudioInputStats
} from '../android-audio-input-session'
import {
  acquireIosAudioInputSession,
  subscribeIosAudioInputFrames,
  subscribeIosAudioInputState,
  type IosAudioInputFrame,
  type IosAudioInputLease
} from '../ios-audio-input-session'
import { log } from '../log'
import { releaseVoiceMonitorForMic } from '../playback/voice-monitor'
import { describeOutput, getRouteLatency } from '../latency'
import { PitchDiagnosticWindow } from './diagnostics'
import { TrainingPitchContinuity } from './pitch-continuity'
import { SINGLE_NOTE_MIN_CONFIDENCE } from './runtime'
import { t } from '../i18n'

const MAX_OBSERVATIONS = 512
/** Essentially digital silence — far below any room, let alone any voice. A
 * capture sitting here is delivering empty blocks, which is what a muted
 * microphone looks like with permission granted and the stream running.
 * Deliberately NOT a restatement of the core's own floors: those are the
 * core's to decide, in the core's units, and two constants pretending to be
 * one rule is how they drift apart. */
export const SILENT_CAPTURE_DBFS = -90
/** How long a capture may deliver nothing loud enough before it is written
 * down. A release APK has no inspector, so this line is the only evidence
 * that the microphone was open and heard nothing. */
const SILENCE_REPORT_MS = 3_000
/** How long a capture may deliver NO BLOCKS AT ALL before that is written
 * down. Measured on an Android phone: AAudio reported STARTED, never called
 * back, and the whole session produced not one log line — because every other
 * report here is driven by a block arriving. This one is driven by a timer, so
 * the silence reports itself. */
const NO_AUDIO_REPORT_MS = 3_000
/** A gap this long, after blocks HAVE been arriving, is capture dying
 * mid-session rather than starting dead — a different fault with the same
 * screen, and worth telling apart in a field log. */
const AUDIO_GAP_REPORT_MS = 1_500
const WATCHDOG_TICK_MS = 500

export interface TrainingMicSignal {
  /** Analysis blocks consumed since the last start. */
  readonly windows: number
  /** Of those, how many the detector actually found a pitch in. The core
   * normalizes live capture before analysing it, so this is no longer the
   * same question as "how many were loud enough". */
  readonly voiced: number
  /** Loudest block so far, dBFS; null before the first one arrives. */
  readonly peakDbfs: number | null
  /** The most recent block's level, dBFS; null before the first one. */
  readonly dbfs: number | null
  /** True when the shared native analyser can lift a voiced analysis copy to
   * the detector's calibration. Reported levels remain the raw device level. */
  readonly normalized: boolean
}

const dbfsFromRms = (rms: number): number =>
  rms > 0 && Number.isFinite(rms) ? Math.max(-120, 20 * Math.log10(rms)) : -120

/** One sentence a singer's shared log can be read from. */
export function describeTrainingMicSignal(signal: TrainingMicSignal): string {
  if (signal.windows === 0 || signal.peakDbfs === null)
    return 'no audio arrived from the microphone'
  return `${signal.windows} blocks · peak ${signal.peakDbfs.toFixed(1)} dBFS · ` +
    `${signal.voiced} with a pitch`
}

export type TrainingMicErrorKind = 'permission-denied' | 'unavailable' | 'interrupted'
export type TrainingMicResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: TrainingMicErrorKind; readonly error: string }

export interface TrainingMicDependencies {
  readonly androidCore?: {
    acquire(): Promise<AndroidAudioInputLease>
    subscribeFrames(callback: (frame: AndroidAudioInputFrame) => void): () => void
    subscribeState(
      callback: (state: { generation: number; state: 'running' | 'stopped' | 'error'; error?: string }) => void
    ): () => void
    stats?(): Promise<AndroidAudioInputStats | null>
    listInputs?(): Promise<AndroidAudioInputDevice[]>
  }
  readonly iosCore?: {
    acquire(preferBuiltIn?: boolean, shouldContinue?: () => boolean, preferCarPlay?: boolean): Promise<IosAudioInputLease>
    subscribeFrames(callback: (frame: IosAudioInputFrame) => void): () => void
    subscribeState(
      callback: (state: { generation: number; state: 'running' | 'stopped' | 'error'; error?: string }) => void
    ): () => void
  }
}

const nativeDependencies: TrainingMicDependencies = {
  androidCore:
    Platform.OS === 'android'
      ? {
          // "Hear my voice" holds the one Android capture owner; it lets go first.
          acquire: async () => {
            await releaseVoiceMonitorForMic()
            return acquireAndroidAudioInputSession({
              owner: 'vocal-training',
              requestPermission: true
            })
          },
          subscribeFrames: subscribeAndroidAudioInputFrames,
          subscribeState: subscribeAndroidAudioInputState,
          stats: androidAudioInputStats,
          listInputs: listAndroidAudioInputs
        }
      : undefined,
  iosCore:
    Platform.OS === 'ios'
      ? {
          // "Hear my voice" holds the one iOS capture lease; it lets go first.
          acquire: async (preferBuiltIn, shouldContinue, preferCarPlay) => {
            await releaseVoiceMonitorForMic()
            return acquireIosAudioInputSession({ requestPermission: true, fallbackToBuiltIn: true, preferBuiltIn, shouldContinue, preferCarPlay })
          },
          subscribeFrames: subscribeIosAudioInputFrames,
          subscribeState: subscribeIosAudioInputState
        }
      : undefined
}

/** Generation-safe native capture owner. Late permission/start/stop
 * completions can never revive a capture belonging to an exited prompt. */
export class TrainingMicrophone {
  private generation = 0
  private transition: Promise<void> = Promise.resolve()
  private androidLease: AndroidAudioInputLease | null = null
  private iosLease: IosAudioInputLease | null = null
  private unsubscribeAndroidFrames: (() => void) | null = null
  private unsubscribeAndroidState: (() => void) | null = null
  private unsubscribeIosFrames: (() => void) | null = null
  private unsubscribeIosState: (() => void) | null = null
  private nativeHostAnchorNs: bigint | null = null
  private nativeClockAnchorMs = 0
  private observations: TrainingPitchObservation[] = []
  private permissionPromptActive = false
  private cleanupError: string | null = null
  private latestMidi: number | null = null
  private latestConfidence = 0
  private latestTimestampMs: number | null = null
  private windows = 0
  private voiced = 0
  private peakDbfs: number | null = null
  private lastDbfs: number | null = null
  private captureStartedMs: number | null = null
  private silenceReported = false
  private firstBlockMs: number | null = null
  private lastBlockMs: number | null = null
  private noAudioReported = false
  private gapReported = false
  private quality = { hardware: 0, 'callback-estimate': 0, unknown: 0 }
  private pitchContinuity = new TrainingPitchContinuity()
  private rejectedPitchFrames = 0
  private pitchDiagnostics = new PitchDiagnosticWindow()
  private lastDiagnosticLogMs = 0
  private diagnosticFrame: (AndroidAudioInputFrame | IosAudioInputFrame) | null = null
  private diagnosticArrivalMs: number | null = null
  private watchdog: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: TrainingMicDependencies = nativeDependencies) {}

  /** Raw native evidence for route/pitch debugging; never used for scoring. */
  get diagnostics() {
    return { frame: this.diagnosticFrame, arrivalMs: this.diagnosticArrivalMs }
  }

  get live(): { readonly midi: number | null; readonly confidence: number; readonly timestampMs: number | null; readonly minConfidence: number } {
    return { midi: this.latestMidi, confidence: this.latestConfidence, timestampMs: this.latestTimestampMs, minConfidence: this.diagnosticFrame && 'detector' in this.diagnosticFrame && this.diagnosticFrame.detector === 'crepe-tiny' ? 0.5 : SINGLE_NOTE_MIN_CONFIDENCE }
  }

  /** What the microphone is actually delivering. Without this the screen has
   * one word — "waiting" — for three different situations: no audio at all, a
   * stream of digital silence, and a real voice too quiet for the detector. */
  get signal(): TrainingMicSignal {
    return {
      windows: this.windows,
      voiced: this.voiced,
      peakDbfs: this.peakDbfs,
      dbfs: this.lastDbfs,
      normalized: Boolean(this.deps.androidCore || this.deps.iosCore)
    }
  }

  /** Kept as a UI contract for older injected/test sources. Production iOS
   * and Android are always native and normalized, so they never guess that a
   * quiet raw level is the reason pitch was not detected. */
  get tooQuiet(): boolean {
    const signal = this.signal
    return (
      !signal.normalized &&
      signal.windows > 0 &&
      signal.voiced === 0 &&
      signal.peakDbfs !== null
    )
  }

  snapshot(): readonly TrainingPitchObservation[] {
    return this.observations.slice()
  }

  resetObservations(): void {
    this.observations = []
    this.pitchContinuity.reset()
    this.latestMidi = null
    this.latestConfidence = 0
    this.latestTimestampMs = null
    // Deliberately NOT resetSignal(): the screen calls this while the previous
    // capture is still live (Replay, and every next prompt), and the counters
    // belong to that capture until its end-of-capture line is written. Wiping
    // them here made a healthy capture report "no audio arrived from the
    // microphone" — a false verdict on the one line that states the verdict.
    // Both start paths reset the signal themselves.
  }

  private resetSignal(): void {
    this.pitchContinuity.reset()
    this.rejectedPitchFrames = 0
    this.pitchDiagnostics = new PitchDiagnosticWindow()
    this.lastDiagnosticLogMs = Date.now()
    this.diagnosticFrame = null
    this.diagnosticArrivalMs = null
    this.windows = 0
    this.voiced = 0
    this.peakDbfs = null
    this.lastDbfs = null
    this.silenceReported = false
    this.firstBlockMs = null
    this.lastBlockMs = null
    this.noAudioReported = false
    this.gapReported = false
    this.quality = { hardware: 0, 'callback-estimate': 0, unknown: 0 }
  }

  /** Every other report here is driven by a block ARRIVING, which is exactly
   * the event that goes missing in the fault worth catching. This timer is
   * what makes a capture that delivers nothing say so. */
  private startWatchdog(): void {
    this.stopWatchdog()
    this.watchdog = setInterval(() => {
      const started = this.captureStartedMs
      if (started === null) return
      const now = Date.now()
      if (this.lastBlockMs === null) {
        if (this.noAudioReported || now - started < NO_AUDIO_REPORT_MS) return
        this.noAudioReported = true
        log(
          'mic',
          `no audio after ${((now - started) / 1000).toFixed(1)} s — capture is open and delivering nothing`,
          'warn'
        )
        return
      }
      if (this.gapReported || now - this.lastBlockMs < AUDIO_GAP_REPORT_MS) return
      this.gapReported = true
      log(
        'mic',
        `audio stopped arriving ${((now - this.lastBlockMs) / 1000).toFixed(1)} s ago · ` +
          describeTrainingMicSignal(this.signal),
        'warn'
      )
    }, WATCHDOG_TICK_MS)
    // A no-op on React Native, whose process never exits on an empty loop. It
    // matters under node: the screen's cleanup stops capture fire-and-forget,
    // so this timer can outlive a test that has already finished and hold the
    // worker open.
    ;(this.watchdog as unknown as { unref?: () => void }).unref?.()
  }

  private stopWatchdog(): void {
    if (this.watchdog !== null) clearInterval(this.watchdog)
    this.watchdog = null
  }

  /** Every consumed block passes through here, so the level is recorded once
   * for both capture paths. */
  private recordLevel(rms: number, pitched: boolean): void {
    const dbfs = dbfsFromRms(rms)
    const now = Date.now()
    this.windows++
    this.lastDbfs = dbfs
    if (this.firstBlockMs === null) {
      this.firstBlockMs = now
      if (this.captureStartedMs !== null)
        log(
          'mic',
          `first audio after ${now - this.captureStartedMs} ms · ${dbfs.toFixed(1)} dBFS`
        )
    } else if (this.gapReported && this.lastBlockMs !== null) {
      // Say so when it comes back, or the log ends on a scare that resolved.
      this.gapReported = false
      log('mic', `audio resumed after ${((now - this.lastBlockMs) / 1000).toFixed(1)} s`)
    }
    this.lastBlockMs = now
    if (this.peakDbfs === null || dbfs > this.peakDbfs) this.peakDbfs = dbfs
    if (pitched) this.voiced++
    if (this.silenceReported || this.voiced > 0 || this.captureStartedMs === null) return
    if (Date.now() - this.captureStartedMs < SILENCE_REPORT_MS) return
    this.silenceReported = true
    log('mic', `no pitch found yet · ${describeTrainingMicSignal(this.signal)}`, 'warn')
  }

  get iosAudioRoute(): IosAudioInputLease['routeKind'] {
    return this.iosLease?.routeKind
  }

  isRequestingPermission(): boolean {
    return this.permissionPromptActive
  }

  start(clockNowMs: () => number, onError: (message: string) => void, preferBuiltIn = false, preferCarPlay = false): Promise<TrainingMicResult> {
    const generation = ++this.generation
    return this.enqueue(() => this.startGeneration(generation, clockNowMs, onError, preferBuiltIn, preferCarPlay))
  }

  stop(): Promise<void> {
    ++this.generation
    return this.enqueue(async () => {
      try {
        await this.stopCapture()
        this.cleanupError = null
      } catch (error) {
        // The native coordinators retain their lease after a failed release,
        // blocking overlap. Screen/background cleanup is often fire-and-forget,
        // so remember the failure for the next explicit Start instead of
        // leaking an unhandled rejection.
        this.cleanupError = cleanupMessage(error)
      }
      this.latestMidi = null
      this.latestConfidence = 0
      this.latestTimestampMs = null
    })
  }

  private async startGeneration(
    generation: number,
    clockNowMs: () => number,
    onError: (message: string) => void,
    preferBuiltIn: boolean,
    preferCarPlay: boolean
  ): Promise<TrainingMicResult> {
    try {
      await this.stopCapture()
      this.cleanupError = null
    } catch (error) {
      this.cleanupError = cleanupMessage(error)
      return { ok: false, kind: 'unavailable', error: this.cleanupError }
    }
    if (this.deps.androidCore)
      return this.startAndroidCore(generation, clockNowMs, onError)
    if (this.deps.iosCore)
      return this.startIosCore(generation, clockNowMs, onError, preferBuiltIn, preferCarPlay)
    const error = t('phone.training.micUnavailable')
    log('mic', `could not start · ${error}`, 'error')
    return { ok: false, kind: 'unavailable', error }
  }

  private async startAndroidCore(
    generation: number,
    clockNowMs: () => number,
    onError: (message: string) => void
  ): Promise<TrainingMicResult> {
    const core = this.deps.androidCore
    if (!core) return cancelled()
    this.permissionPromptActive = true
    try {
      // What Android offered, before we choose. Nothing in the app lets a
      // singer pick an input, so which endpoint the ranking landed on is a
      // question only the log can answer on somebody else's phone.
      await this.reportInputs(core)
      const lease = await core.acquire()
      // Own the lease before checking cancellation. If its first release
      // fails, the normal latched teardown path must retain and retry it.
      this.androidLease = lease
      if (generation !== this.generation) {
        try {
          await this.stopAndroidCore()
          this.cleanupError = null
        } catch (error) {
          this.cleanupError = cleanupMessage(error)
        }
        return cancelled()
      }
      this.observations = []
      this.nativeHostAnchorNs = null
      this.nativeClockAnchorMs = clockNowMs()
      this.unsubscribeAndroidFrames = core.subscribeFrames((frame) => {
        if (generation !== this.generation || frame.generation !== lease.generation) return
        this.consumeNativeFrame(frame, clockNowMs)
      })
      this.unsubscribeAndroidState = core.subscribeState((state) => {
        if (generation !== this.generation || state.generation !== lease.generation) return
        if (state.state !== 'error') return
        log('mic', `stopped by the system · ${state.error ?? 'no reason given'}`, 'error')
        onError(state.error || t('phone.training.micStopped'))
        void this.stop()
      })
      this.resetSignal()
      this.captureStartedMs = Date.now()
      // Which endpoint Android actually gave us, and on what terms. Every
      // field here has been the answer to a "the mic does nothing" report on
      // some phone: the wrong device, a lane that carries no audio, a rate
      // nobody expected, a preset the vendor silently refused.
      log(
        'mic',
        `listening · ${lease.device.label} (${lease.device.transport}) · ` +
          `${lease.negotiated.sampleRate} Hz · channel ` +
          `${lease.negotiated.selectedChannel + 1}/${lease.negotiated.deviceChannels} · ` +
          `${lease.negotiated.sampleFormat} · ${lease.negotiated.sharingMode} · ` +
          `${lease.negotiated.performanceMode} · ${lease.negotiated.inputPreset}`
      )
      this.startWatchdog()
      void this.reportRoute(generation)
      return { ok: true }
    } catch (error) {
      await this.stopAndroidCore().catch(() => undefined)
      const message = error instanceof Error ? error.message : String(error)
      log('mic', `could not start · ${message}`, 'error')
      return {
        ok: false,
        kind: /permission/i.test(message) ? 'permission-denied' : 'unavailable',
        error: /permission/i.test(message)
          ? t('phone.training.micPermissionOff')
          : message
      }
    } finally {
      this.permissionPromptActive = false
    }
  }

  private async startIosCore(
    generation: number,
    clockNowMs: () => number,
    onError: (message: string) => void,
    preferBuiltIn: boolean,
    preferCarPlay: boolean
  ): Promise<TrainingMicResult> {
    const core = this.deps.iosCore
    if (!core) return cancelled()
    this.permissionPromptActive = true
    let leaseGeneration: number | null = null
    let pendingFrame: IosAudioInputFrame | null = null
    let pendingError: {
      generation: number
      state: 'running' | 'stopped' | 'error'
      error?: string
    } | null = null
    const consumeFrame = (frame: IosAudioInputFrame): void => {
      if (generation !== this.generation) return
      if (leaseGeneration === null) {
        // Native capture starts inside acquire(). Retain only the newest
        // pre-return frame so listener installation cannot miss startup but
        // a slow permission prompt also cannot grow an unbounded queue.
        pendingFrame = frame
        return
      }
      if (frame.generation !== leaseGeneration) return
      this.consumeNativeFrame(frame, clockNowMs)
    }
    const consumeState = (state: {
      generation: number
      state: 'running' | 'stopped' | 'error'
      error?: string
    }): void => {
      if (generation !== this.generation || state.state !== 'error') return
      if (leaseGeneration === null) {
        // An input error may be emitted between native startCapture() and
        // acquire() resolving. Preserve it until the returned lease tells us
        // which generation belongs to this start.
        pendingError = state
        return
      }
      if (state.generation !== leaseGeneration) return
      log('mic', `stopped by the system · ${state.error ?? 'no reason given'}`, 'error')
      onError(state.error || t('phone.training.micStopped'))
      void this.stop()
    }
    try {
      // RCTEventEmitter suppresses native events while it has no listeners.
      // Subscribe before acquire(), because acquire itself starts capture.
      this.unsubscribeIosFrames = core.subscribeFrames(consumeFrame)
      this.unsubscribeIosState = core.subscribeState(consumeState)
      const lease = await core.acquire(preferBuiltIn, () => generation === this.generation, preferCarPlay)
      // The coordinator has already started zcore capture and the zdsp
      // analysis adapter. Retain the lease before any cancellation check so
      // a failed native stop remains latched and retryable.
      this.iosLease = lease
      leaseGeneration = lease.generation
      if (!Number.isSafeInteger(leaseGeneration) || !leaseGeneration)
        throw new Error('iOS native audio input returned an invalid generation')
      if (generation !== this.generation) {
        try {
          await this.stopIosCore()
          this.cleanupError = null
        } catch (error) {
          this.cleanupError = cleanupMessage(error)
        }
        return cancelled()
      }
      this.observations = []
      this.nativeHostAnchorNs = null
      this.nativeClockAnchorMs = clockNowMs()
      this.resetSignal()
      this.captureStartedMs = Date.now()
      if (pendingError) consumeState(pendingError)
      pendingError = null
      // consumeState invalidates this start synchronously before queuing its
      // teardown, so a startup error cannot briefly publish an active mic.
      if (generation !== this.generation) return cancelled()
      if (pendingFrame) consumeFrame(pendingFrame)
      pendingFrame = null
      log('mic', 'listening · iOS native core · zcore capture → zdsp analysis')
      this.startWatchdog()
      void this.reportRoute(generation)
      return { ok: true }
    } catch (error) {
      const startError = error instanceof Error ? error.message : String(error)
      try {
        await this.stopIosCore()
        this.cleanupError = null
      } catch (cleanupError) {
        this.cleanupError = cleanupMessage(cleanupError)
        if (generation !== this.generation) return cancelled()
        log('mic', `could not start · ${startError}; ${this.cleanupError}`, 'error')
        return {
          ok: false,
          kind: /permission/i.test(startError) ? 'permission-denied' : 'unavailable',
          error: `${startError}; ${this.cleanupError}`
        }
      }
      // Stop/background invalidates the run immediately, even while native
      // permission or acquisition is unresolved. Its eventual rejection is
      // teardown evidence, not a new user-visible error for the exited run.
      if (generation !== this.generation) return cancelled()
      log('mic', `could not start · ${startError}`, 'error')
      return {
        ok: false,
        kind: /permission/i.test(startError) ? 'permission-denied' : 'unavailable',
        error: /permission/i.test(startError)
          ? t('phone.training.micPermissionOff')
          : startError
      }
    } finally {
      this.permissionPromptActive = false
    }
  }

  private async reportInputs(core: NonNullable<TrainingMicDependencies['androidCore']>): Promise<void> {
    const devices = await core.listInputs?.().catch(() => null)
    if (!devices) return
    if (devices.length === 0) {
      log('mic', 'Android offered no audio inputs at all', 'warn')
      return
    }
    const inventory = devices
      .map((device) =>
        `${device.label} (${device.transport}, ${device.channels}ch` +
        `${device.isPreferred ? ', chosen' : ''})`
      )
      .join(' · ')
    log('mic', `inputs · ${inventory}`)
  }

  private async reportRoute(generation: number): Promise<void> {
    const [output, route] = await Promise.all([describeOutput(), getRouteLatency()]).catch(() => [])
    if (generation !== this.generation || !output || !route) return
    log('mic', `training route · ${output.text} · reported output + buffer ${(route.autoSec * 1000).toFixed(1)} ms`)
  }

  private consumeNativeFrame(
    frame: AndroidAudioInputFrame | IosAudioInputFrame,
    clockNowMs: () => number
  ): void {
    let midpoint: bigint
    try {
      midpoint = (BigInt(frame.sampleHostTimeStartNs) + BigInt(frame.sampleHostTimeEndNs)) / 2n
    } catch {
      return
    }
    if (this.nativeHostAnchorNs === null) {
      this.nativeHostAnchorNs = midpoint
      this.nativeClockAnchorMs = clockNowMs()
    }
    const timestampMs =
      this.nativeClockAnchorMs + Number(midpoint - this.nativeHostAnchorNs) / 1_000_000
    const now = Date.now()
    this.pitchDiagnostics.add(frame, now)
    if (now - this.lastDiagnosticLogMs >= 1000) {
      this.lastDiagnosticLogMs = now
      const report = this.pitchDiagnostics.flush()
      if (report) log('mic-pitch', `${report} · ${this.rejectedPitchFrames} rejected by continuity` +
        (frame && 'detector' in frame ? ` · ${frame.detector}${frame.detector === 'crepe-tiny' ? ('analysisMode' in frame && frame.analysisMode === 'long-context-band-pass' ? ' · mode context128-band-pass' : ' · mode standard64') : ''} · inference ${frame.inferenceMs?.toFixed(1) ?? 'unknown'} ms` : ''))
      this.rejectedPitchFrames = 0
    }
    const prior = this.diagnosticFrame
    if (!prior && 'detector' in frame)
      log('mic', `pitch detector · ${frame.detector} · ${frame.detector === 'crepe-tiny' ? (('analysisMode' in frame && frame.analysisMode === 'long-context-band-pass') ? '128 ms context · 65–1200 Hz band-pass · 20 ms hop · confidence floor 0.50' : '64 ms window · 20 ms hop · confidence floor 0.50') : 'legacy YIN confidence floor 0.75'}`)
    if (prior && (prior.streamGeneration !== frame.streamGeneration || prior.resetCount !== frame.resetCount))
      this.pitchContinuity.reset()
    this.diagnosticFrame = frame
    this.diagnosticArrivalMs = clockNowMs()
    const minConfidence = 'detector' in frame && frame.detector === 'crepe-tiny' ? 0.5 : SINGLE_NOTE_MIN_CONFIDENCE
    const filteredHz = this.pitchContinuity.update(timestampMs, frame.frequency, frame.clarity, minConfidence)
    if (filteredHz === null && frame.frequency > 0 && frame.clarity >= minConfidence) this.rejectedPitchFrames++
    const frequencyHz = filteredHz ?? 0
    const midi = frequencyToFractionalMidi(frequencyHz)
    // The core re-anchors its analysis window whenever this flips, discarding
    // whatever it had buffered — so a high flip rate is a way for a healthy
    // stream to starve the detector. The tally is how a field log shows it.
    if (frame.timestampQuality in this.quality) this.quality[frame.timestampQuality]++
    this.recordLevel(frame.rms, frame.frequency > 0)
    const observation: TrainingPitchObservation = {
      timestampMs,
      frequencyHz,
      midi,
      confidence: filteredHz === null ? 0 : frame.clarity
    }
    this.latestMidi = midi
    this.latestConfidence = observation.confidence
    this.latestTimestampMs = timestampMs
    this.observations.push(observation)
    if (this.observations.length > MAX_OBSERVATIONS)
      this.observations.splice(0, this.observations.length - MAX_OBSERVATIONS)
  }

  private async stopAndroidCore(): Promise<void> {
    this.unsubscribeAndroidFrames?.()
    this.unsubscribeAndroidFrames = null
    this.unsubscribeAndroidState?.()
    this.unsubscribeAndroidState = null
    const lease = this.androidLease
    if (lease) {
      await lease.release()
      if (this.androidLease === lease) this.androidLease = null
    }
    this.nativeHostAnchorNs = null
  }

  private async stopIosCore(): Promise<void> {
    this.unsubscribeIosFrames?.()
    this.unsubscribeIosFrames = null
    this.unsubscribeIosState?.()
    this.unsubscribeIosState = null
    const lease = this.iosLease
    if (lease) {
      await lease.release()
      if (this.iosLease === lease) this.iosLease = null
    }
    this.nativeHostAnchorNs = null
  }

  private async stopCapture(): Promise<void> {
    await this.reportCaptureEnd()
    await this.stopAndroidCore()
    await this.stopIosCore()
  }

  /** The one place a finished capture is written down. Teardown funnels
   * through stopCapture, so a session cannot end without leaving its level in
   * the log — which on a release build is the only place to read it.
   *
   * The native counters are read BEFORE teardown, and they are what separates
   * the two ways a capture delivers nothing: blocks of digital silence, or a
   * hardware callback that never fired at all. Only the second is the app's
   * problem, and from the level alone the two look identical. */
  private async reportCaptureEnd(): Promise<void> {
    this.stopWatchdog()
    if (this.captureStartedMs === null) return
    this.captureStartedMs = null
    const report = this.pitchDiagnostics.flush()
    const frame = this.diagnosticFrame
    if (report) log('mic-pitch', `${report} · ${this.rejectedPitchFrames} rejected by continuity` +
        (frame && 'detector' in frame ? ` · ${frame.detector}${frame.detector === 'crepe-tiny' ? ('analysisMode' in frame && frame.analysisMode === 'long-context-band-pass' ? ' · mode context128-band-pass' : ' · mode standard64') : ''} · inference ${frame.inferenceMs?.toFixed(1) ?? 'unknown'} ms` : ''))
    const stats = await this.deps.androidCore?.stats?.().catch(() => null)
    const transport = stats
      ? ` · transport ${stats.deliveredBlocks} callbacks/${stats.deliveredFrames} frames, ` +
        `${stats.overruns} overruns, ${stats.wakeups} wakeups`
      : ''
    // Says the normalization is in this binary AND what it did. Without it a
    // .cpp change that never reached the APK reads exactly like one that did.
    const lift = stats?.peakGain
      ? ` · lift up to ${stats.peakGain.toFixed(1)}x`
      : ''
    const q = this.quality
    const timestamps = q.hardware + q['callback-estimate'] + q.unknown > 0
      ? ` · timestamps ${q.hardware} hardware/${q['callback-estimate']} estimate/${q.unknown} unknown`
      : ''
    log('mic', `stopped · ${describeTrainingMicSignal(this.signal)}${transport}${lift}${timestamps}`)
  }

  /** One lane owns native capture and audio-session transitions. In
   * particular, a slow old stop must restore playback before—not underneath—
   * a new capture. */
  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.transition.then(operation, operation)
    this.transition = next.then(() => undefined, () => undefined)
    return next
  }
}

function cancelled(): TrainingMicResult {
  return { ok: false, kind: 'interrupted', error: t('phone.training.micStartCancelled') }
}

function cleanupMessage(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error)
  return t('phone.training.micCleanupFailed', { detail })
}
