import type { BoxAPI, BoxPlatformCommand, BoxPlatformSnapshot, BoxResult } from '../../../../shared/box-contract'
import { bounded } from '../bounded'
import { ACTION_INVOKE_MS, ACTION_RETRY_MS } from '../update-client'
import { tJourney } from './i18n'
import { systemCommandIssue, type SystemCommand } from './model'
import { requestCodeText } from './update-text'

export async function requestPlatformCommand(
  api: Pick<BoxAPI, 'platformSnapshot' | 'platformCommand'>,
  command: BoxPlatformCommand,
  playbackActive: () => boolean,
  onSnapshot: (snapshot: BoxPlatformSnapshot) => void,
  songLoaded: () => boolean = playbackActive
): Promise<BoxResult<BoxPlatformSnapshot>> {
  const type = command.type
  // Later (S23) goes straight to the main process: it records the owner's choice first and does the host checks while
  // delivering. A preliminary read here could time out or see a passing state, and the choice would be lost with it.
  if (type === 'update-postpone' && typeof command.version === 'string') return deliverLater(api, command)
  const fresh = await answered(() => api.platformSnapshot())
  if (!fresh.ok) return fresh
  onSnapshot(fresh.value)
  // A previously focused Wi-Fi action can race an update starting elsewhere.
  if (fresh.value.update.state === 'installing' || fresh.value.update.state === 'rollback') {
    return { ok: false, code: 'committed', error: tJourney('journey.system.committed') }
  }
  if (type.startsWith('wifi-')) {
    if (!fresh.value.available || !fresh.value.capabilities.wifi) {
      return { ok: false, code: 'unsupported', error: tJourney('journey.network.wifiUnsupported') }
    }
  } else {
    const issue = systemCommandIssue(type as SystemCommand, fresh.value, playbackActive(), songLoaded())
    if (issue) {
      const key = issue === 'playback-active' ? 'journey.playbackActive'
        : issue === 'platform-unavailable' ? 'journey.noService' : 'journey.system.unsupported'
      return { ok: false, code: issue, error: tJourney(key) }
    }
  }
  return answered(() => api.platformCommand(command))
}

/** Failures made here because main said nothing (as opposed to main's own `platform-timeout` answer about the updater). */
const silences = new WeakSet<object>()

/** A call to main with no answer (or none that makes sense) is a failure the screen can show, never a wait without end. */
async function answered(call: () => Promise<BoxResult<BoxPlatformSnapshot>>): Promise<BoxResult<BoxPlatformSnapshot>> {
  try {
    const result = await bounded(call(), ACTION_INVOKE_MS)
    if (typeof result?.ok === 'boolean') return result
  } catch { /* reported below */ }
  const silent: BoxResult<BoxPlatformSnapshot> = { ok: false, code: 'platform-timeout', error: requestCodeText('platform-timeout') }
  silences.add(silent)
  return silent
}

/**
 * Later is kept until main answers: after a first silence the screen says so, and it is sent again until it is recorded. Only
 * this renderer's own silence is retried: a `platform-timeout` that main answered means main has the choice and delivers it itself.
 */
async function deliverLater(api: Pick<BoxAPI, 'platformCommand'>, command: BoxPlatformCommand): Promise<BoxResult<BoxPlatformSnapshot>> {
  const first = await answered(() => api.platformCommand(command))
  if (first.ok || !silences.has(first)) return first
  const again = (): void => {
    setTimeout(() => {
      void answered(() => api.platformCommand(command)).then((next) => { if (!next.ok && silences.has(next)) again() })
    }, ACTION_RETRY_MS)
  }
  again()
  return first
}
