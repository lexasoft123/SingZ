import { Linking, NativeEventEmitter, NativeModules } from 'react-native'
import { AudioManager } from 'react-native-audio-api'
import {
  androidMicrophonePermission,
  type AndroidMicrophonePermission
} from '../android-audio-input-session'

/**
 * The `VoiceMonitor` React Native module as ADR 0020 pins it (same names and
 * arity on both phones), plus the two system facts the controller needs and the
 * module does not own: the microphone permission and the Settings page.
 *
 * Both phones have the module. Anywhere it is absent (another platform, a build
 * that predates it, a jest host) this binding is an inert stub that answers
 * `present: false`, so building the controller can never crash.
 */

export type MicPermission = 'Undetermined' | 'Denied' | 'Granted'

export interface VoiceMonitorRouteFacts {
  /** Platform port name of the song's output route, for the log. */
  output: string
  /** Portable UID of the input the route would use; '' when none. */
  inputUid: string
  /** '' when monitoring is allowed on this route, else the policy refusal. */
  refusal: string
}

export interface VoiceMonitorBeginResult {
  ok: boolean
  reason: string
  queueMs: number
}

export interface VoiceMonitorStatus {
  running: boolean
  reason: string
  queueMs: number
  /** Linear peak of the voice before gain and master, 0..1. */
  peak: number
  missingFrames: number
  droppedBlocks: number
}

export interface VoiceMonitorStateEvent {
  running: boolean
  reason: string
}

export interface VoiceMonitorNative {
  /** False for the stub: nothing below does anything. */
  readonly present: boolean
  routeFacts(): Promise<VoiceMonitorRouteFacts>
  /** Does not touch the iOS session: the caller holds the lease first. */
  begin(gainDb: number, generation: number): Promise<VoiceMonitorBeginResult>
  setGain(gainDb: number): Promise<boolean>
  status(): Promise<VoiceMonitorStatus>
  end(generation: number): Promise<{ ok: boolean }>
  /** iOS only: the song's output configure is verify-only while this is true.
   * Android has no session lease: the binding answers without calling the module. */
  setMonitorLease(held: boolean): Promise<void>
  subscribeState(listener: (event: VoiceMonitorStateEvent) => void): () => void
}

/** Microphone permission and the Settings page, kept out of the module. */
export interface VoiceMonitorSystem {
  checkPermission(): Promise<MicPermission>
  requestPermission(): Promise<MicPermission>
  openSettings(): void
}

interface RawModule {
  routeFacts(): Promise<unknown>
  begin(gainDb: number, generation: number): Promise<unknown>
  setGain(gainDb: number): Promise<unknown>
  status(): Promise<unknown>
  end(generation: number): Promise<unknown>
  setMonitorLease?(held: boolean): Promise<unknown>
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const finite = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : {}

export const parseRouteFacts = (value: unknown): VoiceMonitorRouteFacts => {
  const raw = record(value)
  return { output: text(raw.output), inputUid: text(raw.inputUid), refusal: text(raw.refusal) }
}

export const parseBeginResult = (value: unknown): VoiceMonitorBeginResult => {
  const raw = record(value)
  return { ok: raw.ok === true, reason: text(raw.reason), queueMs: finite(raw.queueMs) }
}

export const parseStatus = (value: unknown): VoiceMonitorStatus => {
  const raw = record(value)
  return {
    running: raw.running === true,
    reason: text(raw.reason),
    queueMs: finite(raw.queueMs),
    peak: Math.max(0, Math.min(1, finite(raw.peak))),
    missingFrames: finite(raw.missingFrames),
    droppedBlocks: finite(raw.droppedBlocks)
  }
}

export const parseStateEvent = (value: unknown): VoiceMonitorStateEvent => {
  const raw = record(value)
  return { running: raw.running === true, reason: text(raw.reason) }
}

const stub: VoiceMonitorNative = {
  present: false,
  routeFacts: async () => ({ output: 'unknown', inputUid: '', refusal: 'route-unknown' }),
  begin: async () => ({ ok: false, reason: 'error', queueMs: 0 }),
  setGain: async () => false,
  status: async () => ({
    running: false, reason: '', queueMs: 0, peak: 0, missingFrames: 0, droppedBlocks: 0
  }),
  end: async () => ({ ok: true }),
  setMonitorLease: async () => undefined,
  subscribeState: () => () => undefined
}

/**
 * Binds the module for `platform`. `modules` is the lookup the module is read
 * from at call time (never at import), so a test can install a fake after the
 * file loads.
 */
export function createVoiceMonitorNative(
  platform: string,
  modules: Record<string, unknown> = NativeModules
): VoiceMonitorNative {
  if (platform !== 'ios' && platform !== 'android') return stub
  const raw = (): RawModule | undefined => modules.VoiceMonitor as RawModule | undefined
  if (!raw()) return stub
  const module = (): RawModule => {
    const found = raw()
    if (!found) throw new Error('The VoiceMonitor native module is not available')
    return found
  }
  return {
    present: true,
    routeFacts: async () => parseRouteFacts(await module().routeFacts()),
    begin: async (gainDb, generation) => parseBeginResult(await module().begin(gainDb, generation)),
    setGain: async gainDb => (await module().setGain(gainDb)) === true,
    status: async () => parseStatus(await module().status()),
    end: async generation => ({ ok: record(await module().end(generation)).ok === true }),
    setMonitorLease:
      platform === 'ios'
        ? async held => {
            await module().setMonitorLease?.(held)
          }
        : async () => undefined,
    subscribeState: listener => {
      // RCTEventEmitter listener accounting drives startObserving/stopObserving,
      // so the emitter is built over the module, as the capture bridge does.
      const subscription = new NativeEventEmitter(
        modules.VoiceMonitor as never
      ).addListener('voiceMonitorState', (value: unknown) => listener(parseStateEvent(value)))
      return () => subscription.remove()
    }
  }
}

/**
 * The platform's microphone permission and the Settings page. iOS asks through
 * react-native-audio-api. Android asks through `androidMicrophonePermission`, the
 * path Training uses, which only answers granted or not: a refusal reads as
 * `Undetermined` until a request of ours was refused, so the controller's rule
 * (ask only from the switch's own tap, and only when undetermined) holds, and once
 * refused it reads `Denied` for this run (no second prompt, ADR 0020 decision 11)
 * until the system reports the permission granted, as it does after Settings.
 */
export function createVoiceMonitorSystem(
  platform: string,
  androidPermission: AndroidMicrophonePermission = androidMicrophonePermission
): VoiceMonitorSystem {
  let androidRefused = false
  const android = {
    check: async (): Promise<MicPermission> => {
      if (await androidPermission.check()) {
        androidRefused = false
        return 'Granted'
      }
      return androidRefused ? 'Denied' : 'Undetermined'
    },
    request: async (): Promise<MicPermission> => {
      if (await androidPermission.request()) {
        androidRefused = false
        return 'Granted'
      }
      androidRefused = true
      return 'Denied'
    }
  }
  return {
    checkPermission: async () =>
      platform === 'ios'
        ? AudioManager.checkRecordingPermissions()
        : platform === 'android'
        ? android.check()
        : 'Denied',
    requestPermission: async () =>
      platform === 'ios'
        ? AudioManager.requestRecordingPermissions()
        : platform === 'android'
        ? android.request()
        : 'Denied',
    openSettings: () => {
      void Linking.openSettings().catch(() => undefined)
    }
  }
}
