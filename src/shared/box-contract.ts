import type { BoxCaptureTapRequest, BoxCaptureTapResult } from './box-audio-diagnostics'
import type { DesktopPlaybackStatus, LyricLine, ProjectGraphPayload, ProjectInfo, ProjectListItem } from './types'
import type { BoxMicrophoneLevels, BoxMicrophoneSelectionEdit, BoxMicrophoneSelectionResult, BoxMicrophoneSnapshot } from './box-audio'

export type BoxRetainedPlaybackRestore = {
  epoch: string
  recovery: BoxRetainedPlaybackRecovery
  item: ProjectListItem
  project: ProjectInfo
  lyrics: LyricLine[]
  graph: ProjectGraphPayload | null
}

export type BoxResult<T> = { ok: true; value: T } | { ok: false; error: string; code?: string }

export type BoxMetronomeOverride = 'song' | 'off'

export type BoxPreferences = {
  setupComplete: boolean
  safeAreaPercent: 0 | 3 | 5
  language: string
  metronomeOverride?: BoxMetronomeOverride
}

export type BoxQueueRef = { kind: 'local'; dir: string } | { kind: 'drive'; id: string }

export type BoxState = {
  version: 1
  preferences: BoxPreferences
  queue: BoxQueueRef[]
}

export type BoxUpdateState =
  | 'unavailable' | 'idle' | 'checking' | 'available' | 'staging' | 'staged' | 'installing' | 'trial' | 'rollback' | 'error'
export type BoxUpdateStep = 'download' | 'verify' | 'load' | 'stop' | 'switch' | 'start' | 'health' | 'restore'
export type BoxUpdateInstallPolicy = 'auto' | 'confirm'
export type BoxUpdateRollback = {
  failedVersion: string
  restoredVersion: string
  reason: string
  at: number
  automatic: boolean
  stateRestored: boolean
  acknowledged: boolean
}
/** The `update` block of a contract level 2 snapshot; level 1 answers carry only state, currentVersion and the optional legacy fields. */
export type BoxUpdateInfo = {
  state: BoxUpdateState
  currentVersion: string
  version?: string
  channel?: 'stable' | 'test'
  policy?: { install: BoxUpdateInstallPolicy; idleMs: number; pausedIdleMs: number; countdownMs: number }
  previous?: { version: string; keepsState: boolean }
  progress?: { step: BoxUpdateStep; doneBytes?: number; totalBytes?: number }
  deferred?: { reason: 'postponed' | 'confirm' | 'busy' | 'window'; until?: number }
  blocked?: { version: string; reason: 'failed-version' | 'host-level' | 'contract-level' }
  lastCheck?: { at: number; result: 'update' | 'none' | 'error' }
  /** Level 2: the updater's staging error code. A level 1 failure arrives as code `unknown`; its text is never kept. */
  error?: { code: string; at?: number; version?: string }
  trial?: { version: string; readyBy: number; stableBy?: number; ready: boolean }
  rollback?: BoxUpdateRollback
}

export type BoxPlatformSnapshot = {
  /** Contract level the answer was parsed at; absent on the app's own unavailable snapshot. */
  contract?: number
  available: boolean
  capabilities: { wifi: boolean; updates: boolean; reboot: boolean; reset: boolean }
  connectivity: {
    interfaces: { name: string; address: string }[]
    internet: 'unknown'
  }
  network: {
    state: 'unavailable' | 'disconnected' | 'connected' | 'connecting' | 'error'
    ssid?: string
    error?: string
    handoff?: { url: string; code: string; expiresAt: number }
  }
  update: BoxUpdateInfo
  reason?: string
}

export type BoxPlatformCommandType =
  | 'wifi-start' | 'wifi-cancel' | 'update-check' | 'update-stage' | 'update-install' | 'update-postpone'
  | 'update-retry' | 'rollback' | 'rollback-ack' | 'set-install-policy' | 'reboot' | 'reset'
/** What the renderer may ask for. The main process adds `source`, `idleMs` and the wire `requestId`. */
export type BoxPlatformCommand = {
  type: BoxPlatformCommandType
  requestId?: string
  /** update-stage, update-install, update-postpone, update-retry and rollback: the version the screen shows. */
  version?: string
  /** rollback-ack */
  failedVersion?: string
  /** set-install-policy */
  policy?: BoxUpdateInstallPolicy
}

/** What the renderer tells the main process about the screen; the main process owns input time and the idle decision. */
export type BoxSessionState = 'none' | 'paused' | 'playing' | 'starting'
export type BoxActivityContext = {
  session: BoxSessionState
  /** A dialog, first setup, a Wi-Fi flow or the account flow is open. */
  screen: boolean
  /** A Drive download, sync or cache removal is running. */
  background: boolean
}
export type BoxUpdateNotice =
  /**
   * `engaged`: the person moved between the buttons, so this is now a prompt, not a countdown: nothing installs by itself,
   * Install now and Later stay, and it closes on its own after one countdown length without input.
   */
  | { kind: 'countdown'; id: number; version: string; endsAt: number; countdownMs: number; engaged?: boolean }
  | { kind: 'updated'; version: string }
export type BoxUpdateNoticeAction = 'later' | 'install-now' | 'dismiss' | 'seen' | 'rollback-shown' | 'retry-later'
export type BoxUpdateAgentState = {
  /** Counts up with every change: the screen ignores an answer older than what it already shows. */
  seq: number
  /** The updater accepted this app's `ready`: the renderer sends `alive` about every 9 s (`ALIVE_INTERVAL_MS`, nominally 10 s), in every phase (outside a trial the updater ignores it). */
  trial: boolean
  notice: BoxUpdateNotice | null
  /** An unacknowledged rollback the TV has not shown yet: S25 opens at the next input. */
  rollbackAttention: BoxUpdateRollback | null
  /** The host is installing or rolling back: nothing on the TV may start another action (global interaction guard). */
  committed: 'installing' | 'rollback' | null
  /** The last host answer was malformed: no update action is offered until a valid answer returns. */
  viewRetired: boolean
  /** The host did not confirm a Later; the version stays inhibited locally and the screen offers a retry. */
  /** A Later the host did not confirm; `unreadable` when instead the saved choices could not be read and nobody chose Later just now. */
  postponeError: { version: string; unreadable?: true } | null
  /** Whether main would accept a manual Install now (readiness, protected playback), with the reason when it would not. */
  manualInstall: { ok: true } | { ok: false; code: string }
}

export type BoxStorageSnapshot = {
  totalBytes: number
  freeBytes: number
  cacheBytes: number
  projects: { dir: string; name: string; bytes: number; driveId: string }[]
}

export type BoxCecTelemetry = {
  received: number
  acceptedPress: number
  acceptedRelease: number
  rejectedFormat: number
  rejectedInitiator: number
  rejectedDestination: number
  powerReplyQueued?: number
  powerReplyErrors?: number
  powerReplySuppressed?: number
  powerReplyCompleted?: number
  powerReplyFailed?: number
  powerReplyExpired?: number
  lastPowerReplyTxStatus?: number
  physicalAddress: number
  logicalAddressMask: number
  lastRx?: { initiator: number; destination: number; opcode: number; length: number; rxStatus: number }
  lastStateChange?: { physicalAddress: number; logicalAddressMask: number }
}

export type BoxCecStatus = {
  state: 'disabled' | 'starting' | 'ready' | 'unavailable' | 'error'
  detail?: string
  lastInputAt: number | null
  /** Kernel receive to Electron main, excluding TV transmission/display delay. */
  lastReceiveToMainMs?: number
  lastPressAt?: number
  diagnostics?: {
    helper?: BoxCecTelemetry
    helperReceivedAt?: number
    deliveredEvents: number
    notReadyPresses: number
    blockedPresses: number
  }
}

export type BoxDiagnostics = {
  appVersion: string
  platform: string
  arch: string
  audio: unknown
  cec?: BoxCecStatus
}

export type BoxPhoneState = {
  running: boolean
  url?: string
  code?: string
  expiresAt?: number
  pending: { requestId: string; name: string; expiresAt: number }[]
  sessions: { sessionId: string; name: string; expiresAt: number }[]
  reason?: string
}

export type BoxControllerCommand =
  | { type: 'play-pause' }
  | { type: 'seek'; position: number }
  | { type: 'volume'; target: string; value: number }
  | { type: 'mute' | 'solo'; target: string; value: boolean }
  | { type: 'select' | 'queue-add'; projectId: string }
  | { type: 'queue-remove'; entryId: string }
  | { type: 'queue-move'; entryId: string; delta: -1 | 1 }

export type BoxControllerSnapshot = {
  activeProjectId: string | null
  transport: {
    playing: boolean
    position: number
    duration: number
    masterVolume: number
  }
  songs: { id: string; title: string; artist: string; ready: boolean }[]
  queue: { entryId: string; projectId: string; title: string; artist: string }[]
  stems: { id: string; label: string; volume: number; muted: boolean; solo: boolean }[]
}

export type BoxControllerPublish = BoxControllerSnapshot & {
  activeLocalProjectDir: string | null
  openingLocalProjectDir?: string | null
}

export type BoxControllerEnvelope = { id: string; command: BoxControllerCommand }
export type BoxControllerResponse = { ok: boolean; error?: string }

export type BoxAPI = {
  getState(): Promise<BoxResult<BoxState>>
  setPreferences(preferences: Partial<BoxPreferences>): Promise<BoxResult<BoxState>>
  saveQueue(queue: BoxQueueRef[]): Promise<BoxResult<BoxState>>
  /** `background` reads may be served from the main process's last answer (at most one socket request per second, one per 30 s when no update screen is visible). */
  platformSnapshot(options?: { background?: boolean }): Promise<BoxResult<BoxPlatformSnapshot>>
  platformCommand(command: BoxPlatformCommand): Promise<BoxResult<BoxPlatformSnapshot>>
  /** Update client (main process): input, screen state, first-screen and heartbeat reports, notice actions. */
  /** `notice`: the key or press only moved inside the install notice; main keeps the notice but turns off its automatic install. */
  reportInput(source?: 'notice'): void
  reportActivity(context: BoxActivityContext): void
  reportReady(surface: 'catalog' | 'setup'): Promise<BoxResult<{ accepted: boolean }>>
  reportAlive(): Promise<BoxResult<null>>
  /** The System/update page is visible: poll once per second instead of every 30 s. */
  updateWatch(active: boolean): void
  updateAgentState(): Promise<BoxResult<BoxUpdateAgentState>>
  /** `version`: the one the pressed notice showed; main ignores a choice about a version it no longer holds. */
  updateNoticeAction(action: BoxUpdateNoticeAction, version?: string): Promise<BoxResult<null>>
  /** The countdown notice is painted: the countdown starts now. */
  noticeShown(id: number): void
  /** Main asks, at the end of a countdown, whether anything touched the screen since the notice appeared. */
  onQuietCheck(callback: (request: number, notice: number) => void): () => void
  answerQuietCheck(request: number, quiet: boolean): void
  onUpdateAgentState(callback: (state: BoxUpdateAgentState) => void): () => void
  storageSnapshot(): Promise<BoxResult<BoxStorageSnapshot>>
  removeCachedProject(dir: string): Promise<BoxResult<null>>
  diagnostics(): Promise<BoxResult<BoxDiagnostics>>
  captureTap(request: BoxCaptureTapRequest): Promise<BoxResult<BoxCaptureTapResult>>
  retainedPlaybackSnapshot(): Promise<BoxResult<BoxRetainedPlaybackSnapshot>>
  stopRetainedPlayback(expected: { epoch: string; generation: string }): Promise<BoxResult<BoxRetainedPlaybackSnapshot>>
  restoreRetainedPlayback(expected: { epoch: string; generation: string }): Promise<BoxResult<BoxRetainedPlaybackRestore>>
  routingSnapshot(): Promise<BoxResult<BoxRoutingState>>
  routingEdit(edit: { expected: { epoch: string; generation: string }; commands: unknown[] }): Promise<BoxResult<BoxRoutingState>>
  /** Host-owned microphone analysis: read-only snapshot (levels, pitch, phase, selection). */
  microphones(): Promise<BoxResult<BoxMicrophoneSnapshot>>
  /** Enables bounded developer tracing; absent in normal operation. */
  meterTraceEnabled?: true
  /** Level-only read for visible meters, frame-aligned and capped at 30 Hz. */
  microphoneLevels(): Promise<BoxResult<BoxMicrophoneLevels>>
  /** Optional push extension; old preload/host versions retain fast reads. */
  subscribeMicrophoneLevels?(subscription: string): Promise<BoxResult<null>>
  unsubscribeMicrophoneLevels?(subscription: string): Promise<BoxResult<null>>
  ackMicrophoneLevels?(subscription: string, sequence: number): Promise<BoxResult<null>>
  onMicrophoneLevels?(callback: (value: BoxMicrophoneLevels, subscription: string, sequence: number) => void): () => void
  /** Revision compare-and-set of the persisted input selection; applies immediately. */
  setMicrophoneSelection(edit: BoxMicrophoneSelectionEdit): Promise<BoxResult<BoxMicrophoneSelectionResult>>
  phoneStart(): Promise<BoxResult<BoxPhoneState>>
  phoneState(): Promise<BoxResult<BoxPhoneState>>
  phoneApprove(requestId: string): Promise<BoxResult<BoxPhoneState>>
  phoneDeny(requestId: string): Promise<BoxResult<BoxPhoneState>>
  phoneRevoke(sessionId: string): Promise<BoxResult<BoxPhoneState>>
  phoneStop(): Promise<BoxResult<null>>
  publishControllerSnapshot(snapshot: BoxControllerPublish): Promise<BoxResult<null>>
  respondControllerCommand(id: string, result: BoxControllerResponse): Promise<BoxResult<null>>
  isControllerCommandActive(id: string): Promise<BoxResult<boolean>>
  onControllerCommand(callback: (envelope: BoxControllerEnvelope) => void): () => void
}

export type BoxRoutingWire = { sourceChannel: number; outputChannel: number; gain: number }
export type BoxRoutingMeter = {
  valid: boolean
  channels: number
  frames: number
  peak: number[]
  rms: number[]
}
export type BoxHistoryReadObservation = {
  valid: boolean; outsideBand: boolean
  observations: string; bandExits: string; reanchors: string; generationChanges: string
  windowObservations: string; appendFrames: number
  headroomFrames: number; minimumFrames: number; maximumFrames: number; meanFrames: number
  acquisitionFrames: number; lowerBoundFrames: number; upperBoundFrames: number
  ratio: number; acquisitionErrorFrames: number
}
export type BoxRoutingState = {
  version: 1
  inventory: {
    devicesFresh?: boolean
    devicesError?: string
    devices: {
      uid: string; name: string; inputChannels: number; outputChannels: number
      inputChannelNames?: string[]; outputChannelNames?: string[]
      defaultInput?: boolean; defaultOutput?: boolean; rate?: number
    }[]
  }
  snapshot: {
    revision: { epoch: string; generation: string }
    document: null | { devices: {
      id: string; name: string
      routing: { outputChannels: number; sources: { id: string; channels: number; gain: number; enabled: boolean; muted: boolean; connections: BoxRoutingWire[] }[] }
      bindings: { id: string; kind: string; selector: string }[]
      monitors: { id: string; deviceSelector: string; channels: number; gain: number; enabled: boolean; muted: boolean; connections: BoxRoutingWire[] }[]
    }[] }
    restoration: { phase: string; error: string; desiredGeneration: string; activeGeneration: string }
    runtime: {
      metersFresh: boolean
      devices?: { id: string; active: boolean; meter: BoxRoutingMeter; sources: {
        id: string; online: boolean; missingFrames: string; meter: BoxRoutingMeter
        historyRead?: BoxHistoryReadObservation
      }[] }[]
      monitors: { device: string; monitor: string; sourceOnline: boolean; meter: { valid: boolean; peak?: number[] }
        clockDomain?: 'device' | 'history'; historyRead?: BoxHistoryReadObservation }[]
    }
  }
}

export type BoxRetainedProjectMedia = {
  id: string
  path: string
  size: string
  mtimeMs: number
}

export type BoxRetainedProjectDescriptor = {
  version: 1
  project: {
    dir: string
    songPath: string
    name: string
    metadataHash: string
    lyricsHash: string | null
    graphHash: string | null
    media: BoxRetainedProjectMedia[]
  }
  config: import('./types').DesktopPlaybackPrepareConfig
  lanes: import('./types').DesktopPlaybackLaneConfig[]
}

export type BoxRetainedPlaybackRecovery = {
  generation: string
  descriptor: BoxRetainedProjectDescriptor
  status: DesktopPlaybackStatus
}

export type BoxRetainedPlaybackSnapshot = {
  epoch: string
  playback: Pick<DesktopPlaybackStatus, 'generation' | 'state' | 'transportState'> | null
  /** Absent on old hosts and whenever only the explicit Stop fallback is safe. */
  recovery?: BoxRetainedPlaybackRecovery | null
}
