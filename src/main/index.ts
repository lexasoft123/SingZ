import { app, BrowserWindow, dialog, ipcMain, Menu, powerMonitor, shell, type MenuItemConstructorOptions, type WebContents } from 'electron'
import { loadWindowState, trackWindowState } from './window-state'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { canonicalFilePath, nativeFilePath, FilePathError } from './file-path'
import { pathToFileURL } from 'node:url'
import type {
  CaptureStartConfig,
  DesktopPlaybackLaneMeasureRequest,
  DesktopPlaybackLaneMeasureResult,
  DesktopPlaybackPrepareConfig,
  DesktopPlaybackResult,
  LyricsProgress,
  SeparationProgress
} from '../shared/types'
import { searchCandidates } from './lrclib'
import { preciseCapable } from './align-mms'
import { sanitizeLines, Transcriber } from './lyrics'
import { ModelManager } from './models'
import {
  deleteProject,
  getStorage,
  importProject,
  listProjects,
  migrateProjects,
  migrateProjectToV2,
  projectsRoot,
  readProjectGraph,
  renameProject,
  saveProject,
  saveProjectWaveforms,
  saveProjectSongVolume,
  setProjectsRoot,
  writeProjectGraph
} from './projects'
import { gdriveProjects, gdriveDownload, gdriveCancelDownload, gdriveDeviceConfigured, gdriveBrowserConfigured, gdriveSignInMode, gdriveDeviceStart, gdriveDeviceStatus, gdriveDeviceCancel, gdriveConfigured, gdriveSignedIn, gdriveSignIn, gdriveSignOut, gdriveSync, gdriveCancelSync } from './gdrive'
import { flushSettingsBackupSync, readSettings, settingsShutdown, writeSettings } from './settings'
import { registerLocale } from './locale'
import { registerTorrent, shutdownTorrent } from './torrent'
import { registerWhatsNew } from './whats-new'
import { loadTrainingProgress, recordTrainingCompletion, saveTrainingPreferences } from './training-progress'
import { hashFile, writeInputWav } from './separation'
import type { ModelsProgress, ProjectSettings } from '../shared/types'
import { allowRoot, isAllowed, stemsRoot } from './media'
import { t } from '../shared/i18n'
import { registerSource, registerTrack } from './source'
import { attachRendererLogs, log, logEntries, logSessions, readLogSession, saveLog, startSessionLog } from './log'
import { clearDirty, flushDirty, dirtyDirs, dirtySeq, dirtyState, isDirty, markProjectDirty, onDirty } from './sync-dirty'
import { syncLog } from './sync-log'
import { SyncScheduler } from './sync-scheduler'
import { logHardwareInfo, readGpuOnce } from './hwinfo'
import { glassVerdict } from './glass'
import { installUpdate, startUpdater, updateState } from './updater'
import { registerNativeHandover } from './native-handover'
import { nativeOfferEnabled } from '../shared/native-handover'
import {
  cleanupObsoleteModels,
  dmlFlagPath,
  modelsDir,
  packDir,
  qwenInstalled,
  restoreInterruptedPackSwap,
  trtrtxFlagPath,
  whisperModelOnDisk
} from './models'
import { Separator } from './separation'
import { registerVocalSeparation, vocalSeparator } from './vocal-separation'
import { registerAnalyze } from './analyze'
import { registerStemExport } from './stem-export'
import { registerDesktopAudioInput, stopDesktopAudioInput } from './audio-input'
import { askMicrophoneAccess } from './mic-access'
import { cancelBeatsMl, registerBeatsIpc } from './beats-ml'
import { boxKioskRequested, desktopUpdaterEnabled, developmentRendererUrl, requestedRendererSurface } from './launch-surface'
import { shouldDeferBoxApplicationQuit } from './box-close-policy'
import { BoxQuitCoordinator, fromOwnMainFrame, settleWithin } from './box-quit-coordinator'
import { registerBoxIpc } from './box/ipc'
import { MicrophoneAnalysisSupervisor, disposeWithin } from './box-audio/microphones'
import { MicrophoneSelectionStore } from './box-audio/microphone-store'
import { randomUUID } from 'node:crypto'
import { BoxCecService, boxCecEnabled } from './box/cec'
import { boxCaptureTap, boxAudioDiagnostics, boxMicrophones, boxRoutingRequest, boxRoutingReconcile, boxPrepareRetainedPlayback, boxRetainedPlaybackSnapshot, boxStopRetainedPlayback } from './audio-process'
import { checkCaptureAddonProvenance, failedPlayback, playbackCodecSupportsPath } from './capture'
import { enforceAddonStartupGate } from './addon-startup-gate'
import { createRemoteCaptureOwner, remoteCaptureBinding } from './audio-process'
import { AudioBufferSettingsController } from './audio-buffer-settings'
import { audioBufferPreferences, type AudioBufferStatus } from '../shared/audio-buffer'
import { describeLaneMeasureBatch, LaneMeasureCache, parseDesktopPlaybackLaneConfigs } from './lane-measure-cache'
import { registerVoiceTakes } from './voice-takes-ipc'
import { registerVoiceMonitor } from './voice-monitor-ipc'
import type { VoiceMonitorStore } from './voice-monitor'

// Test hook: fake microphone input so E2E drivers can exercise pitch matching.
if (process.env.SINGZ_FAKE_MIC) {
  app.commandLine.appendSwitch('use-fake-device-for-media-capture')
  app.commandLine.appendSwitch('use-fake-ui-for-media-capture')
}

// Test hook: automated runs are silent — Chromium mutes the audio device
// while the graph (analysers, sinkId, timing) behaves exactly as audible.
if (process.env.SINGZ_MUTE) {
  app.commandLine.appendSwitch('mute-audio')
}

const separator = new Separator()
const transcriber = new Transcriber()
const modelManager = new ModelManager()
const captureOwner = createRemoteCaptureOwner()
const laneMeasureCache = new LaneMeasureCache({
  cacheDir: join(app.getPath('userData'), 'lane-measure-cache-v1'),
  measure: request => captureOwner.measurePlaybackLanes(request),
  onBatch: batch => log('dsp', describeLaneMeasureBatch(batch))
})
let localBoxMicrophones: MicrophoneAnalysisSupervisor | undefined
let boxBackend: ReturnType<typeof registerBoxIpc> = null
let boxBackendDisposeStarted = false
let boxCec: BoxCecService | null = null
// Box close/quit handshake bookkeeping lives in a tested pure module. Windows
// are keyed by BrowserWindow, never webContents: a destroyed window's
// webContents getter throws, and the fallback timers can outlive the window.
const boxQuit = new BoxQuitCoordinator<BrowserWindow>({
  isDestroyed: win => win.isDestroyed(),
  requestRendererClose: win => win.webContents.send('box:close-request'),
  closeWindow: win => win.close(),
  resumeQuit: () => app.quit(),
  warn: message => log('app', message, 'warn')
})

/** Every window hears about Drive: progress while a sync runs, and the state
 *  the badges read. One helper, because three copies of this loop drifted. */
function sendGdrive(channel: 'gdrive:progress' | 'gdrive:state', payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

/**
 * The one thing that decides when to push. Nothing else in the app calls
 * gdriveSync: triggers mark the library dirty (sync-dirty.ts) and this
 * coalesces, retries and reports.
 */
const scheduler = new SyncScheduler({
  run: (onProgress) => gdriveSync({ onProgress, dirtyDirs: dirtyDirs() }),
  enabled: () => gdriveConfigured() && gdriveSignedIn(),
  dirty: {
    seq: dirtySeq,
    isDirty,
    count: () => (dirtyState().allSeq > 0 ? -1 : dirtyDirs().length),
    clear: clearDirty,
    remark: (dirs) => {
      for (const dir of dirs) markProjectDirty(dir, 'outside the library root')
    }
  },
  lastSync: () => readSettings().gdriveLastSync ?? null,
  now: () => Date.now(),
  // unref: a pending push must never be the reason the app stays alive
  timer: (ms, fn) => {
    const t = setTimeout(fn, ms)
    t.unref?.()
    return () => clearTimeout(t)
  },
  onStatus: (s) => {
    if (s.phase === 'retrying') {
      syncLog('run', `retrying in ${Math.max(1, Math.round(((s.runAt ?? 0) - Date.now()) / 1000))}s — ${s.lastError}`)
    }
    if (s.phase === 'blocked') syncLog('error', `waiting for you: ${s.lastError}`)
    sendGdrive('gdrive:state', s)
  },
  onProgress: (msg, frac) => sendGdrive('gdrive:progress', { msg, frac }),
  debounceMs: process.env.SINGZ_SYNC_DEBOUNCE_MS ? Number(process.env.SINGZ_SYNC_DEBOUNCE_MS) : undefined
})

// a mark from anywhere (a save, the aligner, an import) wakes it.
// SINGZ_NO_SYNC gates this wiring too, not just scheduler.start() below.
// Before the gate this registration was unconditional, so a driver's
// Check & align (writeCache -> markFileDirty) WOULD HAVE pushed the result
// to the singer's real Drive four seconds later with the launch-sync gate
// green — found by code trace during the Zeit forensics (that particular
// push turned out to be the singer's own click in their real app, no gate
// set at all; no gate-green leak was ever observed), and verified closed by
// an align-app-e2e run on the signed-in machine that appended zero
// sync-log rows. This is also what makes SINGZ_NO_LAUNCH_SYNC genuinely
// the narrower opt-out the docs call it, instead of an alias.
if (!process.env.SINGZ_NO_SYNC) onDirty(() => scheduler.notifyDirty())

function createWindow(): void {
  const surface = requestedRendererSurface(process.argv)
  const st = loadWindowState({ width: 1240, height: 820 })
  // Cage needs a mapped Wayland surface before the first frame. Waiting for
  // ready-to-show with an initially hidden window can leave startup blank.
  // Preserve the explicit hidden-window contract used by automated drivers.
  const showOnWayland = process.platform === 'linux'
    && Boolean(process.env.WAYLAND_DISPLAY) && !process.env.SINGZ_E2E_HIDDEN
  const kiosk = boxKioskRequested(surface, {
    developmentUrl: process.env['ELECTRON_RENDERER_URL'],
    hiddenTest: Boolean(process.env.SINGZ_E2E_HIDDEN),
    windowed: process.env.SINGZ_BOX_WINDOWED === '1'
  })
  const win = new BrowserWindow({
    width: surface === 'box' ? 1600 : st.width,
    height: surface === 'box' ? 900 : st.height,
    ...(surface === 'desktop' && st.x !== undefined && st.y !== undefined ? { x: st.x, y: st.y } : {}),
    minWidth: surface === 'box' ? 640 : 940,
    minHeight: surface === 'box' ? 360 : 600,
    show: showOnWayland,
    ...(surface === 'box'
      ? {
          frame: false,
          autoHideMenuBar: true,
          fullscreen: kiosk,
          kiosk,
          backgroundColor: '#12100d'
        }
      : process.platform === 'darwin'
        ? {
            backgroundColor: '#12100d',
            titleBarStyle: 'hiddenInset' as const,
            trafficLightPosition: { x: 18, y: 17 }
          }
        : process.platform === 'win32'
          ? {
              // Fully frameless + transparent so the renderer can draw rounded
              // corners (Windows 10 never rounds native frames). Window buttons
              // are ours, wired over IPC.
              frame: false,
              transparent: true,
              backgroundColor: '#00000000'
            }
          : { backgroundColor: '#12100d' }),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.mjs'),
      sandbox: false,
      // E2E/measurement runs: the window is NEVER SHOWN (see ready-to-show),
      // and a hidden window's timers and rAF are throttled to ~1 Hz unless
      // throttling is off — which would stall every waitForFunction a driver
      // hangs on. Only this env pays the always-on-timers cost.
      ...(process.env.SINGZ_E2E_HIDDEN ? { backgroundThrottling: false } : {})
    }
  })

  attachRendererLogs(win.webContents)
  boxBackend?.attachRenderer(win.webContents)
  if (surface === 'box' && boxCec) {
    let loaded = false
    const cec = boxCec
    cec.attach({
      ready: () => loaded && !win.isDestroyed() && win.isFocused() && !boxQuit.isClosing(win),
      send: input => { if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.sendInputEvent(input) }
    })
    win.webContents.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
      if (mainFrame) { loaded = false; cec.releaseKeys() }
    })
    win.webContents.on('did-finish-load', () => { loaded = true })
    win.webContents.on('render-process-gone', () => { loaded = false; cec.releaseKeys() })
    win.on('blur', () => cec.releaseKeys())
    win.once('closed', () => cec.detach())
  }
  if (surface === 'desktop') trackWindowState(win)
  if (surface === 'box') {
    win.on('close', (event) => {
      if (!boxQuit.interceptClose(win)) return
      event.preventDefault()
      boxCec?.releaseKeys()
    })
    win.once('closed', () => boxQuit.windowClosed(win))
  }
  win.on('maximize', () => win.webContents.send('win:maximized', true))
  win.on('unmaximize', () => win.webContents.send('win:maximized', false))
  win.on('ready-to-show', () => {
    // The launch's one GPU read (hwinfo.ts) waits until the window has been
    // on screen for a moment: it collects driver information on the GPU
    // thread that also presents, and `ready-to-show` is only the first
    // non-empty LAYOUT — nothing is rastered or presented yet, and the show()
    // and maximize() below still have their first frames to put up.
    const readGpuSoon = (): void => {
      setTimeout(readGpuOnce, 1000)
    }
    // Drivers run while the singer works in something else. showInactive was
    // tried first and is NOT enough: it races the driver's patch, and even
    // when it wins it still puts a window OVER the singer's work, only
    // without focus. Under SINGZ_E2E_HIDDEN the window simply never appears —
    // deterministic, no race, nothing to cover anything (throttling is
    // disabled above so the app runs at full rate regardless). A hidden window
    // still needs its glass verdict, so its read starts from here.
    if (process.env.SINGZ_E2E_HIDDEN) {
      readGpuSoon()
      return
    }
    if (surface === 'desktop' && st.maximized) win.maximize()
    if (win.isVisible()) readGpuSoon()
    else {
      win.once('show', readGpuSoon)
      win.show()
    }
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })
  // Electron ships no context menu of its own, so a right-click anywhere in
  // the app did nothing. Nothing is offered over bare chrome: the app is
  // `user-select: none` everywhere but the log, and a menu of greyed-out
  // items is worse than none.
  win.webContents.on('context-menu', (_event, params) => {
    const items: MenuItemConstructorOptions[] = params.isEditable
      ? [
          { role: 'cut', enabled: params.editFlags.canCut },
          { role: 'copy', enabled: params.editFlags.canCopy },
          { role: 'paste', enabled: params.editFlags.canPaste }
        ]
      : params.selectionText.trim()
        ? [{ role: 'copy' }]
        : []
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(developmentRendererUrl(process.env['ELECTRON_RENDERER_URL'], surface))
  } else {
    void win.loadFile(join(import.meta.dirname, surface === 'box' ? '../renderer/box/box.html' : '../renderer/index.html'))
  }
}

function registerIpc(): void {
  registerStemExport()
  ipcMain.on('win:minimize', (e) => BrowserWindow.fromWebContents(e.sender)?.minimize())
  ipcMain.on('win:maximize-toggle', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender)
    if (!w) return
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
  })
  ipcMain.on('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close())
  ipcMain.on('box:close-ready', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || win.isDestroyed() || !fromOwnMainFrame(e, win.webContents)) return
    boxQuit.acknowledge(win)
  })
  ipcMain.handle('win:is-maximized', (e) => BrowserWindow.fromWebContents(e.sender)?.isMaximized() ?? false)
  ipcMain.handle('update:state', () => updateState())
  ipcMain.on('update:install', () => {
    if (desktopUpdaterEnabled(requestedRendererSurface(process.argv))) installUpdate()
  })

  ipcMain.handle('splitter:mode', async () => {
    try {
      // The trtrtx marker is the ladder's actual GPU gate now (DML is gone);
      // the dml marker lingers on old machines but decides nothing.
      const j = JSON.parse(await readFile(trtrtxFlagPath(), 'utf8')) as { reason?: string }
      return { mode: 'cpu', reason: j.reason }
    } catch {
      return { mode: 'auto' }
    }
  })
  ipcMain.handle('splitter:set-mode', async (_e, mode: string) => {
    try {
      if (mode === 'cpu') {
        const chosen = JSON.stringify(
          { at: new Date().toISOString(), reason: 'chosen in the model manager' },
          null,
          2
        )
        await writeFile(dmlFlagPath(), chosen, 'utf8')
        // CPU-only means no GPU engine at all — the trtrtx rung too.
        await writeFile(trtrtxFlagPath(), chosen, 'utf8')
        log('splitter', 'engine set to CPU only (model manager)')
      } else {
        await rm(dmlFlagPath(), { force: true })
        await rm(trtrtxFlagPath(), { force: true })
        log('splitter', 'GPU re-enabled (model manager)')
      }
      void separator.check(true)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  })

  ipcMain.handle('source:register', (_e, raw: string) => registerSource(String(raw)))

  ipcMain.handle('track:register', (_e, raw: string) => registerTrack(String(raw)))

  // Audio bytes travel over IPC (fetch() from a file:// page can't reach
  // custom protocols, so a URL-based approach breaks in production builds).
  ipcMain.handle('media:read', async (_e, raw: string): Promise<ArrayBuffer> => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) throw new Error('File is not registered.')
    const buf = await readFile(full)
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
  })

  ipcMain.handle('engine:check', (_e, force?: boolean) => separator.check(Boolean(force)))

  ipcMain.handle('separation:start', async (e, raw: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    const send = (p: SeparationProgress): void => {
      if (!e.sender.isDestroyed()) e.sender.send('separation:progress', p)
    }
    return separator.separate(full, send)
  })

  ipcMain.handle('separation:cancel', () => separator.cancel())
  registerVocalSeparation()

  // ML beat/downbeat analysis (Beat This! runner inside the splitter pack)
  registerBeatsIpc()
  registerAnalyze()
  registerDesktopAudioInput()
  let monitorTakeStore: ReturnType<typeof registerVoiceTakes> | undefined
  voiceMonitor = registerVoiceMonitor(undefined, undefined, async () => { await monitorTakeStore?.releaseMonitorInput() }, undefined,
    () => monitorTakeStore?.monitorInputCleanup() ?? (async () => undefined))
  monitorTakeStore = registerVoiceTakes(voiceMonitor)

  ipcMain.handle(
    'lyrics:get',
    async (e, raw: string, durationSec: number, allowDownload: boolean, prefer: string) => {
      const full = resolve(String(raw))
      if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
      const send = (p: LyricsProgress): void => {
        if (!e.sender.isDestroyed()) e.sender.send('lyrics:progress', p)
      }
      const res = await transcriber.resolve(
        full,
        Number(durationSec) || 0,
        Boolean(allowDownload),
        prefer === 'transcribe' || prefer === 'align' || prefer === 'precise' ? prefer : 'auto',
        send
      )
      // Aligning rewrites a project's lyrics.json outside the save flow —
      // push it so Drive-synced phones get the new timing without waiting
      // for the next manual save (md5-diffed: uploads just the one file).
      return res
    }
  )

  ipcMain.handle('lyrics:get-cached', async (_e, raw: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return transcriber.readCached(full)
  })

  ipcMain.handle('lyrics:align-caps', async () => ({ precise: await preciseCapable() }))

  ipcMain.handle(
    'lyrics:search',
    (_e, query: { artist?: string; title?: string; free?: string }, durationSec: number) =>
      searchCandidates(
        {
          artist: query?.artist ? String(query.artist) : undefined,
          title: query?.title ? String(query.title) : undefined,
          free: query?.free ? String(query.free) : undefined
        },
        Number(durationSec) || 0
      )
  )

  ipcMain.handle('lyrics:apply', (_e, raw: string, id: number, durationSec: number) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return transcriber.applyById(full, Number(id), Number(durationSec) || 0)
  })

  ipcMain.handle('lyrics:save-edited', (_e, raw: string, lines: unknown, credit?: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return transcriber.saveEdited(full, sanitizeLines(lines), credit ? String(credit) : undefined)
  })

  ipcMain.handle(
    'lyrics:align-draft',
    (e, raw: string, durationSec: number, lines: unknown, tier: string, allowDownload: boolean) => {
      const full = resolve(String(raw))
      if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
      const send = (p: LyricsProgress): void => {
        if (!e.sender.isDestroyed()) e.sender.send('lyrics:progress', p)
      }
      return transcriber.alignDraft(
        full,
        Number(durationSec) || 0,
        sanitizeLines(lines),
        tier === 'precise' ? 'precise' : 'align',
        Boolean(allowDownload),
        send
      )
    }
  )

  ipcMain.handle('lyrics:cancel', () => transcriber.cancel())

  ipcMain.handle('models:status', async () =>
    modelManager.status()
  )

  // Qwen3-ASR replaced whisper. A machine that transcribed lyrics before has
  // a whisper model and no Qwen: offer the new one ONCE, at launch, rather
  // than letting the singer find out halfway through a Transcribe. Everyone
  // else is asked the ordinary way, when a lyrics job needs the model.
  ipcMain.handle('models:qwen-offer', async () => {
    // Drivers run hidden, and a modal over the library is a red run on the
    // first machine with a whisper model — the Windows field laptop, likely.
    // SINGZ_QWEN_OFFER=1 is for the driver that tests the offer itself.
    if (process.env.SINGZ_E2E_HIDDEN === '1' && process.env.SINGZ_QWEN_OFFER !== '1') return false
    return !readSettings().qwenOfferDismissed && (await whisperModelOnDisk()) && !(await qwenInstalled())
  })
  ipcMain.handle('models:qwen-offer-dismiss', () => {
    writeSettings({ qwenOfferDismissed: true })
  })

  ipcMain.handle('models:download', async (e, ids?: string[]) => {
    const send = (p: ModelsProgress): void => {
      if (!e.sender.isDestroyed()) e.sender.send('models:progress', p)
    }
    const result = await modelManager.downloadModels(
      send,
      Array.isArray(ids) && ids.length > 0 ? (ids as ModelsProgress['id'][]) : undefined
    )
    if (result.ok) void separator.check(true) // pick up freshly downloaded engines/weights
    return result
  })

  ipcMain.handle('models:cancel', () => modelManager.cancel())

  ipcMain.handle(
    'separation:provide-input',
    async (_e, raw: string, ch0: Float32Array, ch1: Float32Array) => {
      const full = resolve(String(raw))
      if (!isAllowed(full)) return
      const outDir = join(stemsRoot(), await hashFile(full))
      await writeInputWav(outDir, ch0, ch1)
    }
  )

  ipcMain.handle('project:song-volume', async (_e, raw: string, gain: number) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return saveProjectSongVolume(full, gain)
  })

  ipcMain.handle('project:save', async (_e, raw: string, name: string, settings: ProjectSettings) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    const res = await saveProject(full, String(name), settings)
    // signed-in Drive users get their library pushed after every save
    // A quiet skip here cost a real debugging session: the save "worked" but
    // phones kept the old project — surface the signed-out state instead.
    if (res.ok && gdriveConfigured() && !gdriveSignedIn()) {
      return { ...res, driveSignedOut: true }
    }
    return res
  })

  // The seek bar's envelope, measured by the renderer from stems it has
  // already decoded, so a phone opening this song draws its bar without
  // decoding anything. Same allowlist as every other project write: the
  // renderer names a song path it was given, never an arbitrary one.
  ipcMain.handle(
    'project:waveforms',
    async (_e, raw: string, envelopes: Record<string, number[]>) => {
      const full = resolve(String(raw))
      if (!isAllowed(full)) {
        return { ok: false, code: 'not-project', error: t('main.error.fileNotRegistered') }
      }
      try {
        return await saveProjectWaveforms(dirname(full), envelopes ?? {})
      } catch (error) {
        // A waveform that cannot be written costs the phone one background
        // pass, not a wrong picture, and must never fail a save.
        return { ok: false, error: String((error as Error)?.message ?? error) }
      }
    }
  )

  ipcMain.handle('project:graph-read', async (_e, raw: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) {
      return { ok: false, code: 'not-project', error: t('main.error.fileNotRegistered') }
    }
    return readProjectGraph(full)
  })

  ipcMain.handle('project:graph-write', async (_e, raw: string, text: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) {
      return { ok: false, code: 'not-project', error: t('main.error.fileNotRegistered') }
    }
    return writeProjectGraph(full, String(text))
  })

  ipcMain.handle('training-progress:load', () => loadTrainingProgress())
  ipcMain.handle('training-preferences:save', (_e, raw: unknown) => saveTrainingPreferences(raw))
  ipcMain.on('training-preferences:save-sync', (event, raw: unknown) => { event.returnValue = saveTrainingPreferences(raw) })
  ipcMain.handle('training-completion:record', (_e, raw: unknown) => recordTrainingCompletion(raw))

  ipcMain.handle('gdrive:projects', () => gdriveProjects())
  ipcMain.handle('gdrive:download', (_event, id: unknown) => typeof id === 'string' ? gdriveDownload(id, (msg, frac) => sendGdrive('gdrive:progress', { msg, frac })) : { ok: false, error: 'Invalid Drive project' })
  ipcMain.handle('gdrive:cancel-download', () => gdriveCancelDownload())
  ipcMain.handle('gdrive:status', () => ({
    signInMode: gdriveSignInMode(),
    deviceSignInConfigured: gdriveDeviceConfigured(),
    browserSignInConfigured: gdriveBrowserConfigured(),
    configured: gdriveConfigured(),
    signedIn: gdriveConfigured() && gdriveSignedIn(),
    lastSync: readSettings().gdriveLastSync ?? null,
    sync: scheduler.status(),
    dirtyDirs: dirtyDirs()
  }))
  ipcMain.handle('gdrive:signin', async () => {
    const res = await gdriveSignIn()
    // the scheduler arms nothing while signed out; this is where a session that
    // started that way gets its launch reconcile and its sweep
    if (res.ok && !process.env.SINGZ_NO_SYNC) scheduler.start()
    return res
  })
  let deviceSignInOwner: { id: number; dispose: () => void } | null = null
  const releaseDeviceOwner = (): void => { deviceSignInOwner?.dispose(); deviceSignInOwner = null }
  ipcMain.handle('gdrive:device-start', async event => {
    if (deviceSignInOwner && deviceSignInOwner.id !== event.sender.id) return { ok: false, code: 'cancelled' }
    releaseDeviceOwner()
    const owner = event.sender
    const ownerId = owner.id
    const record = { id: ownerId, dispose: (): void => { owner.removeListener('destroyed', destroy) } }
    const destroy = (): void => {
      if (deviceSignInOwner === record) { gdriveDeviceCancel(); releaseDeviceOwner() }
    }
    deviceSignInOwner = record
    owner.once('destroyed', destroy)
    try {
      const result = await gdriveDeviceStart()
      if (!result.ok && deviceSignInOwner === record) releaseDeviceOwner()
      return result
    } catch {
      if (deviceSignInOwner === record) { gdriveDeviceCancel(); releaseDeviceOwner() }
      return { ok: false, code: 'network' }
    }
  })
  ipcMain.handle('gdrive:device-status', (event, id: unknown) => {
    if (deviceSignInOwner?.id !== event.sender.id || typeof id !== 'string') return { phase: 'error', code: 'unknown-session' }
    const state = gdriveDeviceStatus(id)
    if (state.phase === 'complete' && !process.env.SINGZ_NO_SYNC) scheduler.start()
    return state
  })
  ipcMain.handle('gdrive:device-cancel', (event, id?: unknown) => {
    if (deviceSignInOwner?.id !== event.sender.id || (id !== undefined && typeof id !== 'string')) return { ok: false }
    const complete = typeof id === 'string' && gdriveDeviceStatus(id).phase === 'complete'
    const ok = gdriveDeviceCancel(typeof id === 'string' ? id : undefined)
    if (ok) releaseDeviceOwner()
    return { ok, complete: ok && complete }
  })
  ipcMain.handle('gdrive:signout', () => {
    return gdriveSignOut()
  })
  ipcMain.handle('gdrive:sync', () => scheduler.syncNow())
  ipcMain.handle('gdrive:cancel-sync', () => gdriveCancelSync())

  ipcMain.handle('projects:list', () => listProjects())

  ipcMain.handle('project:rename', async (_e, raw: string, newName: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return renameProject(full, String(newName))
  })

  ipcMain.handle('project:import', async (_e, raw: string, mode: string) => {
    const full = resolve(String(raw))
    if (!isAllowed(full)) return { ok: false, error: t('main.error.fileNotRegistered') }
    return importProject(full, mode === 'move' ? 'move' : 'copy')
  })

  // No isAllowed gate here, unlike its neighbours: those act on the song the
  // renderer has open, while this acts on any card in the catalog — including
  // projects this session never opened, which are in no allowlist. Being
  // inside the library root and holding a project.json is the gate, and
  // deleteProject checks both.
  ipcMain.handle('project:delete', async (_e, raw: string) => deleteProject(resolve(String(raw))))

  ipcMain.handle('project:upgrade', async (_e, raw: string) => {
    const dir = resolve(String(raw))
    if (!isAllowed(dir)) return { ok: false, error: t('main.error.folderNotRegistered') }
    return migrateProjectToV2(dir)
  })

  ipcMain.handle('projects:storage', () => getStorage())

  ipcMain.handle('projects:set-root', async (_e, raw: unknown) => {
    const res = await setProjectsRoot(typeof raw === 'string' && raw ? resolve(raw) : null)
    if (res.ok) allowRoot(res.root)
    return res
  })

  ipcMain.handle('projects:choose-root', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const picked = await dialog.showOpenDialog(win ?? BrowserWindow.getAllWindows()[0], {
      title: t('main.dialog.chooseProjectsRoot'),
      properties: ['openDirectory', 'createDirectory']
    })
    if (picked.canceled || picked.filePaths.length === 0) return { ok: false, cancelled: true }
    const res = await setProjectsRoot(picked.filePaths[0])
    if (res.ok) allowRoot(res.root)
    return res
  })

  registerLocale()
  registerTorrent()

  ipcMain.handle('app:version', () => (app.isPackaged ? app.getVersion() : 'dev'))

  // Asked at boot, answered once the launch's GPU read is judged — asking
  // never reads the GPU itself (glass.ts, hwinfo.ts).
  ipcMain.handle('gpu:glass', () => glassVerdict())

  ipcMain.handle('mic:ask', () => askMicrophoneAccess())

  ipcMain.handle('capture:devices', async () => {
    try {
      return await captureOwner.devices()
    } catch (error) {
      return { ok: false, devices: [], error: String(error) }
    }
  })
  const audioLifetimes = new WeakMap<WebContents, { epoch: number }>()
  const bindNativeAudioCleanup = (sender: WebContents): (() => boolean) => {
    let lifetime = audioLifetimes.get(sender)
    if (!lifetime) {
      lifetime = { epoch: 0 }
      audioLifetimes.set(sender, lifetime)
      const tracked = lifetime
      const rendererId = sender.id
      const detached = (): void => { ++tracked.epoch; captureOwner.rendererDetached(rendererId) }
      sender.on('render-process-gone', detached)
      sender.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
        if (isMainFrame && !inPlace) detached()
      })
      sender.once('destroyed', () => { ++tracked.epoch; captureOwner.rendererGone(rendererId) })
    }
    const epoch = lifetime.epoch
    return () => !sender.isDestroyed() && lifetime.epoch === epoch
  }
  ipcMain.handle(
    'capture:begin',
    async (e, config: CaptureStartConfig, generation: string) => {
      try {
        if (process.env.SINGZ_SURFACE === 'box') throw new Error('Microphone analysis is owned by the audio host')
        bindNativeAudioCleanup(e.sender)
        const result = await captureOwner.begin(e.sender.id, config, String(generation), (window) => {
          if (!e.sender.isDestroyed()) e.sender.send('capture:window', window)
        })
        return result
      } catch (error) {
        return {
          ok: false,
          state: 'error',
          error: String(error),
          sampleRate: 0,
          inputChannel: Number(config?.inputChannel) || 0,
          deviceUid: String(config?.deviceUid ?? ''),
          deviceLabel: '',
          deviceChannels: 0,
          sampleFormat: '',
          sharingMode: '',
          performanceMode: '',
          timestampSource: ''
        }
      }
    }
  )
  ipcMain.handle('capture:cancel', async (e, generation: string) => {
    try {
      if (process.env.SINGZ_SURFACE === 'box') throw new Error('Microphone analysis is owned by the audio host')
      return await captureOwner.cancel(e.sender.id, String(generation))
    } catch (error) {
      return { ok: false, error: String(error) }
    }
  })
  ipcMain.handle('capture:state', async () => {
    try {
      return await captureOwner.state()
    } catch (error) {
      return { state: 'error', ownershipGeneration: '', error: String(error) }
    }
  })
  ipcMain.handle('capture:stats', async () => {
    try {
      return await captureOwner.stats()
    } catch {
      return {
        deliveredBlocks: '0', deliveredFrames: '0', overruns: '0',
        deliveryWakeups: '0', droppedEvents: '0', overwrittenWindows: '0'
      }
    }
  })

  ipcMain.handle('audio-host:devices', (_event, provider: unknown) =>
    captureOwner.hostDevices(
      provider === 'coreaudio' || provider === 'wasapi' || provider === 'asio' || provider === 'alsa'
        ? provider
        : undefined
    ))
  const audioBuffers = new AudioBufferSettingsController({
    platform: process.env.SINGZ_SURFACE === 'box' ? 'box' : process.platform,
    read: () => readSettings().audioBufferFrames,
    save: audioBufferFrames => writeSettings({ audioBufferFrames }),
    inventory: () => captureOwner.hostDevices('coreaudio'),
    native: async preferences => {
      const method = remoteCaptureBinding().audioBufferSettings
      if (!method) throw new Error('Audio buffer settings are unavailable in this build')
      return preferences === undefined ? await method() : await method(preferences)
    }
  })
  ipcMain.handle('audio-host:buffer-settings', async (_event, change: unknown): Promise<AudioBufferStatus> => {
    try { return await audioBuffers.request(change) } catch (e) {
      return {
        ok: false, pending: false, error: e instanceof Error ? e.message : String(e),
        preferences: audioBufferPreferences(readSettings().audioBufferFrames),
        outputUid: '', requestedFrames: 0, obtainedFrames: 0, inputUid: '', inputRequestedFrames: 0, inputObtainedFrames: 0
      }
    }
  })
  ipcMain.handle('audio-host:microphone-mix-configure', async (event, config: unknown) => {
    bindNativeAudioCleanup(event.sender)
    const result = await captureOwner.configureMicrophoneMix(event.sender.id, config)
    return result
  })
  ipcMain.handle('audio-host:microphone-mix-stop', event => captureOwner.stopMicrophoneMix(event.sender.id))
  ipcMain.handle('audio-host:microphone-mix-status', () => captureOwner.microphoneMixStatus())

  ipcMain.handle('audio-host:playback-providers', () => captureOwner.playbackProviders())
  ipcMain.handle('audio-host:playback-capability', () => captureOwner.playbackCapability())
  ipcMain.handle(
    'audio-host:playback-prepare',
    async (event, rawConfig: unknown, rawLanes: unknown): Promise<DesktopPlaybackResult> => {
      if (!rawConfig || typeof rawConfig !== 'object' || !Array.isArray(rawLanes)) {
        log('dsp', 'graph refused · invalid-configuration · malformed prepare request', 'warn')
        return {
          ok: false,
          errorCode: 'invalid-configuration',
          error: t('main.error.playbackInvalidConfig'),
          generation: '0',
          state: 'unloaded',
          format: { sampleRate: 0, maximumFrames: 0, nominalBufferFrames: 0, inputChannels: 0, outputChannels: 0 },
          latency: { inputDeviceFrames: 0, outputDeviceFrames: 0, bufferFrames: 0, externalRouteFrames: 0 }
        }
      }
      const config = rawConfig as DesktopPlaybackPrepareConfig
      const lanes = parseDesktopPlaybackLaneConfigs(rawLanes)
      if (!lanes) {
        log(
          'dsp',
          `graph refused · invalid-configuration · a lane in a list of ${rawLanes.length} failed schema validation`,
          'warn'
        )
        return {
          ok: false,
          errorCode: 'invalid-configuration',
          error: t('main.error.playbackLaneSchema'),
          generation: '0',
          state: 'unloaded',
          format: { sampleRate: 0, maximumFrames: 0, nominalBufferFrames: 0, inputChannels: 0, outputChannels: 0 },
          latency: { inputDeviceFrames: 0, outputDeviceFrames: 0, bufferFrames: 0, externalRouteFrames: 0 }
        }
      }
      try { for (const lane of lanes) nativeFilePath(lane.path) } catch (error) {
        return failedPlayback(error instanceof Error ? error.message : String(error), error instanceof FilePathError && error.code === 'path-too-long' ? 'path-too-long' : 'invalid-configuration')
      }
      const authorized = lanes.map((lane) => ({ ...lane, path: canonicalFilePath(lane.path) }))
      const callerIsCurrent = bindNativeAudioCleanup(event.sender)
      const codecCapability = await captureOwner.playbackCapability()
      if (!callerIsCurrent())
        return failedPlayback('The audio window changed before playback could start.', 'invalid-generation')
      const unauthorized = authorized.find((lane) =>
        !isAllowed(lane.path) || !codecCapability.available ||
        !playbackCodecSupportsPath(codecCapability, lane.path))
      if (unauthorized) {
        // The owner never sees this one: an unauthorized or undecodable lane
        // is refused here, and the renderer falls back without a word.
        log(
          'dsp',
          `graph refused · unauthorized-path · ${unauthorized.id}` +
            (codecCapability.available ? '' : ' · no proven decoder runtime'),
          'warn'
        )
        return {
          ok: false,
          errorCode: 'unauthorized-path',
          error: t('main.error.playbackLaneUnauthorized'),
          generation: '0',
          state: 'unloaded',
          format: { sampleRate: 0, maximumFrames: 0, nominalBufferFrames: 0, inputChannels: 0, outputChannels: 0 },
          latency: { inputDeviceFrames: 0, outputDeviceFrames: 0, bufferFrames: 0, externalRouteFrames: 0 }
        }
      }
      const seeded = config.streamLanes === true
        ? await laneMeasureCache.seedPlaybackLanes(authorized)
        : authorized
      if (!callerIsCurrent())
        return failedPlayback('The audio window changed before playback could start.', 'invalid-generation')
      await voiceMonitor?.songChanged(JSON.stringify(authorized.map(lane => lane.path).sort()))
      if (!callerIsCurrent()) return failedPlayback('The audio window changed before playback could start.', 'invalid-generation')
      // Lifecycle is already bound and fenced across capability discovery and seed lookup.
      const persistentBox = process.env.SINGZ_SURFACE === 'box' && Boolean(process.env.SINGZ_BOX_AUDIO_SOCKET)
      const result = persistentBox
        ? await boxPrepareRetainedPlayback(event.sender.id, config, seeded, {
            libraryRoot: projectsRoot(), driveProjectsRoot: join(app.getPath('userData'), 'drive-projects')
          })
        : await captureOwner.preparePlayback(event.sender.id, config, seeded)
      // Both outcomes are logged by the owner, which is where the timing, the
      // seam and the negotiated format are known. Saying it twice here only
      // made the log harder to read.
      return result
    }
  )
  const playbackGeneration = (raw: unknown): string => typeof raw === 'string' ? raw : ''
  ipcMain.handle('audio-host:playback-open', (event, generation: unknown) =>
    captureOwner.openPlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-start', (event, generation: unknown) =>
    captureOwner.startPlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-pause', (event, generation: unknown) =>
    captureOwner.pausePlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-resume', (event, generation: unknown) =>
    captureOwner.resumePlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-stop', (event, generation: unknown) =>
    captureOwner.stopPlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-seek', (event, generation: unknown, frame: unknown) =>
    captureOwner.seekPlayback(
      event.sender.id,
      playbackGeneration(generation),
      typeof frame === 'number' ? frame : Number.NaN
    ))
  ipcMain.handle(
    'audio-host:playback-loop-set',
    (event, generation: unknown, startFrame: unknown, endFrame: unknown) =>
      captureOwner.setPlaybackLoop(
        event.sender.id,
        playbackGeneration(generation),
        typeof startFrame === 'number' ? startFrame : Number.NaN,
        typeof endFrame === 'number' ? endFrame : Number.NaN
      )
  )
  ipcMain.handle('audio-host:playback-loop-clear', (event, generation: unknown) =>
    captureOwner.clearPlaybackLoop(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle('audio-host:playback-reanchor', (event, generation: unknown) =>
    captureOwner.reanchorPlayback(event.sender.id, playbackGeneration(generation)))
  ipcMain.handle(
    'audio-host:playback-lane',
    (event, generation: unknown, id: unknown, gain: unknown, muted: unknown, solo: unknown) =>
      captureOwner.setPlaybackLane(
        event.sender.id,
        playbackGeneration(generation),
        typeof id === 'string' ? id : '',
        typeof gain === 'number' ? gain : Number.NaN,
        typeof muted === 'boolean' && muted,
        typeof solo === 'boolean' && solo
      )
  )
  ipcMain.handle('audio-host:playback-master', (event, generation: unknown, gain: unknown) =>
    captureOwner.setPlaybackMasterGain(
      event.sender.id,
      playbackGeneration(generation),
      typeof gain === 'number' ? gain : Number.NaN
    ))
  ipcMain.handle('audio-host:preview-click', async (_event, accent: unknown, gain: unknown): Promise<import('../shared/types').DesktopPreviewClickResult> => {
    if (typeof accent !== 'boolean' || typeof gain !== 'number' || !Number.isFinite(gain) || gain < 0 || gain > 4)
      return { ok: false, errorCode: 'invalid-configuration', error: 'Invalid preview click configuration' }
    try { return await remoteCaptureBinding().previewClick(accent, process.env.SINGZ_MUTE === '1' ? 0 : gain) }
    catch (error) { return { ok: false, errorCode: 'output-unavailable', error: String(error) } }
  })
  ipcMain.handle('audio-host:playback-status', () => captureOwner.playbackStatus())
  // The open's lane measure. Same gate as prepare — every path registered
  // and of a format the runtime reads — and the same silence on refusal: the
  // renderer decodes what was refused, and the owner logs why.
  ipcMain.handle(
    'audio-host:playback-measure',
    async (_event, raw: unknown): Promise<DesktopPlaybackLaneMeasureResult> => {
      const refused = (error: string): DesktopPlaybackLaneMeasureResult => {
        log('dsp', `lanes measured · refused · ${error}`, 'warn')
        return { ok: false, error, lanes: [] }
      }
      if (!raw || typeof raw !== 'object') return refused('malformed measure request')
      const request = raw as DesktopPlaybackLaneMeasureRequest
      const wholeNumber = (value: unknown, min: number, max: number): boolean =>
        typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
      if (
        !Array.isArray(request.lanes) || request.lanes.length < 1 || request.lanes.length > 16 ||
        !wholeNumber(request.peaksPerSecond, 1, 10000) ||
        !wholeNumber(request.minimumPeaks, 1, 1_000_000) ||
        !wholeNumber(request.maximumPeaks, request.minimumPeaks, 1_000_000) ||
        request.lanes.some((lane) =>
          !lane || typeof lane !== 'object' || typeof lane.id !== 'string' ||
          lane.id.length < 1 || Buffer.byteLength(lane.id, 'utf8') > 96 || lane.id.includes('\0') ||
          typeof lane.path !== 'string' || lane.path.length < 1 ||
          Buffer.byteLength(lane.path, 'utf8') > 131068 || lane.path.includes('\0'))
      ) {
        return refused('a measure request failed schema validation')
      }
      if (new Set(request.lanes.map(lane => lane.id)).size !== request.lanes.length) {
        return refused('a measure request has duplicate lane ids')
      }
      const lanes = request.lanes.map((lane) => ({ id: lane.id, path: canonicalFilePath(lane.path) }))
      const codecCapability = await captureOwner.playbackCapability()
      const unauthorized = lanes.find((lane) =>
        !isAllowed(lane.path) || !codecCapability.available ||
        !playbackCodecSupportsPath(codecCapability, lane.path))
      if (unauthorized) return refused(`unauthorized-path · ${unauthorized.id}`)
      return laneMeasureCache.measurePlaybackLanes({
        lanes,
        peaksPerSecond: request.peaksPerSecond,
        minimumPeaks: request.minimumPeaks,
        maximumPeaks: request.maximumPeaks
      })
    }
  )
  ipcMain.handle('audio-host:playback-unload', async (event, generation: unknown) => {
    // Logged by the owner, which also sees the unloads that come back ok
    // WITHOUT a cleanup receipt — the case worth a line.
    return captureOwner.unloadPlayback(event.sender.id, playbackGeneration(generation))
  })

  ipcMain.handle('stems:reveal', (_e, raw: string) => {
    const full = resolve(String(raw))
    if (isAllowed(full)) shell.showItemInFolder(full)
  })

  ipcMain.handle('open-external', (_e, raw: string) => {
    const url = new URL(String(raw))
    if (url.protocol === 'https:') void shell.openExternal(url.toString())
  })

  ipcMain.on('training:timing', (_event, line: unknown) => {
    if (typeof line === 'string') log('training', line.slice(0, 1000))
  })
  ipcMain.handle('log:all', () => logEntries())

  ipcMain.handle('log:save', (_e, path?: string, session?: string) =>
    saveLog(
      typeof path === 'string' && path ? path : undefined,
      typeof session === 'string' && session ? session : undefined
    )
  )

  ipcMain.handle('log:sessions', () => logSessions())

  ipcMain.handle('log:session', (_e, name: unknown) =>
    typeof name === 'string' ? readLogSession(name) : null
  )
}

app.whenReady().then(async () => {
  startSessionLog()
  log(
    'app',
    `SingZ ${app.isPackaged ? app.getVersion() : 'dev'} on ${process.platform}-${process.arch}` +
      ` — electron ${process.versions.electron}`
  )
  // Native playback is the only desktop path (ADR 0015): an addon built from
  // another checkout must stop startup, before any window or IPC exists.
  if (requestedRendererSurface(process.argv) === 'desktop' && !enforceAddonStartupGate({
    check: checkCaptureAddonProvenance,
    app,
    dialog,
    env: process.env,
    log: (message, level) => log('app', message, level),
    stderr: (message) => process.stderr.write(message),
    target: `${process.platform}-${process.arch}`
  })) return
  registerWhatsNew()
  log('app', `userData: ${app.getPath('userData')}`)
  log('app', `models: ${modelsDir()} · pack: ${packDir()}`)
  logHardwareInfo()
  const nativeOfferOn = nativeOfferEnabled(requestedRendererSurface(process.argv), process.env)
  registerNativeHandover(nativeOfferOn, (offer) => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('native-offer:state', offer)
    }
  })
  if (desktopUpdaterEnabled(requestedRendererSurface(process.argv))) {
    startUpdater((st) => {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send('update:state', st)
      }
    }, { nativeOffer: nativeOfferOn })
  }
  // macOS keeps its menu (⌘-shortcuts live there); elsewhere it's just noise
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)
  await migrateProjects()
  // Before anything asks whether a splitter is installed: a kill during a
  // pack update can leave the only good copy beside the slot it belongs in.
  await restoreInterruptedPackSwap()
  await cleanupObsoleteModels()
  allowRoot(stemsRoot())
  allowRoot(projectsRoot())
  registerIpc()
  boxCec = new BoxCecService({
    enabled: boxCecEnabled(process.platform, requestedRendererSurface(process.argv), process.env),
    helperPath: app.isPackaged ? join(process.resourcesPath, 'box-audio/cec-input.py')
      : join(app.getAppPath(), 'resources/linux/cec-input.py'),
    device: process.env.SINGZ_BOX_CEC_DEVICE
  })
  boxCec.start()
  if (process.env.SINGZ_SURFACE === 'box' && !process.env.SINGZ_BOX_AUDIO_SOCKET) {
    localBoxMicrophones = new MicrophoneAnalysisSupervisor({ epoch: randomUUID(), owner: captureOwner,
      store: new MicrophoneSelectionStore(app.getPath('userData')), authorize: askMicrophoneAccess })
    // Not awaited: the macOS permission prompt must not hold window creation.
    // snapshot()/setSelection() wait for startup themselves.
  }
  boxBackend = registerBoxIpc({
    microphones: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxMicrophones : localBoxMicrophones,
    userDataDir: app.getPath('userData'),
    log: message => log('box', message, 'warn'),
    appVersion: app.isPackaged ? app.getVersion() : 'dev',
    rendererURL: process.env.ELECTRON_RENDERER_URL
      ? developmentRendererUrl(process.env.ELECTRON_RENDERER_URL, 'box')
      : pathToFileURL(join(import.meta.dirname, '../renderer/box/box.html')).toString(),
    socketPath: process.env.SINGZ_BOX_PLATFORM_SOCKET,
    retainedPlaybackSnapshot: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxRetainedPlaybackSnapshot : undefined,
    stopRetainedPlayback: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxStopRetainedPlayback : undefined,
    restoreRetainedPlayback: process.env.SINGZ_BOX_AUDIO_SOCKET ? async (expected) => {
      const { restoreBoxRetainedPlayback } = await import('./box-audio/retained-recovery')
      const restored = await restoreBoxRetainedPlayback(expected, {
        libraryRoot: projectsRoot(),
        driveProjectsRoot: join(app.getPath('userData'), 'drive-projects'),
        snapshot: boxRetainedPlaybackSnapshot
      })
      allowRoot(restored.project.dir)
      return restored
    } : undefined,
    routingRequest: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxRoutingRequest : undefined,
    routingReconcile: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxRoutingReconcile : undefined,
    cecStatus: () => boxCec!.snapshot(),
    audioInputs: () => captureOwner.devices(),
    audioHost: () => captureOwner.hostDevices(),
    audioDiagnostics: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxAudioDiagnostics : undefined,
    captureTap: process.env.SINGZ_BOX_AUDIO_SOCKET ? boxCaptureTap : undefined
  })
  createWindow()

  // Signed-in libraries reconcile on launch, not only after saves: analysis
  // The scheduler owns every automatic push from here: the launch reconcile
  // (a sync killed mid-run self-heals next start), the debounce that turns a
  // song-open burst into one run, backoff when Drive is unreachable, and a
  // periodic sweep for anything no writer thought to mark.
  // SINGZ_NO_SYNC keeps E2E runs off a dev machine's real Drive entirely;
  // SINGZ_NO_LAUNCH_SYNC is the older, narrower opt-out.
  if (!process.env.SINGZ_NO_SYNC && !process.env.SINGZ_NO_LAUNCH_SYNC) scheduler.start()
  // Back from sleep: whatever backoff is armed was sized for a network that is
  // probably now fine, and waiting 30 minutes to find out is the wrong answer.
  powerMonitor.on('resume', () => scheduler.notifyWake())
  powerMonitor.on('shutdown', flushSettingsNow)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// the settings backup is written off-thread; make sure the last save reaches it
// will-quit is the last resort; the orderly path drains in before-quit below.
const flushSettingsNow = (): void => { flushDirty(true); flushSettingsBackupSync() }
app.on('will-quit', flushSettingsNow)
// Windows logout, restart and shutdown end the session without will-quit.
app.on('browser-window-created', (_event, win) => { win.on('session-end', flushSettingsNow) })
let settingsQuitStarted = false
let settingsQuitDrained = false

let voiceMonitor: VoiceMonitorStore | undefined
let audioQuitPending = false
let audioQuitComplete = false
app.on('before-quit', event => {
  void boxCec?.dispose()
  if (!settingsQuitDrained) {
    // Let the settings backup publisher finish its job and write the newest
    // generation before anything else shuts down; then quit again.
    event.preventDefault()
    if (!settingsQuitStarted) {
      settingsQuitStarted = true
      flushDirty(true)
      void settleWithin(settingsShutdown(), 3000, () => log('app', 'settings backup shutdown exceeded 3 seconds; quitting', 'warn')).finally(() => {
        settingsQuitDrained = true
        app.quit()
      })
    }
    return
  }
  if (audioQuitComplete) return
  if (shouldDeferBoxApplicationQuit(requestedRendererSurface(process.argv), boxQuit.cleanupFinished) &&
      boxQuit.beforeQuit(BrowserWindow.getAllWindows())) {
    event.preventDefault()
    return
  }
  if (boxBackend && !boxBackendDisposeStarted) {
    event.preventDefault()
    boxBackendDisposeStarted = true
    const backend = boxBackend
    // A hung phone server or controller cannot hold the appliance open.
    const disposal = backend.dispose().catch(error => log('app', `Box backend shutdown failed · ${String(error)}`, 'warn'))
    void settleWithin(disposal, 5000, () => log('app', 'Box backend shutdown exceeded 5 seconds; quitting', 'warn')).finally(() => {
      boxBackend = null
      app.quit()
    })
    return
  }
  event.preventDefault()
  if (audioQuitPending) return
  audioQuitPending = true
  shutdownTorrent()
  scheduler.stop()
  separator.cancel()
  vocalSeparator.cancel()
  transcriber.cancel()
  cancelBeatsMl()
  let finishing = false
  const finish = async (): Promise<void> => {
    if (finishing) return
    finishing = true
    try { await disposeWithin(localBoxMicrophones, 3000) } catch (error) { log('mic', `Microphone shutdown failed · ${String(error)}`, 'warn') }
    await disposeWithin(voiceMonitor, 2000)
    await captureOwner.stop()
    await boxCec?.dispose()
    audioQuitComplete = true
    app.quit()
  }
  // A dead driver cannot indefinitely prevent quitting. Normal shutdown first
  // finishes an active take and confirms private microphone cancellation.
  const deadline = setTimeout(() => void finish(), 5000)
  void stopDesktopAudioInput().then(result => {
    if (!result.ok) log('mic', `shutdown cleanup failed · ${result.error}`, 'warn')
  }, error => log('mic', `shutdown cleanup failed · ${String(error)}`, 'warn')).finally(() => {
    clearTimeout(deadline)
    void finish()
  })
})

app.on('window-all-closed', () => {
  separator.cancel()
  vocalSeparator.cancel()
  transcriber.cancel()
  cancelBeatsMl()
  if (process.platform !== 'darwin') app.quit()
})
