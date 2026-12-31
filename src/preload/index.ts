import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { boxAudioPersistentLifetime } from '../shared/box-audio'
import type { BoxAPI } from '../shared/box-contract'
import { VOICE_IPC, type VoiceMonitorAvailabilityRequest, type VoiceMonitorSetRequest, type VoiceMonitorGainRequest, type VoiceMonitorState } from '../shared/voice-take'
import type { VoiceTakeMoveRequest, VoiceTakeMoveResult, VoiceTakePeaksRequest, VoiceTakePeaksResult, VoiceArmRequest, VoiceArmResult, VoiceRecordSettingsChange, VoiceRecordStartRequest, VoiceTakeSummary, VoiceRecordStartResult, VoiceRecordStopResult, VoiceInputLevel } from '../shared/voice-take'
import type {
  GlassVerdict,
  LogEntry,
  LyricsProgress,
  ModelsProgress,
  SeparationProgress,
  SingzApi,
  SyncStatus
} from '../shared/types'

/** Numbers this page's activity reports, so main never lets an older one override a newer one. */
let activitySeq = 0
const activityPage = `${Date.now()}-${Math.random()}`
const box: BoxAPI = {
  ...(process.env.SINGZ_BOX_METER_TRACE === '1' ? { meterTraceEnabled: true as const } : {}),
  getState: () => ipcRenderer.invoke('box:state-get'),
  setPreferences: (preferences) => ipcRenderer.invoke('box:preferences-set', preferences),
  saveQueue: (queue) => ipcRenderer.invoke('box:queue-save', queue),
  platformSnapshot: (options) => ipcRenderer.invoke('box:platform-snapshot', options),
  reportInput: (source) => ipcRenderer.send('box:report-input', source === 'notice' ? 'notice' : undefined),
  reportActivity: (context) => ipcRenderer.send('box:report-activity', context, ++activitySeq, activityPage),
  reportReady: (surface) => ipcRenderer.invoke('box:update-ready', surface),
  reportAlive: () => ipcRenderer.invoke('box:update-alive'),
  updateWatch: (active) => ipcRenderer.send('box:update-watch', active),
  updateAgentState: () => ipcRenderer.invoke('box:update-state'),
  updateNoticeAction: (action, version) => ipcRenderer.invoke('box:update-notice-action', action, ...(version === undefined ? [] : [version])),
  noticeShown: (id) => ipcRenderer.send('box:update-notice-shown', id),
  onQuietCheck: (callback) => {
    const listener = (_event: IpcRendererEvent, request: number, notice: number): void => callback(request, notice)
    ipcRenderer.on('box:update-quiet-check', listener)
    return () => ipcRenderer.removeListener('box:update-quiet-check', listener)
  },
  answerQuietCheck: (request, quiet) => ipcRenderer.send('box:update-quiet-answer', request, quiet),
  onUpdateAgentState: (callback) => {
    const listener = (_event: IpcRendererEvent, state: import('../shared/box-contract').BoxUpdateAgentState): void => callback(state)
    ipcRenderer.on('box:update-agent-state', listener)
    return () => ipcRenderer.removeListener('box:update-agent-state', listener)
  },
  platformCommand: (command) => ipcRenderer.invoke('box:platform-command', command),
  storageSnapshot: () => ipcRenderer.invoke('box:storage-snapshot'),
  removeCachedProject: (dir) => ipcRenderer.invoke('box:cache-remove', dir),
  diagnostics: () => ipcRenderer.invoke('box:diagnostics'),
  captureTap: request => ipcRenderer.invoke('box:capture-tap', request),
  retainedPlaybackSnapshot: () => ipcRenderer.invoke('box:retained-playback-snapshot'),
  stopRetainedPlayback: expected => ipcRenderer.invoke('box:retained-playback-stop', expected),
  restoreRetainedPlayback: expected => ipcRenderer.invoke('box:retained-playback-restore', expected),
  microphones: () => ipcRenderer.invoke('box:microphones'),
  microphoneLevels: () => ipcRenderer.invoke('box:microphone-levels'),
  subscribeMicrophoneLevels: subscription => ipcRenderer.invoke('box:microphone-levels-subscribe', subscription),
  unsubscribeMicrophoneLevels: subscription => ipcRenderer.invoke('box:microphone-levels-unsubscribe', subscription),
  ackMicrophoneLevels: (subscription, sequence) => ipcRenderer.invoke('box:microphone-levels-ack', subscription, sequence),
  onMicrophoneLevels: callback => {
    const listener = (_event: IpcRendererEvent, value: import('../shared/box-audio').BoxMicrophoneLevels, subscription: string, sequence: number): void => callback(value, subscription, sequence)
    ipcRenderer.on('box:microphone-levels-push', listener)
    return () => ipcRenderer.removeListener('box:microphone-levels-push', listener)
  },
  setMicrophoneSelection: edit => ipcRenderer.invoke('box:microphone-selection-set', edit),
  routingSnapshot: () => ipcRenderer.invoke('box:routing-snapshot'),
  routingEdit: edit => ipcRenderer.invoke('box:routing-edit', edit),
  phoneStart: () => ipcRenderer.invoke('box:phone-start'),
  phoneState: () => ipcRenderer.invoke('box:phone-state'),
  phoneApprove: (requestId) => ipcRenderer.invoke('box:phone-approve', requestId),
  phoneDeny: (requestId) => ipcRenderer.invoke('box:phone-deny', requestId),
  phoneRevoke: (sessionId) => ipcRenderer.invoke('box:phone-revoke', sessionId),
  phoneStop: () => ipcRenderer.invoke('box:phone-stop'),
  publishControllerSnapshot: (snapshot) => ipcRenderer.invoke('box:controller-publish', snapshot),
  respondControllerCommand: (id, result) => ipcRenderer.invoke('box:controller-respond', id, result),
  isControllerCommandActive: (id) => ipcRenderer.invoke('box:controller-active', id),
  onControllerCommand: (callback) => {
    const listener = (_event: IpcRendererEvent, envelope: import('../shared/box-contract').BoxControllerEnvelope): void => callback(envelope)
    ipcRenderer.on('box:controller-command', listener)
    return () => ipcRenderer.removeListener('box:controller-command', listener)
  }
}

export type VoiceTakeApi = {
  conformTake(songId: string, takeId: string, options: import('../shared/voice-take').VoiceTakeConformOptions, requestId: string): Promise<import('../shared/voice-take').VoiceTakeConformResult>
  cancelConform(requestId: string): Promise<void>
  invalidateConformedTake(request: import('../shared/voice-take').VoiceTakeInvalidateRequest): Promise<void>
  arm(request: VoiceArmRequest): Promise<VoiceArmResult>
  disarm(): Promise<{ ok: boolean; error?: string }>
  recordStart(request: VoiceRecordStartRequest): Promise<VoiceRecordStartResult>
  recordStop(reason?: 'device-lost' | 'error'): Promise<VoiceRecordStopResult>
  recordSettings(change: VoiceRecordSettingsChange): Promise<{ ok: boolean; error?: string }>
  list(songId: string): Promise<VoiceTakeSummary[]>
  remove(songId: string, takeId: string): Promise<{ ok: boolean; error?: string }>
  peaks(request: VoiceTakePeaksRequest): Promise<VoiceTakePeaksResult>
  move(request: VoiceTakeMoveRequest): Promise<VoiceTakeMoveResult>
  level(): Promise<VoiceInputLevel>
  monitorAvailability(request: VoiceMonitorAvailabilityRequest): Promise<VoiceMonitorState>
  monitorSet(request: VoiceMonitorSetRequest): Promise<VoiceMonitorState>
  monitorGain(request: VoiceMonitorGainRequest): Promise<VoiceMonitorState>
  monitorState(): Promise<VoiceMonitorState>
}

const voiceTakes: VoiceTakeApi = {
  conformTake: (songId, takeId, options, requestId) => ipcRenderer.invoke(VOICE_IPC.conform, { ...options, songId, takeId, requestId }),
  cancelConform: requestId => ipcRenderer.invoke(VOICE_IPC.cancelConform, requestId),
  invalidateConformedTake: request => ipcRenderer.invoke(VOICE_IPC.invalidateConformed, request),
  arm: request => ipcRenderer.invoke('voice:arm', request),
  disarm: () => ipcRenderer.invoke('voice:disarm'),
  recordStart: request => ipcRenderer.invoke('voice:record-start', request),
  recordStop: reason => ipcRenderer.invoke('voice:record-stop', reason),
  recordSettings: change => ipcRenderer.invoke('voice:record-settings', change),
  list: songId => ipcRenderer.invoke('voice:list', songId),
  remove: (songId, takeId) => ipcRenderer.invoke('voice:remove', songId, takeId),
  peaks: request => ipcRenderer.invoke(VOICE_IPC.peaks, request),
  move: request => ipcRenderer.invoke(VOICE_IPC.move, request),
  level: () => ipcRenderer.invoke('voice:level'),
  monitorAvailability: request => ipcRenderer.invoke(VOICE_IPC.monitorAvailability, request),
  monitorSet: request => ipcRenderer.invoke(VOICE_IPC.monitorSet, request),
  monitorGain: request => ipcRenderer.invoke(VOICE_IPC.monitorGain, request),
  monitorState: () => ipcRenderer.invoke(VOICE_IPC.monitorState)
}

const api: SingzApi & { voiceTakes: VoiceTakeApi } = {
  boxAudioPersistent: boxAudioPersistentLifetime(process.env),
  box,
  voiceTakes,
  torrentRequest: request => ipcRenderer.invoke('torrent:request', request),
  pathForFile: (file) => webUtils.getPathForFile(file),

  getSplitterMode: () => ipcRenderer.invoke('splitter:mode'),
  setSplitterMode: (mode) => ipcRenderer.invoke('splitter:set-mode', mode),

  updateStateNow: () => ipcRenderer.invoke('update:state'),
  installUpdate: () => ipcRenderer.send('update:install'),
  onUpdateState: (cb) => {
    const listener = (_e: IpcRendererEvent, s: import('../shared/types').UpdateState): void => cb(s)
    ipcRenderer.on('update:state', listener)
    return () => {
      ipcRenderer.removeListener('update:state', listener)
    }
  },

  winMinimize: () => ipcRenderer.send('win:minimize'),
  winMaximizeToggle: () => ipcRenderer.send('win:maximize-toggle'),
  winClose: () => ipcRenderer.send('win:close'),
  winIsMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  onWinMaximized: (cb) => {
    const listener = (_e: IpcRendererEvent, v: boolean): void => cb(v)
    ipcRenderer.on('win:maximized', listener)
    return () => {
      ipcRenderer.removeListener('win:maximized', listener)
    }
  },
  onBoxCloseRequest: (cb) => {
    const listener = (): void => cb()
    ipcRenderer.on('box:close-request', listener)
    return () => {
      ipcRenderer.removeListener('box:close-request', listener)
    }
  },
  boxCloseReady: () => ipcRenderer.send('box:close-ready'),

  readAudio: (path) => ipcRenderer.invoke('media:read', path),
  beginStemExport: () => ipcRenderer.invoke('stems:export-begin'),
  writeStemExport: (token, name, format, sourcePath) => ipcRenderer.invoke('stems:export-write', token, name, format, sourcePath),
  endStemExport: (token) => ipcRenderer.invoke('stems:export-end', token),

  registerSource: (path) => ipcRenderer.invoke('source:register', path),

  registerTrack: (path) => ipcRenderer.invoke('track:register', path),

  checkEngine: (force) => ipcRenderer.invoke('engine:check', force),

  separate: (path) => ipcRenderer.invoke('separation:start', path),

  cancelSeparation: () => ipcRenderer.invoke('separation:cancel'),
  splitVocals: path => ipcRenderer.invoke('vocals:split', path),
  cancelVocalSplit: () => ipcRenderer.invoke('vocals:cancel'),
  onVocalSplitProgress: cb => {
    const listener = (_e: IpcRendererEvent, percent: number): void => cb(percent)
    ipcRenderer.on('vocals:progress', listener)
    return () => { ipcRenderer.removeListener('vocals:progress', listener) }
  },

  beatsMlAvailable: () => ipcRenderer.invoke('beats:mlAvailable'),
  melodyNativeAvailable: () => ipcRenderer.invoke('melody:available'),
  analyzeNative: (input) => ipcRenderer.invoke('analyze:run', input),
  analyzeProvideMl: (ml, aux, token) => ipcRenderer.invoke('analyze:ml', ml, aux, token),
  onAnalyzePart: (cb) => {
    const listener = (_e: IpcRendererEvent, part: unknown): void => cb(part as Parameters<typeof cb>[0])
    ipcRenderer.on('analyze:part', listener)
    return () => {
      ipcRenderer.removeListener('analyze:part', listener)
    }
  },
  cancelAnalyzeNative: () => ipcRenderer.invoke('melody:cancel'),
  onMelodyNativeProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: number): void => cb(p)
    ipcRenderer.on('melody:progress', listener)
    return () => {
      ipcRenderer.removeListener('melody:progress', listener)
    }
  },

  beatsMlDetectStems: (paths) => ipcRenderer.invoke('beats:mlDetectStems', paths),

  revealInFolder: (path) => ipcRenderer.invoke('stems:reveal', path),

  openExternal: (url) => ipcRenderer.invoke('open-external', url),

  onSeparationProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: SeparationProgress): void => cb(p)
    ipcRenderer.on('separation:progress', listener)
    return () => {
      ipcRenderer.removeListener('separation:progress', listener)
    }
  },

  onBeatsProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: number): void => cb(p)
    ipcRenderer.on('beats:progress', listener)
    return () => {
      ipcRenderer.removeListener('beats:progress', listener)
    }
  },

  getLyrics: (songPath, durationSec, allowDownload, prefer) =>
    ipcRenderer.invoke('lyrics:get', songPath, durationSec, Boolean(allowDownload), prefer ?? 'auto'),

  getCachedLyrics: (songPath) => ipcRenderer.invoke('lyrics:get-cached', songPath),

  alignCaps: () => ipcRenderer.invoke('lyrics:align-caps'),

  searchLyrics: (query, durationSec) => ipcRenderer.invoke('lyrics:search', query, durationSec),

  applyLyrics: (songPath, id, durationSec) =>
    ipcRenderer.invoke('lyrics:apply', songPath, id, durationSec),

  saveLyrics: (songPath, lines, credit) =>
    ipcRenderer.invoke('lyrics:save-edited', songPath, lines, credit),

  alignLyricsDraft: (songPath, durationSec, lines, tier, allowDownload) =>
    ipcRenderer.invoke(
      'lyrics:align-draft',
      songPath,
      durationSec,
      lines,
      tier,
      Boolean(allowDownload)
    ),

  cancelLyrics: () => ipcRenderer.invoke('lyrics:cancel'),

  onLyricsProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: LyricsProgress): void => cb(p)
    ipcRenderer.on('lyrics:progress', listener)
    return () => {
      ipcRenderer.removeListener('lyrics:progress', listener)
    }
  },

  askMicAccess: () => ipcRenderer.invoke('mic:ask'),

  captureInputDevices: () => ipcRenderer.invoke('capture:devices'),
  beginCapture: (config, ownershipGeneration) =>
    ipcRenderer.invoke('capture:begin', config, ownershipGeneration),
  cancelCapture: (ownershipGeneration) =>
    ipcRenderer.invoke('capture:cancel', ownershipGeneration),
  captureState: () => ipcRenderer.invoke('capture:state'),
  captureStats: () => ipcRenderer.invoke('capture:stats'),
  onCaptureWindow: (cb) => {
    const listener = (
      _e: IpcRendererEvent,
      window: import('../shared/types').CaptureAnalysisWindow
    ): void => cb(window)
    ipcRenderer.on('capture:window', listener)
    return () => ipcRenderer.removeListener('capture:window', listener)
  },

  audioHostDevices: (provider) => ipcRenderer.invoke('audio-host:devices', provider),
  audioBufferSettings: (change) => ipcRenderer.invoke('audio-host:buffer-settings', change),

  desktopPlaybackProviders: () => ipcRenderer.invoke('audio-host:playback-providers'),
  desktopPlaybackCapability: () => ipcRenderer.invoke('audio-host:playback-capability'),
  prepareDesktopPlayback: (config, lanes) =>
    ipcRenderer.invoke('audio-host:playback-prepare', config, lanes),
  openDesktopPlayback: (generation) => ipcRenderer.invoke('audio-host:playback-open', generation),
  startDesktopPlayback: (generation) => ipcRenderer.invoke('audio-host:playback-start', generation),
  pauseDesktopPlayback: (generation) => ipcRenderer.invoke('audio-host:playback-pause', generation),
  resumeDesktopPlayback: (generation) => ipcRenderer.invoke('audio-host:playback-resume', generation),
  stopDesktopPlayback: (generation) => ipcRenderer.invoke('audio-host:playback-stop', generation),
  seekDesktopPlayback: (generation, projectFrame) =>
    ipcRenderer.invoke('audio-host:playback-seek', generation, projectFrame),
  setDesktopPlaybackLoop: (generation, startFrame, endFrame) =>
    ipcRenderer.invoke('audio-host:playback-loop-set', generation, startFrame, endFrame),
  clearDesktopPlaybackLoop: (generation) =>
    ipcRenderer.invoke('audio-host:playback-loop-clear', generation),
  reanchorDesktopPlayback: (generation) =>
    ipcRenderer.invoke('audio-host:playback-reanchor', generation),
  setDesktopPlaybackLane: (generation, id, gain, muted, solo) =>
    ipcRenderer.invoke('audio-host:playback-lane', generation, id, gain, muted, solo),
  setDesktopPlaybackMasterGain: (generation, gain) =>
    ipcRenderer.invoke('audio-host:playback-master', generation, gain),
  desktopPlaybackStatus: () => ipcRenderer.invoke('audio-host:playback-status'),
  measureDesktopPlaybackLanes: (request) =>
    ipcRenderer.invoke('audio-host:playback-measure', request),
  unloadDesktopPlayback: (generation) =>
    ipcRenderer.invoke('audio-host:playback-unload', generation),

  listDesktopAudioInputs: () => ipcRenderer.invoke('audio-input:list'),
  startDesktopAudioInput: (options) => ipcRenderer.invoke('audio-input:start', options),
  configureDesktopTrainingOutput: (uid, provider) => ipcRenderer.invoke('training:output-route', uid, provider),
  previewDesktopClick: (accent, gain) => ipcRenderer.invoke('audio-host:preview-click', accent, gain),
  desktopTrainingAudioStatus: () => ipcRenderer.invoke('training:audio-status'),
  configureMicrophoneMix: config => ipcRenderer.invoke('audio-host:microphone-mix-configure', config),
  stopMicrophoneMix: () => ipcRenderer.invoke('audio-host:microphone-mix-stop'),
  microphoneMixStatus: () => ipcRenderer.invoke('audio-host:microphone-mix-status'),
  scheduleDesktopTrainingCue: config => ipcRenderer.invoke('training:cue', config),
  setDesktopTrainingCueGain: (generation, gain) => ipcRenderer.invoke('training:cue-gain', generation, gain),
  cancelDesktopTrainingCues: generation => ipcRenderer.invoke('training:cue-cancel', generation),
  reportTrainingTiming: line => ipcRenderer.send('training:timing', line),
  reportDesktopAudioInputFallback: (detail) => ipcRenderer.invoke('audio-input:fallback', detail),
  trainingRecording: action => ipcRenderer.invoke('audio-input:recording', action),
  saveTrainingRecording: path => ipcRenderer.invoke('audio-input:save-recording', path),
  stopDesktopAudioInput: (token) => ipcRenderer.invoke('audio-input:stop', token),
  onDesktopAudioInputEvent: (cb) => {
    const listener = (
      _e: IpcRendererEvent,
      token: string,
      event: import('../shared/types').DesktopAudioInputEvent
    ): void => cb(token, event)
    ipcRenderer.on('audio-input:event', listener)
    return () => ipcRenderer.removeListener('audio-input:event', listener)
  },

  modelsStatus: () => ipcRenderer.invoke('models:status'),

  downloadModels: (ids) => ipcRenderer.invoke('models:download', ids),

  cancelModels: () => ipcRenderer.invoke('models:cancel'),

  qwenOffer: () => ipcRenderer.invoke('models:qwen-offer'),

  dismissQwenOffer: () => ipcRenderer.invoke('models:qwen-offer-dismiss'),

  onModelsProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: ModelsProgress): void => cb(p)
    ipcRenderer.on('models:progress', listener)
    return () => {
      ipcRenderer.removeListener('models:progress', listener)
    }
  },

  provideSplitInput: (songPath, ch0, ch1) =>
    ipcRenderer.invoke('separation:provide-input', songPath, ch0, ch1),

  getLog: () => ipcRenderer.invoke('log:all'),

  e2eHooks: process.env.SINGZ_E2E_HOOKS === '1',

  saveLog: (path, session) => ipcRenderer.invoke('log:save', path, session),

  logSessions: () => ipcRenderer.invoke('log:sessions'),

  readLogSession: (name) => ipcRenderer.invoke('log:session', name),

  onLogLine: (cb) => {
    const listener = (_e: IpcRendererEvent, entry: LogEntry): void => cb(entry)
    ipcRenderer.on('log:line', listener)
    return () => {
      ipcRenderer.removeListener('log:line', listener)
    }
  },

  whatsNew: (automatic = true) => ipcRenderer.invoke('app:whats-new', automatic),
  dismissWhatsNew: version => ipcRenderer.invoke('app:whats-new-seen', version),
  appVersion: () => ipcRenderer.invoke('app:version'),
  getLocale: () => ipcRenderer.invoke('i18n:get'),
  setLanguage: (language) => ipcRenderer.invoke('i18n:set', language),

  glassVerdict: () => ipcRenderer.invoke('gpu:glass'),

  onGlassVerdict: (cb) => {
    const listener = (_e: IpcRendererEvent, verdict: GlassVerdict): void => cb(verdict)
    ipcRenderer.on('gpu:glass', listener)
    return () => {
      ipcRenderer.removeListener('gpu:glass', listener)
    }
  },

  loadTrainingProgress: () => ipcRenderer.invoke('training-progress:load'),
  saveTrainingPreferences: (preferences) => ipcRenderer.invoke('training-preferences:save', preferences),
  saveTrainingPreferencesSync: (preferences) => ipcRenderer.sendSync('training-preferences:save-sync', preferences),
  recordTrainingCompletion: (receipt) => ipcRenderer.invoke('training-completion:record', receipt),

  saveProjectSongVolume: (songPath, gain) => ipcRenderer.invoke('project:song-volume', songPath, gain),

  saveProject: (songPath, name, settings) =>
    ipcRenderer.invoke('project:save', songPath, name, settings),

  saveProjectWaveforms: (songPath, envelopes) =>
    ipcRenderer.invoke('project:waveforms', songPath, envelopes),
  readProjectGraph: (songPath) => ipcRenderer.invoke('project:graph-read', songPath),

  writeProjectGraph: (songPath, text) =>
    ipcRenderer.invoke('project:graph-write', songPath, text),

  listProjects: () => ipcRenderer.invoke('projects:list'),

  renameProject: (songPath, newName) => ipcRenderer.invoke('project:rename', songPath, newName),

  deleteProject: (dir) => ipcRenderer.invoke('project:delete', dir),

  importProject: (songPath, mode) => ipcRenderer.invoke('project:import', songPath, mode),

  upgradeProject: (dir) => ipcRenderer.invoke('project:upgrade', dir),
  getStorage: () => ipcRenderer.invoke('projects:storage'),
  setProjectsRoot: (path) => ipcRenderer.invoke('projects:set-root', path),
  chooseProjectsRoot: () => ipcRenderer.invoke('projects:choose-root'),

  gdriveProjects: () => ipcRenderer.invoke('gdrive:projects'),
  gdriveDownload: id => ipcRenderer.invoke('gdrive:download', id),
  gdriveCancelDownload: () => ipcRenderer.invoke('gdrive:cancel-download'),
  gdriveStatus: () => ipcRenderer.invoke('gdrive:status'),
  gdriveDeviceStart: () => ipcRenderer.invoke('gdrive:device-start'),
  gdriveDeviceStatus: id => ipcRenderer.invoke('gdrive:device-status', id),
  gdriveDeviceCancel: id => ipcRenderer.invoke('gdrive:device-cancel', id),
  gdriveSignIn: () => ipcRenderer.invoke('gdrive:signin'),
  gdriveSignOut: () => ipcRenderer.invoke('gdrive:signout'),
  gdriveSync: () => ipcRenderer.invoke('gdrive:sync'),
  gdriveCancelSync: () => ipcRenderer.invoke('gdrive:cancel-sync'),
  onGdriveState: (cb) => {
    const listener = (_e: IpcRendererEvent, s: SyncStatus): void => cb(s)
    ipcRenderer.on('gdrive:state', listener)
    return () => ipcRenderer.removeListener('gdrive:state', listener)
  },
  onGdriveProgress: (cb) => {
    const listener = (_e: IpcRendererEvent, p: { msg: string; frac: number }): void => cb(p)
    ipcRenderer.on('gdrive:progress', listener)
    return () => ipcRenderer.removeListener('gdrive:progress', listener)
  }
}

contextBridge.exposeInMainWorld('singz', api)
