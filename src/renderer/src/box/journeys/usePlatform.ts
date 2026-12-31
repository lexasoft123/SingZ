import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoxPlatformCommand, BoxPlatformSnapshot } from '../../../../shared/box-contract'
import { bounded, NoAnswer } from '../bounded'
import { ACTION_INVOKE_MS } from '../update-client'
import { getBoxApi, errorText } from './api'
import { tJourney } from './i18n'
import { requestPlatformCommand } from './platform-command'
import { commandFailureText, requestCodeText } from './update-text'
import { useJourneyResource } from './resource'
import type { JourneyHubProps } from './types'

/** A committed install or rollback stays on screen even when a later answer is malformed: the Box really is busy. */
const committed = (snapshot: BoxPlatformSnapshot | null): boolean =>
  snapshot?.update.state === 'installing' || snapshot?.update.state === 'rollback'

export type PlatformCommand = BoxPlatformCommand['type']
export type PlatformRequest = BoxPlatformCommand

export function usePlatform(
  active: boolean,
  visible: () => boolean,
  latest: { current: JourneyHubProps },
  /** The System/update page is on screen: read the host once per second and tell the main process to poll at that rate. */
  watching = false
) {
  const resource = useJourneyResource<BoxPlatformSnapshot>()
  const service = useRef(resource)
  service.current = resource
  const operation = useRef<PlatformCommand | null>(null)
  const [busy, setBusy] = useState<PlatformCommand | null>(null)

  const load = useCallback(async (background: boolean): Promise<BoxPlatformSnapshot | null> => {
    if (operation.current) return null
    const current = service.current
    const token = current.begin({ background })
    const api = getBoxApi()
    if (!api) {
      current.fail(token, tJourney('journey.noService'))
      return null
    }
    try {
      const result = await bounded(api.platformSnapshot({ background }), ACTION_INVOKE_MS)
      if (!result.ok) {
        // The line for the code, never the host's own English text.
        const text = result.code ? requestCodeText(result.code) : result.error
        if (result.code === 'invalid-response') current.retire(token, text, committed(current.state.value))
        else current.fail(token, text)
        return null
      }
      current.succeed(token, result.value)
      return result.value
    } catch (error) {
      current.fail(token, error instanceof NoAnswer ? requestCodeText('platform-timeout') : errorText(error))
      return null
    }
  }, [])
  const refresh = useCallback(() => load(false), [load])

  useEffect(() => {
    if (!active) return
    void load(false)
    const timer = setInterval(() => {
      if (visible() && !document.hidden) void load(true)
    }, watching ? 1000 : 3000)
    return () => clearInterval(timer)
  }, [active, load, visible, watching])

  useEffect(() => {
    if (!watching) return
    const api = getBoxApi()
    api?.updateWatch(true)
    return () => api?.updateWatch(false)
  }, [watching])

  const run = useCallback(async (request: PlatformRequest | PlatformCommand): Promise<boolean> => {
    const command = typeof request === 'string' ? { type: request } : request
    if (operation.current) return false
    operation.current = command.type
    setBusy(command.type)
    const current = service.current
    const token = current.begin()
    const api = getBoxApi()
    if (!api) {
      current.fail(token, tJourney('journey.noService'))
      operation.current = null
      setBusy(null)
      return false
    }
    try {
      const result = await requestPlatformCommand(api, command, () => latest.current.playbackActive,
        snapshot => current.succeed(token, snapshot), () => latest.current.playbackActive || latest.current.songLoaded === true)
      if (!result.ok) {
        const text = commandFailureText(command.type, result.code, result.error)
        if (result.code === 'invalid-response') current.retire(token, text, committed(current.state.value))
        else current.fail(token, text)
        return false
      }
      current.succeed(token, result.value)
      return true
    } catch (error) {
      current.fail(token, errorText(error))
      return false
    } finally {
      operation.current = null
      setBusy(null)
    }
  }, [latest])

  return {
    snapshot: resource.state.value,
    loading: resource.state.loading,
    error: resource.state.error,
    busy,
    refresh,
    run
  }
}
