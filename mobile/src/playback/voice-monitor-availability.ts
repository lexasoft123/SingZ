import { TEST } from '../ui/testhooks'

/**
 * Whether the "Hear my voice" switch is shown to users, per platform (ADR 0020
 * decision 12). Both start false: a platform is turned on only by the device
 * evidence in the record's "Merge evidence". While false the switch, the mic
 * prompt behind it and the controller's route checks are unreachable.
 */
export const voiceMonitorAvailability = { ios: false, android: false } as const

/**
 * A Debug build can show the switch while the shipping flags stay off, so the
 * drivers can reach it (`__test.voiceMonitor.show`). The override lives on the
 * dev-only test bag: `TEST` is null in a release bundle and `__DEV__` is a
 * build-time false there, so this always answers null (no override) in a shipped
 * app. It is read on every call, so a driver that sets it before the Player
 * route builds its controller is enough.
 */
function devOverride(platform: string): boolean | null {
  if (!__DEV__ || !TEST) return null
  const forced = TEST.voiceMonitorShown
  if (forced === null || typeof forced !== 'object') return null
  const value = (forced as Record<string, unknown>)[platform]
  return typeof value === 'boolean' ? value : null
}

export function voiceMonitorShown(platform: string): boolean {
  const forced = devOverride(platform)
  if (forced !== null) return forced
  if (platform === 'ios') return voiceMonitorAvailability.ios
  if (platform === 'android') return voiceMonitorAvailability.android
  return false
}

// Driver hooks (ADR 0020 package 5). Debug builds only, and last: the hooks
// module reads the controller, which reads this file, so it loads lazily.
if (__DEV__) {
  require('./voice-monitor-testhooks')
}
