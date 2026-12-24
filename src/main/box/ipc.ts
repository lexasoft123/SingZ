import { captureTapRequest, type BoxCaptureTapRequest, type BoxCaptureTapResult } from '../../shared/box-audio-diagnostics'
import { realpath } from 'node:fs/promises'
import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { BoxControllerHub } from './controller'
import { BoxPhoneService } from './phone'
import { BoxPlatformService } from './platform'
import { BoxIdleTracker } from './idle'
import { parsePhonePort } from './phone-port'
import { BoxUpdateAgent, type SyncPhase } from './update-agent'
import { BoxRoutingService } from './routing'
import { BoxStateService } from './state'
import { BoxStorageService } from './storage'
import type { BoxActivityContext, BoxSessionState, BoxUpdateNoticeAction, BoxPreferences, BoxQueueRef, BoxResult, BoxRetainedPlaybackRestore, BoxRetainedPlaybackSnapshot, BoxCecStatus } from '../../shared/box-contract'
import type { BoxMicrophoneLevels, BoxMicrophoneSelectionEdit, BoxMicrophoneSelectionResult, BoxMicrophoneSnapshot } from '../../shared/box-audio'
import { retainedPlaybackSnapshot } from '../../shared/box-retained-playback'

export type BoxBackend = ReturnType<typeof registerBoxIpc> extends infer T ? Exclude<T, null> : never
type BoxIpcOptions = {
  userDataDir: string
  appVersion: string
  rendererURL: string
  socketPath?: string
  microphones?: { subscribeLevels?(listener: (value: BoxMicrophoneLevels) => Promise<void>): Promise<() => void> | (() => void); snapshot(): Promise<BoxMicrophoneSnapshot>; levels(): Promise<BoxMicrophoneLevels>; setSelection(edit: BoxMicrophoneSelectionEdit): Promise<BoxMicrophoneSelectionResult> }
  audioInputs: () => unknown
  audioHost: () => unknown
  audioDiagnostics?: () => Promise<unknown>
  captureTap?: (request: BoxCaptureTapRequest) => Promise<BoxCaptureTapResult>
  cecStatus?: () => BoxCecStatus
  retainedPlaybackSnapshot?: () => Promise<BoxRetainedPlaybackSnapshot>
  stopRetainedPlayback?: (expected: { epoch: string; generation: string }) => Promise<BoxRetainedPlaybackSnapshot>
  restoreRetainedPlayback?: (expected: { epoch: string; generation: string }) => Promise<BoxRetainedPlaybackRestore>
  routingRequest?: (json: string) => Promise<string>
  routingReconcile?: () => Promise<unknown>
  /**
   * The Box audio host's own snapshot: `ready` waits for an answer, and a song it still holds after an app restart counts
   * as playback. Absent without an audio host.
   */
  audioSnapshot?: () => Promise<BoxRetainedPlaybackSnapshot>
  /** The Drive sync scheduler's phase; a running or pending sync holds an automatic install back. */
  syncPhase?: () => SyncPhase
  log?: (message: string) => void
}
type Handler = (event: IpcMainInvokeEvent, args: unknown[]) => unknown | Promise<unknown>
const failure = (error: string, code: string): BoxResult<never> => ({ ok: false, error, code })

const retainedCacheRemovalGuard = async (
  dir: string,
  readSnapshot: () => Promise<BoxRetainedPlaybackSnapshot>
): Promise<BoxResult<null>> => {
  try {
    const snapshot = retainedPlaybackSnapshot(await readSnapshot())
    if (!snapshot.playback || snapshot.playback.state === 'unloaded') return { ok: true, value: null }
    const retainedDir = snapshot.recovery?.descriptor.project.dir
    if (!retainedDir) return failure('Independent audio has no valid recovery identity.', 'unavailable')
    const [cacheDir, playbackDir] = await Promise.all([realpath(dir), realpath(retainedDir)])
    if (cacheDir === playbackDir) return failure('The cached project is active in independent audio.', 'project-active')
    return { ok: true, value: null }
  } catch {
    return failure('Independent audio state is unavailable; cached project was not removed.', 'unavailable')
  }
}

const NOTICE_ACTIONS: readonly string[] = ['later', 'install-now', 'dismiss', 'seen', 'rollback-shown', 'retry-later']

/** The only shape the main process accepts from the screen's activity report. */
export function activityContext(value: unknown): BoxActivityContext | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const keys = Object.keys(raw)
  if (keys.length !== 3 || !['session', 'screen', 'background'].every(key => keys.includes(key))) return null
  const session = raw.session
  if (typeof session !== 'string' || !['none', 'paused', 'playing', 'starting'].includes(session) ||
    typeof raw.screen !== 'boolean' || typeof raw.background !== 'boolean') return null
  return { session: session as BoxActivityContext['session'], screen: raw.screen, background: raw.background }
}

export function registerBoxIpc(options: BoxIpcOptions) {
  if (process.env.SINGZ_SURFACE !== 'box') return null
  const idle = new BoxIdleTracker()
  const controller = new BoxControllerHub()
  const state = new BoxStateService(options.userDataDir, options.log)
  const storage = new BoxStorageService(options.userDataDir, controller, options.retainedPlaybackSnapshot
    ? (dir) => retainedCacheRemovalGuard(dir, options.retainedPlaybackSnapshot!)
    : undefined)
  // The agent exists after the service; the service asks it for the strictest view of playback (screen and audio host).
  let effectiveSession: () => BoxSessionState | 'unknown' = () => idle.session()
  const platform = new BoxPlatformService({
    socketPath: options.socketPath, currentVersion: options.appVersion,
    session: () => effectiveSession(), idleMs: () => idle.idleMs()
  })
  const routing = new BoxRoutingService(options.routingRequest, options.routingReconcile)
  const phone = new BoxPhoneService({ controller, port: parsePhonePort(process.env.SINGZ_BOX_PHONE_PORT, message => options.log?.(message)) })
  let attached: WebContents | null = null
  let quietId = 0
  let quietWaiter: { id: number; resolve(quiet: boolean): void } | null = null
  /**
   * Activity reports are numbered by the page that sends them: an older one never overrides a newer one. The number counts
   * only within its page, so a last message from a page being reloaded cannot silence the page that replaces it.
   */
  let activitySeq = 0
  let activityPage: unknown
  /** Pages that a newer one has taken over from: nothing they send counts again (kept short, oldest first). */
  const retiredPages: unknown[] = []
  const updates = new BoxUpdateAgent({
    platform, idle, appVersion: options.appVersion, userDataDir: options.userDataDir,
    audioSnapshot: options.audioSnapshot, syncPhase: options.syncPhase,
    // A list that is not a list is not an empty one.
    pairingPending: () => { const pending: unknown = phone.state().pending; return !Array.isArray(pending) || pending.length > 0 },
    localBusy: () => storage.removing(), log: options.log,
    push: (state) => { if (attached && !attached.isDestroyed()) attached.send('box:update-agent-state', state) },
    confirmQuiet: (notice) => new Promise<boolean>((resolve) => {
      // No screen, no answer: the agent's own bound turns silence into "not confirmed".
      if (!attached || attached.isDestroyed()) return
      const id = ++quietId
      quietWaiter = { id, resolve }
      attached.send('box:update-quiet-check', id, notice)
    })
  })
  effectiveSession = () => updates.effectiveSession()
  let disposed = false
  const normalizeUrl = (raw: string): string | null => {
    try {
      const url = new URL(raw)
      url.hash = ''
      return url.toString()
    } catch {
      return null
    }
  }
  const expectedRendererUrl = normalizeUrl(options.rendererURL)
  let meterSubscription = '', meterSequence = 0, meterVersion = 0
  let stopMeter: (() => void) | undefined
  let meterAck: { sequence: number; resolve(): void } | undefined
  const clearMeter = (): void => {
    ++meterVersion; meterSubscription = ''; stopMeter?.(); stopMeter = undefined
    meterAck?.resolve(); meterAck = undefined
  }
  const clearSender = (): void => { clearMeter(); controller.setCommandSender(null); quietWaiter = null; updates.rendererGone() }
  const enableSender = (sender: WebContents): void => {
    controller.setCommandSender((envelope) => {
      if (attached === sender && !sender.isDestroyed()) {
        // A phone command is a person using the Box: it resets idle time like a remote key.
        updates.input()
        sender.send('box:controller-command', envelope)
      }
    })
  }
  const attachRenderer = (sender: WebContents): void => {
    if (disposed) return
    attached = sender
    clearSender()
    sender.once('destroyed', () => {
      if (attached !== sender) return
      attached = null
      clearSender()
    })
    sender.on('render-process-gone', () => {
      if (attached === sender) clearSender()
    })
    sender.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => {
      if (attached === sender && isMainFrame) clearSender()
    })
  }
  const trust = (event: IpcMainInvokeEvent): boolean => {
    try {
      const sender = event.sender
      const frame = event.senderFrame
      return attached === sender && !sender.isDestroyed() && frame !== null && frame === sender.mainFrame &&
        expectedRendererUrl !== null && normalizeUrl(frame.url) === expectedRendererUrl
    } catch {
      return false
    }
  }
  const retainedResult = async <T>(operation: () => Promise<T>): Promise<BoxResult<T>> => {
    try { return { ok: true, value: await operation() } }
    catch (error) { return failure(error instanceof Error ? error.message.slice(0, 2000) : 'Audio state is uncertain. Refresh before retrying.', 'audio-state') }
  }
  const routes: Record<string, Handler> = {
    'box:retained-playback-snapshot': async () => options.retainedPlaybackSnapshot
      ? retainedResult(options.retainedPlaybackSnapshot) : failure('Independent audio is not configured.', 'unavailable'),
    'box:retained-playback-stop': async (_event, [expected]) => {
      if (!options.stopRetainedPlayback) return failure('Independent audio is not configured.', 'unavailable')
      if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).some(key => !['epoch', 'generation'].includes(key))) return failure('Invalid retained song identity.', 'invalid-command')
      const value = expected as { epoch: string; generation: string }
      if (typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128 || typeof value.generation !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.generation)) return failure('Invalid retained song identity.', 'invalid-command')
      return retainedResult(() => options.stopRetainedPlayback!(value))
    },
    'box:retained-playback-restore': async (_event, [expected]) => {
      if (!options.restoreRetainedPlayback) return failure('Independent audio is not configured.', 'unavailable')
      if (!expected || typeof expected !== 'object' || Array.isArray(expected) || Object.keys(expected).some(key => !['epoch', 'generation'].includes(key))) return failure('Invalid retained song identity.', 'invalid-command')
      const value = expected as { epoch: string; generation: string }
      if (typeof value.epoch !== 'string' || !value.epoch || value.epoch.length > 128 || typeof value.generation !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.generation)) return failure('Invalid retained song identity.', 'invalid-command')
      return retainedResult(() => options.restoreRetainedPlayback!(value))
    },
    'box:microphones': () => options.microphones ? retainedResult(() => options.microphones!.snapshot()) : failure('Microphone analysis unavailable.', 'unavailable'),
    'box:microphone-levels-subscribe': async (event, [key]) => {
      if (typeof key !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(key)) return failure('Invalid meter subscription.', 'invalid-command')
      if (!options.microphones?.subscribeLevels) return failure('Unknown Box audio command', 'unavailable')
      clearMeter(); meterSubscription = key
      const version = meterVersion
      const sender = event.sender
      try {
        const stop = await options.microphones.subscribeLevels(value => {
          if (meterVersion !== version || meterSubscription !== key || attached !== sender || sender.isDestroyed()) return Promise.resolve()
          return new Promise<void>(resolve => {
            const sequence = ++meterSequence
            meterAck = { sequence, resolve }
            sender.send('box:microphone-levels-push', value, key, sequence)
          })
        })
        if (meterVersion !== version || meterSubscription !== key) stop(); else stopMeter = stop
        return { ok: true, value: null }
      } catch (error) { if (meterVersion === version && meterSubscription === key) clearMeter(); return failure(String(error), 'unavailable') }
    },
    'box:microphone-levels-unsubscribe': (_event, [key]) => {
      if (key === meterSubscription) clearMeter()
      return { ok: true, value: null }
    },
    'box:microphone-levels-ack': (_event, [key, sequence]) => {
      if (meterAck && key === meterSubscription && sequence === meterAck.sequence) { meterAck.resolve(); meterAck = undefined }
      return { ok: true, value: null }
    },
    'box:microphone-levels': () => options.microphones ? retainedResult(() => options.microphones!.levels()) : failure('Microphone analysis unavailable.', 'unavailable'),
    'box:microphone-selection-set': (_event, [edit]) => options.microphones ? retainedResult(() => options.microphones!.setSelection(edit as BoxMicrophoneSelectionEdit)) : failure('Microphone analysis unavailable.', 'unavailable'),
    'box:routing-snapshot': () => routing.snapshot(),
    'box:routing-edit': (_event, [value]) => routing.edit(value),
    'box:state-get': () => state.getState(),
    'box:preferences-set': (_event, [value]) => state.setPreferences(value as Partial<BoxPreferences>),
    'box:queue-save': (_event, [value]) => state.saveQueue(value as BoxQueueRef[]),
    'box:platform-snapshot': (_event, [value]) => updates.snapshot(Boolean((value as { background?: unknown } | null | undefined)?.background === true)),
    'box:platform-command': (_event, [value]) => updates.command(value),
    'box:update-ready': (_event, [surface]) => surface === 'catalog' || surface === 'setup'
      ? updates.ready(surface) : failure('Invalid first screen.', 'invalid-input'),
    'box:update-alive': () => updates.alive(),
    'box:update-state': () => ({ ok: true, value: updates.state() }),
    // Only a primitive string, compared exactly: an array, an object with a toString or a wrong-case name is no action at all.
    // The version, when given, is the one the pressed notice showed.
    'box:update-notice-action': (_event, [action, version]) => typeof action === 'string' && NOTICE_ACTIONS.includes(action) &&
      (version === undefined || (typeof version === 'string' && version !== '' && version.length <= 128))
      ? updates.noticeAction(action as BoxUpdateNoticeAction, version) : failure('Invalid notice action.', 'invalid-input'),
    'box:storage-snapshot': () => storage.snapshot(),
    'box:cache-remove': (_event, [value]) => storage.removeCachedProject(value as string),
    'box:capture-tap': (_event, [request]) => options.captureTap
      ? retainedResult(() => options.captureTap!(captureTapRequest(request)))
      : failure('Independent audio diagnostics are unavailable.', 'unavailable'),
    'box:diagnostics': async () => {
      const inventories = await Promise.allSettled([
        Promise.resolve().then(options.audioInputs), Promise.resolve().then(options.audioHost),
        Promise.resolve().then(() => options.audioDiagnostics?.())
      ])
      const [inputs, host, diagnostics] = inventories.map(result => result.status === 'fulfilled' ? result.value
        : { ok: false, error: 'Audio service is unavailable.' })
      return {
        ok: true,
        value: {
          appVersion: options.appVersion,
          platform: process.platform,
          arch: process.arch,
          audio: { inputs, host, diagnostics },
          cec: options.cecStatus?.()
        }
      }
    },
    'box:phone-start': () => phone.start(),
    'box:phone-state': () => ({ ok: true, value: phone.state() }),
    'box:phone-approve': (_event, [value]) => phone.approve(value as string),
    'box:phone-deny': (_event, [value]) => phone.deny(value as string),
    'box:phone-revoke': (_event, [value]) => phone.revoke(value as string),
    'box:phone-stop': () => phone.stop(),
    'box:controller-publish': (event, [value]) => {
      const result = controller.publish(value)
      if (result.ok) enableSender(event.sender)
      return result
    },
    'box:controller-respond': (_event, [id, result]) => controller.respond(id, result),
    'box:controller-active': (_event, [id]) => ({
      ok: true,
      value: typeof id === 'string' ? controller.isCommandActive(id) : false
    })
  }
  const sends: Record<string, (event: IpcMainEvent, args: unknown[]) => void> = {
    'box:report-input': (_event, [source]) => updates.input(source === 'notice'),
    'box:report-activity': (_event, [value, seq, page]) => {
      if (typeof seq === 'number' && Number.isSafeInteger(seq)) {
        if (retiredPages.includes(page)) return
        if (page === activityPage && seq <= activitySeq) return
        // A replacement has started to report: the page it replaced is over, whatever it still has on its way.
        if (page !== activityPage && activityPage !== undefined) retiredPages.push(activityPage)
        if (retiredPages.length > 16) retiredPages.shift()
        activityPage = page
        activitySeq = seq
      }
      const context = activityContext(value)
      // A malformed report is no report: whatever calm one came before no longer describes the screen.
      if (context) updates.context(context)
      else updates.invalidContext()
    },
    'box:update-watch': (_event, [value]) => updates.watch(value === true),
    'box:update-notice-shown': (_event, [id]) => { if (typeof id === 'number') updates.noticeShown(id) },
    'box:update-quiet-answer': (_event, [id, quiet]) => {
      if (!quietWaiter || quietWaiter.id !== id || typeof quiet !== 'boolean') return
      quietWaiter.resolve(quiet)
      quietWaiter = null
    }
  }
  for (const [channel, handler] of Object.entries(sends)) {
    ipcMain.on(channel, (event, ...args) => {
      if (disposed || !trust(event as unknown as IpcMainInvokeEvent)) return
      try { handler(event, args) } catch { /* a malformed report changes nothing */ }
    })
  }
  for (const [channel, handler] of Object.entries(routes)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (disposed || !trust(event)) return failure('Box IPC is unavailable for this renderer.', 'unauthorized')
      try {
        return await handler(event, args)
      } catch {
        return failure('The Box operation failed.', 'operation-failed')
      }
    })
  }
  updates.start()
  return {
    controller,
    updates,
    idle,
    state,
    storage,
    platform,
    phone,
    attachRenderer,
    dispose: async (): Promise<void> => {
      if (disposed) return
      disposed = true
      for (const channel of Object.keys(routes)) ipcMain.removeHandler(channel)
      for (const channel of Object.keys(sends)) ipcMain.removeAllListeners(channel)
      // Side by side: a phone server that will not close must not keep a choice from reaching the disk or the host.
      const drained = updates.dispose()
      clearSender()
      await Promise.allSettled([drained, phone.stop()])
      controller.dispose()
    }
  }
}
