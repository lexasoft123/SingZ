import { AppState, NativeModules, Platform } from 'react-native'
import { TEST } from '../ui/testhooks'

/**
 * Driver hooks for the "Hear my voice" monitor (ADR 0020 package 5), the phone's
 * analog of the desktop's `window.__engine`. Debug builds only: `TEST` is null in
 * a release bundle, and `voice-monitor-availability.ts` loads this file inside an
 * `__DEV__` branch, so a shipped app neither bundles nor runs any of it.
 *
 * Everything here is reached through `__test.voiceMonitor` from the drivers
 * `mobile/tests/voice-monitor-ios-{sim,device}.cjs`. Nothing imports a sibling
 * module statically: the availability file loads this one, the controller reads
 * the availability file, and a static edge back would be a require cycle. Each
 * dependency is read on first use.
 *
 * Silence is the drivers' job, not the hooks': they set the monitor gain to its
 * minimum and the song master to zero before the first tap, and read both back
 * here (`silence`).
 */

type AvailabilityModule = typeof import('./voice-monitor-availability')
type ControllerModule = typeof import('./voice-monitor')
type NativeModuleFile = typeof import('./voice-monitor-native')

const availability = (): AvailabilityModule => require('./voice-monitor-availability')
const controllerModule = (): ControllerModule => require('./voice-monitor')
const bindingFile = (): NativeModuleFile => require('./voice-monitor-native')
const nativeFile = (): typeof import('./native') => require('./native')
const nativePlaybackFile = nativeFile

type Methods = Record<string, unknown>
const modules = NativeModules as Record<string, Methods | undefined>

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** The pinned `VoiceMonitor` contract (ADR 0020 "Pinned interfaces"). */
const MODULE_METHODS = ['routeFacts', 'begin', 'setGain', 'status', 'end', 'setMonitorLease'] as const

/** Calls on the two native modules a monitor must never touch while it is refused. */
const SPIED: Record<string, readonly string[]> = {
  VoiceMonitor: ['setMonitorLease', 'begin', 'end', 'setGain'],
  AudioInputSession: [
    'acquireLease', 'releaseLease', 'startCapture', 'stopCapture',
    'prepareCapturePreferences', 'selectBuiltInRoute'
  ]
}
const spyCalls: Array<{ module: string; method: string; arg: unknown }> = []
let spyInstalled: string | null = null

function installSpy(): { installed: boolean; detail: string } {
  if (spyInstalled !== null) return { installed: spyInstalled === 'ok', detail: spyInstalled }
  const problems: string[] = []
  for (const [name, methods] of Object.entries(SPIED)) {
    const target = modules[name]
    if (!target) {
      problems.push(`${name} absent`)
      continue
    }
    for (const method of methods) {
      const original = target[method]
      if (typeof original !== 'function') {
        problems.push(`${name}.${method} absent`)
        continue
      }
      const wrapper = function (this: unknown, ...args: unknown[]): unknown {
        spyCalls.push({ module: name, method, arg: args.length > 0 ? args[0] : null })
        return (original as (...a: unknown[]) => unknown).apply(target, args)
      }
      try {
        target[method] = wrapper
      } catch (error) {
        problems.push(`${name}.${method} not writable: ${describeError(error)}`)
        continue
      }
      if (target[method] !== wrapper) problems.push(`${name}.${method} not writable`)
    }
  }
  spyInstalled = problems.length === 0 ? 'ok' : problems.join('; ')
  return { installed: problems.length === 0, detail: spyInstalled }
}

const nativeBinding = () => bindingFile().createVoiceMonitorNative(Platform.OS)

export const voiceMonitorTestHooks = {
  /** Show (true), hide (false) or stop overriding (null) the switch on this platform. */
  show(on: boolean | null) {
    if (!TEST) return null
    TEST.voiceMonitorShown = on === null ? undefined : { ios: on, android: on }
    return voiceMonitorTestHooks.facts()
  },

  /** What gates the row, in one read. `controller` builds it when the switch is shown. */
  facts() {
    const methods: Record<string, boolean> = {}
    for (const name of MODULE_METHODS) methods[name] = typeof modules.VoiceMonitor?.[name] === 'function'
    return {
      platform: Platform.OS,
      override: TEST?.voiceMonitorShown ?? null,
      shown: availability().voiceMonitorShown(Platform.OS),
      shippingFlags: { ...availability().voiceMonitorAvailability },
      moduleLoaded: Boolean(modules.VoiceMonitor),
      methods,
      controller: controllerModule().sharedVoiceMonitor() !== null,
      appState: AppState.currentState
    }
  },

  /** The controller's published view, or null while the switch is not shown. */
  view() {
    return controllerModule().sharedVoiceMonitor()?.snapshot() ?? null
  },

  /** A tap on the switch: `fromUserTap` true asks for the microphone on a device. */
  async setEnabled(on: boolean, fromUserTap: boolean) {
    const controller = controllerModule().sharedVoiceMonitor()
    if (!controller) throw new Error('the voice monitor is not shown (override off)')
    await controller.setEnabled(on, fromUserTap)
    return controller.snapshot()
  },

  /** The slider: -36..+24 dB; `commit` saves it. Drivers use the minimum. */
  setGain(db: number, commit: boolean) {
    const controller = controllerModule().sharedVoiceMonitor()
    if (!controller) throw new Error('the voice monitor is not shown (override off)')
    controller.setGain(db, commit)
    return controller.snapshot()
  },

  /**
   * The Player's Play, as its button does it: the controller engages or releases
   * first (`beforePlay`), then the backend plays. The Player screen has no hook
   * of its own for this, so the composition is repeated here.
   */
  async play() {
    const backend = (TEST?.backend ?? null) as { play(): Promise<{ kind?: string } | undefined> } | null
    if (!backend) throw new Error('no song is open')
    await controllerModule().sharedVoiceMonitor()?.beforePlay()
    const outcome = await backend.play()
    return { outcome: outcome?.kind ?? null }
  },

  /** Pause, as the Player's button does (no controller step: the monitor stays through a pause). */
  pause() {
    const backend = (TEST?.backend ?? null) as { pause(): void } | null
    if (!backend) throw new Error('no song is open')
    backend.pause()
    return true
  },

  /** The open song's transport, read in one go. */
  transport() {
    const backend = (TEST?.backend ?? null) as
      | { kind?: string; playing?: boolean; position?: number; duration?: number }
      | null
    return backend
      ? { kind: backend.kind ?? null, playing: backend.playing === true, position: backend.position ?? null, duration: backend.duration ?? null }
      : null
  },

  routeFacts: () => nativeBinding().routeFacts(),
  status: () => nativeBinding().status(),

  /** Playback / Default / 0, asked of the native session policy. Rejects (here: ok false) otherwise. */
  async verifyPlaybackSession() {
    const input = modules.AudioInputSession
    if (typeof input?.verifyPlaybackSession !== 'function') return { ok: false, error: 'AudioInputSession.verifyPlaybackSession absent' }
    try {
      await (input.verifyPlaybackSession as () => Promise<unknown>)()
      return { ok: true, error: '' }
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
  },

  /** The capture set (PlayAndRecord / Measurement / the monitor's options) on `inputUid`. */
  async verifyCaptureSession(inputUid: string) {
    const input = modules.AudioInputSession
    if (typeof input?.verifyCaptureSession !== 'function') return { ok: false, error: 'AudioInputSession.verifyCaptureSession absent' }
    try {
      await (input.verifyCaptureSession as (uid: string, channels: number) => Promise<unknown>)(inputUid, 1)
      return { ok: true, error: '' }
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
  },

  /** How many inputs the OS route lists now: 0 under Playback, 1 under the capture set. */
  async inputCount() {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api')
    const info = await AudioManager.getDevicesInfo()
    return { current: info.currentInputs.length, available: info.availableInputs?.length ?? null }
  },

  /** The record permission as the OS reports it ("Granted", "Denied", "Undetermined"). Never asks. */
  async permission() {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api')
    return String(await AudioManager.checkRecordingPermissions())
  },

  /**
   * Training's own microphone, opened for `holdMs` and closed: the real owner of the
   * capture lease after the monitor (its `acquire` makes the monitor let go first).
   * Reports whether it started and what it heard; opens only when the permission is
   * already granted, so it can never raise a prompt.
   */
  async trainingMic(holdMs: number) {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api')
    const permission = String(await AudioManager.checkRecordingPermissions())
    if (permission !== 'Granted') return { ok: false, error: `record permission is ${permission}`, windows: 0 }
    const { TrainingMicrophone } = require('../training/mic') as typeof import('../training/mic')
    const mic = new TrainingMicrophone()
    const errors: string[] = []
    try {
      const started = await mic.start(() => Date.now(), (message: string) => errors.push(message))
      if (!started.ok) return { ok: false, error: String((started as { error?: string }).error ?? 'start failed'), windows: 0 }
      await new Promise<void>(resolve => setTimeout(resolve, holdMs))
      const { windows, peakDbfs } = mic.signal
      return { ok: errors.length === 0, error: errors.join('; '), windows, peakDbfs }
    } finally {
      await mic.stop().catch(() => undefined)
    }
  },

  /**
   * The native song host's own counters, read through the playback facade
   * (`native.ts` is the one reader of the native playback bridge).
   */
  async songHost() {
    const status = await nativeFile().nativePlayback.settingsStatus()
    const session = status.capability?.session
    if (!session) return null
    const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
    return {
      state: typeof session.state === 'string' ? session.state : null,
      masterGain: number(session.masterGain),
      xruns: number(session.xruns),
      deadlineMisses: number(session.deadlineMisses),
      discontinuities: number(session.discontinuities),
      renderFailures: number(session.renderFailures),
      playbackRate: number(session.playbackRate)
    }
  },

  /** The song master as the backend and the native session hold it, and the output meter's peak. */
  async silence() {
    const backend = (TEST?.backend ?? null) as { masterGain?: number; kind?: string } | null
    const host = await voiceMonitorTestHooks.songHost().catch(() => null)
    const meter = nativePlaybackFile().readNativeSongOutputMeter()
    return {
      kind: backend?.kind ?? null,
      backendMaster: backend?.masterGain ?? null,
      sessionMaster: host?.masterGain ?? null,
      meter: { available: meter.available, peak: meter.peak }
    }
  },

  /** Record every call to the monitor's and the capture session's native methods from now on. */
  installSpy,
  spyCounts() {
    const counts: Record<string, number> = {}
    for (const call of spyCalls) counts[`${call.module}.${call.method}`] = (counts[`${call.module}.${call.method}`] ?? 0) + 1
    return {
      installed: spyInstalled,
      counts,
      leaseRequested: spyCalls.some(call => call.method === 'setMonitorLease' && call.arg === true)
    }
  },
  spyReset() {
    spyCalls.length = 0
  },
  /**
   * Positive control for the spy: one harmless call through the very binding the
   * controller builds (`createVoiceMonitorNative`), at the monitor's minimum gain. If the
   * spy did not see it, "no lease, no capture" would be passing for the wrong reason.
   */
  async spyProbe() {
    try {
      await nativeBinding().setGain(-36)
    } catch {
      // The call is the point, not its answer: with no session the module may refuse it.
    }
  }
}

if (TEST) TEST.voiceMonitor = voiceMonitorTestHooks
