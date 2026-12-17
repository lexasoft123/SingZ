/**
 * Whether the "Hear my voice" switch is shown to users, per platform (ADR 0020
 * decision 12). Both start false: a platform is turned on only by the device
 * evidence in the record's "Merge evidence". While false the switch, the mic
 * prompt behind it and the controller's route checks are unreachable.
 */
export const voiceMonitorAvailability = { ios: false, android: false } as const

export function voiceMonitorShown(platform: string): boolean {
  if (platform === 'ios') return voiceMonitorAvailability.ios
  if (platform === 'android') return voiceMonitorAvailability.android
  return false
}
