/**
 * What the Song output sheet's "Hear my voice" row reads from the voice monitor
 * controller (ADR 0020 decisions 10-12). The controller lives in
 * `voice-monitor.ts`; the sheet only knows this view and this interface, so it
 * can be rendered and tested against a fake.
 */

/** Why monitoring is not engaged. '' = nothing to report. */
export type VoiceMonitorReason =
  | ''
  | 'route-speaker'
  | 'route-bluetooth'
  | 'route-wireless'
  | 'route-car'
  | 'route-unknown'
  | 'no-input'
  | 'permission'
  | 'device-lost'
  | 'route-latency'
  | 'background'
  | 'legacy-song'
  | 'busy'
  | 'error'

/**
 * - enabled: the saved switch value (also when the route refuses it).
 * - engaged: the monitor is running now.
 * - available: the switch can be turned on; the sheet disables it when false.
 *   A denied microphone keeps `available: true` with reason 'permission' so the
 *   switch shows off and a tap re-checks without a prompt.
 * - queueMs: the reported delay; null, or 0 for a path with no queue (iOS duplex),
 *   shows no figure.
 * - level: the voice's linear peak, 0..1, read before the master stage (the
 *   module's `status().peak`); null when not engaged. The row shows its meter
 *   only while engaged. Each published level re-renders the row, so publish it
 *   at a meter rate (about 20 Hz), not per audio block.
 */
export type VoiceMonitorView = {
  enabled: boolean
  engaged: boolean
  available: boolean
  reason: VoiceMonitorReason
  gainDb: number
  queueMs: number | null
  level: number | null
}

/** What the sheet needs from a controller (P3's `VoiceMonitorController`). */
export interface VoiceMonitorUi {
  /** The same object until something changes (it feeds `useSyncExternalStore`). */
  snapshot(): VoiceMonitorView
  subscribe(listener: () => void): () => void
  setEnabled(on: boolean, fromUserTap: boolean): Promise<void>
  /** `commit` is false while the slider moves and true on release. */
  setGain(db: number, commit: boolean): void
  /** Opens the system settings page for this app's microphone permission. */
  openSettings(): void
}

export const VOICE_MONITOR_GAIN_MIN_DB = -36
export const VOICE_MONITOR_GAIN_MAX_DB = 24
export const VOICE_MONITOR_GAIN_DEFAULT_DB = 0
