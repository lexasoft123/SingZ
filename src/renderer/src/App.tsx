import { clampNativeTranspose, clampPlaybackRate } from './audio/native-playback-limits'
import { QUICK_START_SEEN, quickStartTitle } from '../../shared/quick-start/meta'
import { sanitizeSongVolume } from './audio/song-volume'
import { UnavailableCustomTracks } from './unavailable-custom-tracks'
import type { TrainingSound } from '../../shared/training-sound'
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ComponentProps
} from 'react'
import { flushSync } from 'react-dom'
import type {
  CustomTrack,
  EngineStatus,
  KeyInfo,
  LyricLine,
  MelodyInfo,
  ProjectSettings,
  SeparationProgress
} from '../../shared/types'
import {
  createTrainingCompletionReceipt,
  emptyTrainingProgress,
  restoreTrainingProgress,
  updateTrainingPreferences,
  type TrainingProgress,
  type TrainingCompletionReceipt
} from '../../shared/training-progress'
import {
  analysisIsStale,
  BEAT_DETECT_VERSION,
  KEY_DETECT_VERSION,
  estimateKey,
  gridFromDetection,
  storableGrid,
  sanitizeKeyInfo,
  type DetectedBeats,
  type KeyGuess
} from './audio/analysis-contract'
import { detectedDesktopPlatform } from './audio/native-playback-preference'
import type { MlGrid } from './audio/analysis'
import {
  analysisStems,
  BEATS_STEM_NEED,
  fallbackNeed,
  KEY_STEM_NEED,
  melodyInput,
  runCombinedCore,
  withFallbackStems,
  type LaneSamples
} from './audio/analysis-input'
import { setNativeSongHealthy } from './audio/decode-guard'
import {
  clearUserBar,
  MET_DEFAULTS,
  sanitizeBeatInfo,
  sanitizeMetronome,
  setUserBar,
  type BeatInfo,
  type MetronomeConfig
} from './audio/beat'
import { MultitrackEngine } from './audio/engine'
import {
  playbackOutputUnconfirmedCopy,
  nativeOutputUidForBrowser,
  switchPlaybackProvider,
  PlaybackOutputArbiter,
  PlaybackOutputRouteSafety,
  PlaybackOutputSelectionError
} from './audio/output-routing'
import { SettingsRouteApplicationQueue } from './audio/settings-route-queue'
import { DesktopTrainingMicCapture } from './audio/training-mic'
import {
  awaitTrainingCleanupExit,
  confirmTrainingAudioStopped,
  trainingCleanupAudioBlockedCopy,
  trainingCleanupSettingsBlockedCopy,
  trainingCleanupSongBlockedCopy,
  queueTrainingSectionExit,
  TrainingCleanupCoordinator,
  type TrainingCleanupPhase
} from './audio/training-cleanup'
import { decodeMelody, encodeMelody, melodyFitsSong, PITCH_DETECT_VERSION } from './audio/melody'
import { checkedSplit, runSplitPlan, splitProgress, SplitCancelled, type SplitMode, type SplitProgress } from './split-workflow'
import { canResplitVocals, restartPendingLyrics, runVocalSplitRequest, settleCancelledLyrics, VocalSplitRequests } from './vocal-split-request'
import type { MicDevice } from './audio/mic'
import {
  desktopLaneMeasureApplies,
  laneReadFromBuffer,
  readLanes,
  readOptionalLanes,
  SILENT_LANE_RMS,
  type LaneEntry,
  type LaneHead,
  type LaneMeasureHost,
  type LaneRead
} from './audio/lane-measure'
import { OPTIONAL_STEMS } from './audio/lane-statistics-patch'
import { LaneStatisticsSession } from './audio/lane-statistics-session'
import { computePeaks } from './audio/peaks'
import gdriveIcon from './assets/gdrive.png'
import DropScreen from './components/DropScreenRoute'
import type LibraryImportComponent from './components/LibraryImport'
import type LogPanelComponent from './components/LogPanel'
import LyricsPanel from './components/LyricsPanel'
import { lyricsJobProgressed, lyricsJobSettled, lyricsJobStarted, type LyricsState } from './lyrics-state'
import { createLazyDialogRoute } from './components/LazyDialogRoute'
import { getLocale, t, tn, useLocale } from './i18n'
import { Language } from './components/Language'

// The lyrics editor rides outside the boot bundle like VocalTraining does —
// it exists only behind an explicit click, and the renderer entry has a
// size budget (scripts/check-renderer-split.mjs) that keeps it honest.
const loadRetainedAudio = () => import('./components/RetainedAudioControl')
const RetainedAudioControl = lazy(loadRetainedAudio)

const TorrentDialog = lazy(() => import('./components/TorrentDialog'))
const LyricsEditor = lazy(() => import('./components/LyricsEditor'))
import PitchStrip, { type MelodyState } from './components/PitchStrip'
import type ProjectPickerComponent from './components/ProjectPicker'
import SettingsModal from './components/SettingsRoute'
import type WhatsNewComponent from './components/WhatsNew'
import type { ReleaseNotes } from '../../shared/types'
import type SetupModalComponent from './components/SetupModal'
import SetupWizard from './components/SetupWizard'
import TrackStack from './components/TrackStack'
import WindowButtons from './components/WindowButtons'
import TorrentEntry, { type TorrentDialogView } from './components/TorrentButton'
import Transport from './components/Transport'
import VoiceBoundary from './components/VoiceBoundary'
import VocalTraining from './components/VocalTrainingRoute'
import { TrainingProgressMutations } from './training-progress-persistence'
import { activatableAncestor, blocksSongTransportShortcut } from './keyboard'
import PlaybackFailurePanel from './components/PlaybackFailurePanel'
import { createViewFrames } from './view-frames'
import {
  DEFAULT_TRAINING_REFERENCE_VOLUME,
  restoreDesktopTrainingPracticeSettings
} from './training-practice'
import {
  laneLabel,
  cleanSongName,
  customTrackId,
  CUSTOM_COLORS,
  fmtTime,
  orderedStems,
  sanitizeAudioPrefs,
  sanitizeTraining,
  trackLabel,
  TRACK_META,
  TRAIN_DEFAULTS,
  trainingWindows,
  viewForOpen,
  type AudioPrefs,
  type TimeView,
  type TrainingConfig,
  type UITrack, stemLabel, BACKING_VOCALS_LABEL
} from './model'
import {
  createLoadedSongIdentity,
  desktopTrainingReducer,
  effectiveSongPreparationKey,
  INITIAL_DESKTOP_TRAINING_STATE,
  reanchorLoadedSongIdentity,
  SongLoadRequestEpoch,
  songPreparationMatches,
  continueAfterSourceRegistration,
  stopTrainingForSongLoad,
  type AppSection,
  type DesktopTrainingSetup,
  type LoadedSongIdentity
} from './training-ui-state'

let analysisRuntimePromise: Promise<typeof import('./audio/analysis')> | null = null
const loadAnalysisRuntime = (): Promise<typeof import('./audio/analysis')> =>
  analysisRuntimePromise ??= import('./audio/analysis')

// These dialogs are opened on demand and have no app-lifetime audio owner.
// Each generic dialog gets two distinct Rollup module identities because a
// rejected ES-module URL cannot be retried in Chromium. SetupWizard stays
// eager below: its persistent surface owns model-download progress/cancel
// semantics and must never be replaced by generic loading or recovery UI.
const RecoverableWhatsNew = createLazyDialogRoute<ComponentProps<typeof WhatsNewComponent>>([
  // @ts-expect-error Vite/Rollup treats the query as a distinct module id.
  () => import('./components/WhatsNew?dialog-route=primary'),
  // @ts-expect-error See the primary attempt above.
  () => import('./components/WhatsNew?dialog-route=recovery')
], {
  get name() { return t('app.whatsNew.title') },
  get opening() { return t('app.whatsNew.opening') },
  get failureTitle() { return t('app.whatsNew.title') },
  get failureMessage() { return t('app.whatsNew.failure') }
})

const RecoverableLibraryImport = createLazyDialogRoute<
  ComponentProps<typeof LibraryImportComponent>
>(
  [
    // @ts-expect-error Vite/Rollup treats the query as a distinct module id.
    () => import('./components/LibraryImport?dialog-route=primary'),
    // @ts-expect-error See the primary attempt above.
    () => import('./components/LibraryImport?dialog-route=recovery')
  ],
  {
    // Read at every render, not once at module load — the module-level
    // route objects below are created ONCE at import time, so a plain
    // string here would freeze in whatever language was current then.
    get name() { return t('app.dialog.libraryImport.name') },
    get opening() { return t('app.dialog.libraryImport.opening') },
    get failureTitle() { return t('app.dialog.libraryImport.failureTitle') },
    get failureMessage() { return t('app.dialog.libraryImport.failureMessage') }
  },
  (props) => !props.busy
)
const RecoverableLogPanel = createLazyDialogRoute<ComponentProps<typeof LogPanelComponent>>([
  // @ts-expect-error Vite/Rollup treats the query as a distinct module id.
  () => import('./components/LogPanel?dialog-route=primary'),
  // @ts-expect-error See the primary attempt above.
  () => import('./components/LogPanel?dialog-route=recovery')
], {
  get name() { return t('app.dialog.logPanel.name') },
  get opening() { return t('app.dialog.logPanel.opening') },
  get failureTitle() { return t('app.dialog.logPanel.failureTitle') },
  get failureMessage() { return t('app.dialog.logPanel.failureMessage') }
})
const RecoverableProjectPicker = createLazyDialogRoute<
  ComponentProps<typeof ProjectPickerComponent>
>([
  // @ts-expect-error Vite/Rollup treats the query as a distinct module id.
  () => import('./components/ProjectPicker?dialog-route=primary'),
  // @ts-expect-error See the primary attempt above.
  () => import('./components/ProjectPicker?dialog-route=recovery')
], {
  get name() { return t('app.dialog.projectPicker.name') },
  get opening() { return t('app.dialog.projectPicker.opening') },
  get failureTitle() { return t('app.dialog.projectPicker.failureTitle') },
  get failureMessage() { return t('app.dialog.projectPicker.failureMessage') }
})
const RecoverableSetupModal = createLazyDialogRoute<ComponentProps<typeof SetupModalComponent>>([
  // @ts-expect-error Vite/Rollup treats the query as a distinct module id.
  () => import('./components/SetupModal?dialog-route=primary'),
  // @ts-expect-error See the primary attempt above.
  () => import('./components/SetupModal?dialog-route=recovery')
], {
  get name() { return t('app.dialog.setupModal.name') },
  get opening() { return t('app.dialog.setupModal.opening') },
  get failureTitle() { return t('app.dialog.setupModal.failureTitle') },
  get failureMessage() { return t('app.dialog.setupModal.failureMessage') }
})
type Phase = 'empty' | 'loading' | 'ready'

const ACCEPT = '.mp3,.wav,.flac,.m4a,.aac,.ogg,.oga,.opus,.aif,.aiff,audio/*'

/**
 * How long the view takes to glide to the next screenful behind the playhead.
 * The repaint a view change costs holds the glide to ~37fps whatever this is,
 * so the length is what sets how far the song slides per frame: at 480ms the
 * fastest frame moved 11% of the screen, which still read as a lurch.
 */
const FOLLOW_MS = 750



/** Stem ids as a sentence's list: English keeps its old wording ("guitar and
 *  piano"); other languages get the stems' own names, joined their way. */
function stemList(ids: string[]): string {
  return getLocale() === 'en'
    ? ids.join(' and ')
    : new Intl.ListFormat(getLocale(), { type: 'conjunction' }).format(
        ids.map((id) => (stemLabel(id) ?? id).toLocaleLowerCase(getLocale()))
      )
}

/** The notice for lanes left off the screen because they are silent. */
function silentStemsNotice(ids: string[]): string {
  return tn('app.load.silentStems', ids.length, { list: stemList(ids) })
}

/** The stem inventory an analysis may read, and whether measurement settled it. */
interface SettledInventory {
  ids: string[]
  exact: boolean
}

/** The neural lattice and whether the stems it was rendered from were a settled
 *  inventory. No lattice (no pack, a failed run) read nothing: it is exact. */
interface MlLattice {
  grid: MlGrid | null
  exact: boolean
}
const NO_LATTICE: MlLattice = { grid: null, exact: true }

/** Guitar/piano lanes only appear when the song actually has them. The RMS
 *  is the lane's read (`LaneRead.rms`): the strided channel-0 sample when
 *  Chromium decoded the lane, every sample of every channel when the core
 *  measured it — either way "is there anything here at all".
 *
 *  A lane known by its header alone has no RMS yet, so it stays: graph
 *  membership never changes mid-session (the prepared graph is adopted by its
 *  lane list), and the lane is hidden from the screen when its RMS arrives. */
function audibleStems(order: string[], reads: Map<string, LaneRead | LaneHead>): string[] {
  return order.filter((id) => {
    if (!OPTIONAL_STEMS.has(id)) return true
    const read = reads.get(id)
    return read === undefined || !('rms' in read) || read.rms >= SILENT_LANE_RMS
  })
}

/** Diagnostics hook (same idea as __melody/__mlGrid): every in-app beat
 *  detection publishes its inputs and debug trail so E2E drivers can diff the
 *  app run against the eval harness — app-vs-harness grid divergences are
 *  invisible without this. */
function publishBeatDbg(
  why: string,
  src: 'core' | 'ts',
  drums: AudioBuffer | null,
  aux: {
    bass: AudioBuffer | null
    vocals: AudioBuffer | null
    inst: AudioBuffer[]
    lineStarts: number[] | null
    ml: MlGrid | null | undefined
  } | null,
  det: DetectedBeats | null,
  dbg: Record<string, unknown>
): void {
  const stat = (b: AudioBuffer | null): { sr: number; n: number; ch: number } | null =>
    b ? { sr: b.sampleRate, n: b.length, ch: b.numberOfChannels } : null
  ;(window as { __beatDbg?: unknown }).__beatDbg = {
    why,
    src,
    drums: stat(drums),
    bass: stat(aux?.bass ?? null),
    vocals: stat(aux?.vocals ?? null),
    inst: (aux?.inst ?? []).map((b) => stat(b)),
    lineStarts: aux?.lineStarts?.length ?? null,
    ml: aux?.ml ? { beats: aux.ml.beats.length, downbeats: aux.ml.downbeats.length } : null,
    det: det
      ? {
          bpm: det.bpm,
          beatsPerBar: det.beatsPerBar,
          downbeat: det.downbeat,
          beats: det.beats,
          downbeats: det.downbeats ?? null,
          suspectAt: det.suspectAt ?? null
        }
      : null,
    dbg
  }
}

/**
 * A lane from freshly decoded audio. Everything a lane needs FOREVER is taken
 * here — the peaks, the length, the envelope scale — and the samples
 * themselves are not kept: they go to the engine, which is their one owner
 * and the only thing that can release them (see UITrack).
 */
/**
 * Keep a bar moving through a step that cannot report its own progress.
 *
 * Six stems decode in parallel, so there is no honest fraction between "asked"
 * and "all six are here" — counting completions reads as a stall then a leap,
 * because they land together. This eases toward `to` and never arrives: an
 * asymptote is the right shape for "still working, cannot say how much
 * longer", where a bar that fills is a claim to be finished.
 *
 * Ten ticks a second, stopped in a `finally` so a failed or superseded load
 * takes it down too.
 */
function creepUntil(
  mark: (msg: string, frac: number) => void,
  label: string,
  from: number,
  to: number,
  halfLifeMs: number
): { stop: () => void } {
  const startedAt = performance.now()
  mark(label, from)
  const timer = setInterval(() => {
    const t = performance.now() - startedAt
    mark(label, from + (to - from) * (1 - Math.exp(-t / halfLifeMs)))
  }, 100)
  return { stop: () => clearInterval(timer) }
}

/** A lane for the screen from its read — measured by the core or decoded by
 *  Chromium, the lane cannot tell which and must not need to. */
function makeTrack(
  id: string,
  read: LaneRead | LaneHead,
  over?: Partial<Pick<UITrack, 'label' | 'color' | 'custom' | 'sourcePath'>>
): UITrack {
  const meta = TRACK_META[id] ?? { label: id, color: '#bfb49d' }
  // A lane read by its header alone has a length and nothing to draw yet: an
  // empty envelope is the waveform's flat line, and `measuring` is the late
  // patch's claim on the lane (see armLaneStatistics).
  if (!('peaks' in read)) {
    return {
      id, ...meta, peaks: NO_PEAKS, duration: read.duration, scale: 1, measuring: true,
      muted: false, solo: false, volume: 1, ...over
    }
  }
  return {
    id, ...meta, peaks: read.peaks, envelope: read.envelope, duration: read.duration, scale: read.scale,
    muted: false, solo: false, volume: 1, ...over
  }
}

const NO_PEAKS = new Float32Array(0)

function EngineChip({
  status,
  onClick
}: {
  status: EngineStatus | null
  onClick: () => void
}): React.JSX.Element {
  if (!status) {
    return (
      <span className="chip-status">
        <span className="dot idle" /> {t('app.engine.checking')}
      </span>
    )
  }
  if (status.ok) {
    return (
      <button
        type="button"
        className="chip-status engine-ok"
        title={t('app.engine.manageTitle', { command: status.command })}
        aria-label={t('app.engine.ready')}
        onClick={onClick}
      >
        <span className="dot ok" /> <span className="chip-label">{t('app.engine.ready')}</span>
      </button>
    )
  }
  return (
    <button type="button" className="chip-status warn" onClick={onClick}>
      <span className="dot warn" /> {t('app.engine.setup')}
    </button>
  )
}

const QuickStart = lazy(() => import('./components/QuickStart'))
const VH = lazy(() => import('./components/VoiceHost'))
const VMC = lazy(() => import('./components/VoiceMonitorChip'))

export default function App(): React.JSX.Element {
  // Re-render on a language switch; every child App renders follows. Nothing
  // remounts, so a song keeps playing through it.
  useLocale()
  const [engine] = useState(() => {
    const e = new MultitrackEngine()
    ;(window as unknown as { __engine: MultitrackEngine }).__engine = e
    return e
  })
  const [trainingCues] = useState(() => engine.createTrainingCueController())
  const [trainingMic] = useState(() => new DesktopTrainingMicCapture())
  const [appSection, setAppSection] = useState<AppSection>('songs')
  // Only the songs section prepares the native graph ahead of Play; in
  // training and monitoring the device belongs to capture, and leaving the
  // songs section lets a prepared graph go.
  useEffect(() => {
    engine.setNativeAheadAllowed(appSection === 'songs')
  }, [appSection, engine])
  const appSectionRef = useRef<AppSection>('songs')
  appSectionRef.current = appSection
  const [desktopTraining, dispatchDesktopTraining] = useReducer(
    desktopTrainingReducer,
    INITIAL_DESKTOP_TRAINING_STATE
  )
  const desktopTrainingRef = useRef(desktopTraining)
  desktopTrainingRef.current = desktopTraining
  const [trainingProgress, setTrainingProgress] = useState<TrainingProgress>(() => emptyTrainingProgress())
  const [trainingReceipts, setTrainingReceipts] = useState<TrainingCompletionReceipt[]>([])
  const trainingProgressRef = useRef(trainingProgress)
  trainingProgressRef.current = trainingProgress
  const [trainingProgressLoaded, setTrainingProgressLoaded] = useState(false)
  const [trainingLoadError, setTrainingLoadError] = useState<string | null>(null)
  const [trainingLoadAttempt, setTrainingLoadAttempt] = useState(0)
  const [trainingSaveError, setTrainingSaveError] = useState<string | null>(null)
  const [trainingProgressMutations] = useState(() => new TrainingProgressMutations(
    {
      savePreferences: (preferences) => window.singz.saveTrainingPreferences(preferences),
      recordCompletion: (receipt) => window.singz.recordTrainingCompletion(receipt)
    },
    (progress, receipts) => { trainingProgressRef.current = progress; setTrainingProgress(progress); if (receipts) setTrainingReceipts(receipts) },
    (profile) => {
      const progress = { ...trainingProgressRef.current, profile }
      trainingProgressRef.current = progress
      setTrainingProgress(progress)
    },
    setTrainingSaveError
  ))
  const [phase, setPhase] = useState<Phase>('empty')
  /** What the open is doing and how far along, or null when nothing is
   *  opening. The desktop had `phase: 'loading'` and nothing else — one
   *  spinner for a wait that is seconds long on a field laptop. */
  const [loadProgress, setLoadProgress] = useState<{ msg: string; frac: number } | null>(null)
  /**
   * Every step of the open with the millisecond it landed, for
   * `__test.loadSteps()`. The phones grew this first: a step that takes four
   * seconds and one that takes forty milliseconds look identical going past,
   * and the fractions of a progress bar are only honest if somebody measured
   * which is which.
   */
  const loadStepsRef = useRef<{ t0: number; rows: { ms: number; frac: number; msg: string }[] }>({
    t0: 0,
    rows: []
  })
  const [song, setSong] = useState<LoadedSongIdentity | null>(null)
  const [tracks, setTracks] = useState<UITrack[]>([])
  const [sourceMissing, setSourceMissing] = useState(false)
  const [split, setSplit] = useState(false)
  const [stemFiles, setStemFiles] = useState<Record<string, string> | null>(null)
  const [pendingLeadVocal, setPendingLeadVocal] = useState<string | null>(null)
  const [leadVocalSeparated, setLeadVocalSeparated] = useState(false)
  type SplitRun = { mode: SplitMode; seq: number; phase: 'stems' | 'vocals'; cancelled: boolean; stemsLoaded: boolean }
  const splitRunRef = useRef<SplitRun | null>(null)
  const vocalSplitRequestsRef = useRef(new VocalSplitRequests())
  const [sep, setSep] = useState<SplitProgress | null>(null)
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null)
  // The voice chunk loads with the first song screen; from then on a monitor left running outside it gets its chip.
  const [voiceSeen, setVoiceSeen] = useState(false)
  useEffect(() => {
    if (song) setVoiceSeen(true)
  }, [song])
  const [showSetup, setShowSetup] = useState(false)
  const [showLog, setShowLog] = useState(false)
  const [showProjects, setShowProjects] = useState(false)
  /** Catalog page shown over a loaded song — the song stays live underneath. */
  const [showCatalog, setShowCatalog] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [settingsAudioRouteFocus, setSettingsAudioRouteFocus] = useState(false)
  const [startupDialogsReady, setStartupDialogsReady] = useState(false)
  const [quickStart, setQuickStart] = useState<'welcome' | 'tour' | null>(() => {
    try { return localStorage.getItem(QUICK_START_SEEN) === 'seen' ? null : 'welcome' }
    catch { return 'welcome' }
  })
  const closeQuickStart = (): void => {
    setQuickStart(null)
    try { localStorage.setItem(QUICK_START_SEEN, 'seen') } catch { /* Session dismissal still works. */ }
  }
  const [audioPrefs, setAudioPrefs] = useState<AudioPrefs>(() => {
    try {
      const raw = localStorage.getItem('singz.audio')
      const stored = raw ? sanitizeAudioPrefs(JSON.parse(raw)) : {}
      if (stored.referenceVolume !== undefined) return stored
      const legacy = restoreDesktopTrainingPracticeSettings(
        localStorage.getItem('singz.training.practice')
      )
      return { ...stored, referenceVolume: legacy.referenceVolume }
    } catch {
      return { referenceVolume: DEFAULT_TRAINING_REFERENCE_VOLUME }
    }
  })
  const changeTrainingSound = useCallback((trainingSound: TrainingSound) => {
    setAudioPrefs(current => sanitizeAudioPrefs({ ...current, trainingSound }))
  }, [])
  const changeTrainingReferenceVolume = useCallback((referenceVolume: number) => {
    setAudioPrefs((current) => sanitizeAudioPrefs({ ...current, referenceVolume }))
  }, [])
  /** App-level verdict on the saved output ("not connected", "not allowed"). */
  const [outputStatus, setOutputStatus] = useState<string | null>(null)
  const [outputRouteUnconfirmed, setOutputRouteUnconfirmed] = useState(false)
  const [outputRouteSafety] = useState(() => new PlaybackOutputRouteSafety(
    setOutputRouteUnconfirmed
  ))
  const nativeProviderRef = useRef(audioPrefs.nativeAudioProvider)
  nativeProviderRef.current = audioPrefs.nativeAudioProvider
  const [outputArbiter] = useState(() => new PlaybackOutputArbiter(
    audioPrefs.nativeOutputUid,
    {
      setOutput: (uid) => engine.setOutput(uid),
      enumerateOutputs: async () => {
        const platform = detectedDesktopPlatform()
        const provider = platform === 'linux' ? 'alsa' : platform === 'win32' ? (nativeProviderRef.current ?? 'wasapi') : 'coreaudio'
        const inventory = await window.singz.audioHostDevices(provider)
        if (!inventory.ok) throw new Error(inventory.error)
        return inventory.devices.filter(device => device.outputChannels > 0).map(device => ({ uid: device.uid }))
      },
      commit: (outputId) => setAudioPrefs((current) => {
        const { outputId: _legacy, nativeOutputUid: _native, ...rest } = current
        return { ...rest, ...(outputId ? { nativeOutputUid: outputId } : {}) }
      })
    }
  ))
  /** What the mic is actually listening through, when it's on. */
  const [micDevice, setMicDevice] = useState<MicDevice | null>(null)
  const [trainingCleanupCoordinator] = useState(() => new TrainingCleanupCoordinator(
    (stillOwned) => confirmTrainingAudioStopped({
      pauseSong: () => engine.pause(),
      cancelCues: () => trainingCues.cancel(),
      stopMicrophone: () => trainingMic.stopAndWait(),
      clearMicrophoneDevice: () => setMicDevice(null),
      interruptTraining: () => dispatchDesktopTraining({ type: 'interrupt-runtime' }),
      stillOwned
    })
  ))
  const [trainingCleanupPhase, setTrainingCleanupPhase] = useState<TrainingCleanupPhase>(
    () => trainingCleanupCoordinator.phase
  )
  useEffect(
    () => trainingCleanupCoordinator.subscribe(setTrainingCleanupPhase),
    [trainingCleanupCoordinator]
  )
  const [notice, setNotice] = useState<string | null>(null)
  const [ver, setVer] = useState('')
  const [whatsNew, setWhatsNew] = useState<ReleaseNotes | null>(null)
  const [update, setUpdate] = useState<import('../../shared/types').UpdateState>({ state: 'none' })
  const [isProject, setIsProject] = useState(false)
  /** A project folder opened from outside the library can be brought into it. */
  const [inLibrary, setInLibrary] = useState(true)
  const [projectDir, setProjectDir] = useState<string | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [importing, setImporting] = useState(false)
  const [editName, setEditName] = useState<string | null>(null)
  const [wizard, setWizard] = useState<{
    models: import('../../shared/types').ModelInfo[]
    origin: 'auto' | 'manual'
    focusModel?: import('../../shared/types').ModelId
    /** A line above the rows saying why the wizard opened by itself. */
    notice?: string
  } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  /** Whether the engine still holds this song's samples. Not the samples
   *  themselves — a boolean cannot be pinned by a stale closure — just the
   *  re-render that lets the waveforms ask the engine again. */
  const [lanesResident, setLanesResident] = useState(true)
  const [nativePlaybackLeaseBlocked, setNativePlaybackLeaseBlocked] = useState(false)
  const [failedOpenError, setFailedOpenError] = useState<typeof engine.playbackError>(null)
  const [failedOpenPath, setFailedOpenPath] = useState<string | null>(null)
  const [enginePlaybackError, setEnginePlaybackError] = useState(() => engine.playbackError)
  const visibleError = error
  const [dragDepth, setDragDepth] = useState(0)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const [dirty, setDirty] = useState(false)
  const [karaoke, setKaraoke] = useState(false)
  const [lyrics, setLyrics] = useState<LyricsState>({ status: 'idle' })
  const [melody, setMelody] = useState<MelodyState>({ status: 'none' })
  /** Beat-detection progress (0..1) — the HUD's second analysis phase.
   *  Driven by the pack runner's PROG lines; null = not detecting. */
  const [beatProg, setBeatProg] = useState<number | null>(null)
  useEffect(
    () =>
      window.singz.onBeatsProgress((p) => {
        // only track while a detection this renderer started is active
        setBeatProg((cur) => (cur === null ? cur : Math.max(cur, p)))
      }),
    []
  )
  const analysisNote =
    melody.status === 'computing'
      ? { label: t('app.analysis.readingMelody'), p: melody.p }
      : beatProg !== null
        ? { label: t('app.analysis.findingBeat'), p: beatProg }
        : null
  const [transpose, setTranspose] = useState(0)
  const [tempoRate, setTempoRate] = useState(1)
  const [view, setView] = useState<TimeView | null>(null)
  /** The rendered view, for the follow glide to start its easing from. */
  const viewLive = useRef<TimeView | null>(null)
  viewLive.current = view
  /** Pans and zooms, at most one render a frame (view-frames.ts). Held steps
   *  are rendered inside the frame's own callback: rendered in a later task,
   *  they would land a frame late. Constant for the app's lifetime. */
  const [viewSteps] = useState(() =>
    createViewFrames<TimeView | null>((step, inFrame) => {
      if (inFrame) flushSync(() => setView(step))
      else setView(step)
    })
  )
  const [selection, setSelection] = useState<{ s: number; e: number } | null>(null)
  const [loopOn, setLoopOn] = useState(false)
  const [training, setTraining] = useState(false)
  const [trainCfg, setTrainCfg] = useState<TrainingConfig>(() => {
    try {
      const raw = localStorage.getItem('singz.train')
      return raw ? sanitizeTraining(JSON.parse(raw)) : TRAIN_DEFAULTS
    } catch {
      return TRAIN_DEFAULTS
    }
  })
  const [duckedIds, setDuckedIds] = useState<string[]>([])
  const [songInfo, setSongInfo] = useState<{ key: KeyGuess | null; bpm: number | null }>({
    key: null,
    bpm: null
  })
  const [beatInfo, setBeatInfo] = useState<BeatInfo | null>(null)
  /** The stored form of the melody line, written back on every save so a
   *  tracked song never pays for its pitch line twice. */
  const [melodyInfo, setMelodyInfo] = useState<MelodyInfo | null>(null)
  /** The stored key, same contract: estimated once, saved, re-estimated only
   *  when KEY_DETECT_VERSION moves on. The ref mirrors it for applyMelody,
   *  which runs before the state lands. */
  const [keyInfo, setKeyInfo] = useState<KeyInfo | null>(null)
  const keyInfoRef = useRef<KeyInfo | null>(null)
  /** Set when analysis just produced something a saved project should keep —
   *  a fresh pitch line, a (re)stamped auto grid — consumed by an effect that
   *  saves the project so phones (which have neither detector) get it too. */
  const [analysisAutoSave, setAnalysisAutoSave] = useState(false)
  const [metCfg, setMetCfg] = useState<MetronomeConfig>(() => {
    try {
      const raw = localStorage.getItem('singz.met')
      return raw ? sanitizeMetronome(JSON.parse(raw)) : MET_DEFAULTS
    } catch {
      return MET_DEFAULTS
    }
  })

  useEffect(() => {
    let current = true
    void window.singz.loadTrainingProgress().then((result) => {
      if (!current) return
      if (!result.ok) throw new Error(result.error)
      const restored = restoreTrainingProgress(result.progress)
      trainingProgressRef.current = restored
      trainingProgressMutations.markLoaded(restored)
      setTrainingProgress(restored)
      setTrainingReceipts(result.receipts ?? [])
      if (desktopTrainingRef.current.route === 'home' && !desktopTrainingRef.current.session)
        dispatchDesktopTraining({
          type: 'update-setup',
          patch: {
            tonicPc: restored.profile.tonicPc,
            keyMode: restored.profile.keyMode,
            exercise: restored.profile.exercise,
            melodyLevel: restored.profile.melodyLevel,
            melodyLength: restored.profile.melodyLength,
            length: restored.profile.length,
            lowMidi: restored.profile.range.lowMidi,
            highMidi: restored.profile.range.highMidi,
            taskMode: restored.profile.taskMode,
            direction: restored.profile.direction,
            intervalSizes: restored.profile.intervalSizes,
            chordDegrees: restored.profile.chordDegrees
          }
        })
      setTrainingLoadError(null)
      setTrainingProgressLoaded(true)
    }).catch((error) => {
      if (current) setTrainingLoadError(error instanceof Error ? error.message : String(error))
    })
    return () => { current = false }
  }, [trainingLoadAttempt, trainingProgressMutations])

  useEffect(() => {
    const flush = (): void => { trainingProgressMutations.flushPreferencesSync(window.singz.saveTrainingPreferencesSync) }
    window.addEventListener('beforeunload', flush)
    return () => window.removeEventListener('beforeunload', flush)
  }, [trainingProgressMutations])

  useEffect(() => {
    dispatchDesktopTraining({ type: 'invalidate-song-preparation', currentSongId: song?.preparationSourceId ?? null })
  }, [song?.preparationSourceId])

  useEffect(() => {
    const session = desktopTraining.session
    if (!trainingProgressLoaded || session?.status !== 'completed') return
    trainingProgressMutations.recordCompletion(createTrainingCompletionReceipt(session))
  }, [desktopTraining.session, trainingProgressLoaded, trainingProgressMutations])

  const changeDesktopTrainingSetup = useCallback(
    (patch: Partial<DesktopTrainingSetup>) => {
      const setup = { ...desktopTrainingRef.current.setup, ...patch }
      // React may batch several committed controls before rendering. Mirror
      // each patch now so the next preference mutation cannot lose this one.
      desktopTrainingRef.current = { ...desktopTrainingRef.current, setup }
      dispatchDesktopTraining({ type: 'update-setup', patch })
      if (!trainingProgressLoaded) return
      const current = trainingProgressRef.current
      const next = updateTrainingPreferences(current, {
        tonicPc: setup.tonicPc,
        keyMode: setup.keyMode,
        exercise: setup.exercise,
        ...(setup.melodyLevel === undefined ? {} : { melodyLevel: setup.melodyLevel }),
        ...(setup.melodyLength === undefined ? {} : { melodyLength: setup.melodyLength }),
        length: setup.length,
        range: { lowMidi: setup.lowMidi, highMidi: setup.highMidi },
        taskMode: setup.taskMode,
        direction: setup.direction,
        intervalSizes: setup.intervalSizes,
        chordDegrees: setup.chordDegrees
      })
      if (JSON.stringify(next.profile) === JSON.stringify(current.profile)) return
      // A committed control change starts its serialized IPC mutation before
      // the event returns. Main returns the authoritative merged profile/history.
      trainingProgressMutations.savePreferences(next.profile)
    },
    [trainingProgressLoaded, trainingProgressMutations]
  )
  const beatInfoRef = useRef(beatInfo)
  beatInfoRef.current = beatInfo
  const loadSeq = useRef(0)
  const unavailableCustom = useRef(new UnavailableCustomTracks())
  const beatMutationSeq = useRef(0)
  const metronomeMutationSeq = useRef(0)
  const regionMutationSeq = useRef(0)
  const trainingMutationSeq = useRef(0)
  const pitchTempoMutationSeq = useRef(0)
  const acceptedRegionUiRef = useRef({ selection, loopOn })
  const acceptedTrainingUiRef = useRef({ enabled: training, config: trainCfg })
  const songLoadRequests=useRef(new SongLoadRequestEpoch())
  /** The song-download dialog: which screen it opens on, or null while closed. */
  const [showTorrent, setShowTorrent] = useState<TorrentDialogView | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const trackInputRef = useRef<HTMLInputElement>(null)
  /**
   * The vocals lane's length, set wherever the lane itself is, so it survives
   * the samples being let go.
   *
   * Deliberately a ref and not `tracks`: `prepMelody` runs inside the load,
   * before React has committed the lane state — reading the length from
   * `tracksRef` there finds nothing, the staleness gate takes its "no lane at
   * all" arm, and a v1 melody is adopted instead of re-derived. That is what
   * `stamp-upgrade-e2e.cjs` caught.
   */
  const vocalsSecondsRef = useRef<number | null>(null)
  /** Where the vocals stem came from. The melody is tracked
   *  from the FILE, not from that buffer: `decodeAudioData` resamples to the
   *  playback device's rate, and every analysis derives something from the
   *  rate it is handed — the melody its hop, the beat detector its whole
   *  octave decision (monoAt44k resamples BACK from the device rate, and the
   *  ground-truth harness only ever scored the file-rate path; Wild World
   *  came out at the 156.6 bpm the GT records as "the pre-v16 wrong answer").
   *  So analyses read the FILES (see audio/stem-rate.ts). Assigned by hand
   *  next to the buffers, not read from `stemFiles` state — the load path
   *  calls prepMelody in the same breath as `setStemFiles`, a render too early
   *  for state to have caught up, and a stale path here is silently the old
   *  bug again. */
  const stemPathsRef = useRef<Record<string, string> | null>(null)
  /** The AUDIBLE stems, in lane order — which of the six the analyses use.
   *  Kept beside the paths so the file-reading path composes exactly the aux
   *  the buffer path did: silent guitar/piano lanes stay out of the vote. */
  const audibleIdsRef = useRef<string[]>([])
  /**
   * Which stems this song HAS — the question `drumsBufRef`, `bassBufRef` and
   * `instBufsRef` used to answer by existing, back when the renderer kept
   * every lane decoded for as long as the song was open. It stopped doing
   * that (docs/DESKTOP-LANE-RESIDENCY.md), and "the samples are not here" is
   * not the same answer as "this song has no drums" — one is about memory,
   * the other about the song. The inventory is the honest source.
   */
  const hasStem = useCallback((id: string) => audibleIdsRef.current.includes(id), [])
  /** Bass or any of other/guitar/piano — what the key detector votes on. */
  const hasHarmonicStems = useCallback(
    () => audibleIdsRef.current.some((id) => id !== 'vocals' && id !== 'drums'),
    []
  )
  /**
   * One lane's samples, decoded again off disk if the native graph has them.
   * Every analysis prefers the stem FILE at its own rate; this is the
   * fallback they name when that cannot be read, and it is the only thing in
   * the renderer that still asks for a whole song's worth of floats.
   */
  const laneSamples = useCallback<LaneSamples>((id) => engine.ensureTrackBuffer(id), [engine])
  const linesRef = useRef<LyricLine[] | null>(null)
  const pendingLyricsRef = useRef<Promise<unknown> | null>(null)
  const lyricsRequestRevisionRef = useRef(0)
  const lyricsRef = useRef(lyrics)
  lyricsRef.current = lyrics
  const melodyRef = useRef(melody)
  melodyRef.current = melody
  /** A saved project's stored pitch line, waiting for prepMelody to adopt it
   *  (or throw it away as the work of an older tracker). */
  const storedMelodyRef = useRef<{ info: MelodyInfo; f0: Float32Array } | null>(null)
  /** Adopt a detected key (store + display + autosave) — one implementation
   *  for every path that produces one, core or TS, combined or standalone. */
  const applyKeyRef = useRef<((pc: number, minor: boolean, exact?: boolean) => void) | null>(null)
  /** Does THIS song still owe a key? Read by the combined pass so beats and
   *  key share one child when both are owed. */
  const keyNeededRef = useRef<(() => boolean) | null>(null)
  /** The seq whose combined pass CARRIES the key — the standalone key path
   *  must stand down for it, or the early melody part races it into the
   *  single-flight (the same race the beats stash kills, on the key-only
   *  lane: a no-drums song warned "already running" and burned a duplicate
   *  harmonic decode on a machine where the core had already answered). */
  const keyCarriedBySeqRef = useRef<number | null>(null)
  /** A combined core pass prepMelody is running (or ran) for THIS song —
   *  ARMED BEFORE the pass starts, because the melody part streams out of
   *  the child seconds ahead of the final result, and applyMelody's beat
   *  block fires on it: without the promise it would spawn a SECOND combined
   *  child into the single-flight (measured: "An analysis is already
   *  running." and everything falling back to TS). The block awaits the
   *  promise instead. stems null = the pass never got that far (no binary):
   *  the block decodes its own. `beats` undefined = the core could not
   *  answer that part (TS fallback); null = the detector's own "no beat". */
  const pendingCoreAnalysisRef = useRef<{
    seq: number
    promise: Promise<{
      /** undefined = the pass never reached the lattice step (no binary): the
       *  beat block fetches its own. NO stems ride here — the in-app
       *  detectors decode lazily, per part, only when the core failed one. */
      ml: MlGrid | null | undefined
      beats: DetectedBeats | null | undefined
      key: { pc: number; minor: boolean } | undefined
      /** Whether every input the pass read (the stem inventory, the lattice) was
       *  settled by measurement: the beats it answered are only as exact as that. */
      exact: boolean
    }>
  } | null>(null)
  /** pYIN's worker while it runs — held so leaving the song can stop it. */
  const melodyWorkerRef = useRef<Worker | null>(null)
  const selectionRef = useRef(selection)
  selectionRef.current = selection
  const showCatalogRef = useRef(showCatalog)
  showCatalogRef.current = showCatalog
  const selMemReadyRef = useRef(false)
  const trainingRef = useRef(training)
  trainingRef.current = training
  const trainCfgRef = useRef(trainCfg)
  trainCfgRef.current = trainCfg
  const tracksRef = useRef(tracks)
  tracksRef.current = tracks

  /**
   * The drawing of lanes a progressive open left on their headers: measured
   * once the graph has been prepared (so the two decodes of a cold lane do
   * not compete), a group at a time, and patched into the lanes that are
   * still the ones that were asked about. The whole of it — the guards, the
   * silent-stem inventory, the solo a hidden lane would leave behind, the
   * hand-off when a folder moves — is `LaneStatisticsSession`
   * (audio/lane-statistics-session.ts); this is the window's one instance.
   */
  const statisticsRef = useRef<LaneStatisticsSession | null>(null)
  if (statisticsRef.current === null) {
    statisticsRef.current = new LaneStatisticsSession({
      measure: { api: window.singz },
      engine,
      loadSeq: () => loadSeq.current,
      tracks: () => tracksRef.current,
      // The ref moves with the update, so what the session reads next (a
      // folder move re-arms within a tick) is not a render behind what it wrote.
      setTracks: (update) => {
        tracksRef.current = update(tracksRef.current)
        setTracks(update)
      },
      dropFromInventory: (ids) => {
        audibleIdsRef.current = audibleIdsRef.current.filter((id) => !ids.includes(id))
      },
      onHidden: (ids) => setNotice(silentStemsNotice(ids)),
      onSoloStuck: (ids, error) => setNotice(t('app.native.soloNotReleased', { list: stemList(ids), error: String(error) })),
      warn: (message, error) => console.warn(message, error)
    })
  }
  const armLaneStatistics = useCallback((seq: number, groups: LaneEntry[][], hideSilent: boolean): void => {
    statisticsRef.current!.arm(seq, groups, hideSilent)
  }, [])
  /**
   * The stem inventory the analyses may read, once it is settled: every
   * pending guitar or piano has its RMS and the silent ones have left it.
   * `exact` is whether it was settled by measurement, sampled with the
   * inventory — false when a stem's statistics failed or the wait reached its
   * ceiling — and travels with the result an analysis derives from it.
   * Resolves to null when the song has changed meanwhile — the caller stops.
   * Playback and the ready state never wait.
   */
  const settledInventory = useCallback(async (seq: number): Promise<SettledInventory | null> => {
    const exact = await statisticsRef.current!.inventory.settled(seq)
    return seq === loadSeq.current ? { ids: audibleIdsRef.current, exact } : null
  }, [])

  // The coach configures the drill once — the setup follows them across songs.
  useEffect(() => {
    localStorage.setItem('singz.train', JSON.stringify(trainCfg))
  }, [trainCfg])

  // Metronome prefs follow the singer across songs too (projects override on open).
  useEffect(() => {
    localStorage.setItem('singz.met', JSON.stringify(metCfg))
  }, [metCfg])

  // Device picks follow the machine; output gain belongs to the open song.
  useEffect(() => {
    localStorage.setItem('singz.audio', JSON.stringify(audioPrefs))
  }, [audioPrefs])

  // AudioPrefs is the provider source of truth. Inject it before browser
  // events can start playback; the engine never restores a parallel mirror.
  useLayoutEffect(() => {
    engine.setNativeAudioProvider(audioPrefs.nativeAudioProvider ?? 'wasapi')
  }, [audioPrefs.nativeAudioProvider, engine])

  const [masterVol, setMasterVol] = useState(1)
  const masterVolRef = useRef({ gain: 1 })
  useEffect(() => {
    engine.setMasterVolume(masterVol)
  }, [engine, masterVol])

  // These are app-owned resources: section switches stop them immediately,
  // and renderer teardown releases the microphone plus every scheduled node.
  useEffect(
    () => () => {
      trainingCleanupCoordinator.dispose()
      trainingMic.dispose()
      trainingCues.dispose()
    },
    [trainingCleanupCoordinator, trainingCues, trainingMic]
  )

  const changeMasterVol = useCallback((v: number) => {
    const gain = sanitizeSongVolume(v)
    masterVolRef.current.gain = gain
    setMasterVol(gain)
    if (song && isProject) {
      const seq = loadSeq.current
      void window.singz.saveProjectSongVolume(song.path, gain).then(result => {
        if (seq === loadSeq.current && !result.ok) setError(result.error)
      }).catch(error => {
        if (seq === loadSeq.current) setError(error instanceof Error ? error.message : String(error))
      })
    } else {
      setDirty(true)
      setSaveState((s) => (s === 'saved' ? 'idle' : s))
    }
  }, [song, isProject])

  // Boot repair, device churn and direct Settings picks share one serialized,
  // versioned intent owner. A devicechange raised during a native route change therefore
  // repairs the pending choice, never a render-captured old preference.
  // No argument is the explicit Settings retry and rejects unless this exact
  // request confirms the current sink; null is background reconciliation.
  const reconcileOutput = useCallback(async (
    failure?: PlaybackOutputSelectionError | null
  ) => {
    const retry = failure === undefined
    let result
    try {
      result = failure
        ? await outputArbiter.repairSelectionFailure(failure)
        : await outputArbiter.reconcile()
    } catch (err) {
      // The arbiter only surfaces reconcile/repair errors that were current at
      // their physical handoff boundary. A sibling confirmation may have
      // released an older retained lease while this operation was still in
      // flight, so failure must re-establish fail-closed ownership here.
      outputRouteSafety.retainUnconfirmed()
      setOutputStatus(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? t('app.output.confirmDenied')
          : playbackOutputUnconfirmedCopy()
      )
      if (retry) throw err
      return { kind: 'unconfirmed', error: err } as const
    }
    if (result.kind === 'stale') {
      if (retry) throw new Error()
      return
    }
    outputRouteSafety.confirmCurrentRoute()
    setOutputStatus(result.kind === 'missing'
      ? t('app.output.missingDefault')
      : null)
    return result
  }, [outputArbiter, outputRouteSafety])

  useEffect(() => {
    let disposed = false
    const boot = async (): Promise<void> => {
      if (audioPrefs.outputId && !audioPrefs.nativeOutputUid) {
        try {
          const result = await outputArbiter.migrateLegacy(async (id) => {
            const platform = detectedDesktopPlatform()
            const provider = platform === 'linux' ? 'alsa' : platform === 'win32' ? (nativeProviderRef.current ?? 'wasapi') : 'coreaudio'
            const [browser, inventory] = await Promise.all([navigator.mediaDevices.enumerateDevices(), window.singz.audioHostDevices(provider)])
            if (!inventory.ok) throw new Error(inventory.error)
            return nativeOutputUidForBrowser(id, browser.filter(row => row.kind === 'audiooutput').map(row => ({ id: row.deviceId, label: row.label })), inventory.devices)
          }, audioPrefs.outputId)
          if (disposed) return
          if (result === 'missing') { setOutputStatus(`${t('app.output.missingDefault')} ${t('settings.route.retryNextStart')}`); return }
        } catch { /* normal reconciliation retains the unconfirmed warning */ }
      }
      if (!disposed) void reconcileOutput(null)
    }
    void boot()
    const onChange = (): void => void reconcileOutput(null)
    navigator.mediaDevices.addEventListener('devicechange', onChange)
    // A default-device change need not change Chromium's endpoint inventory.
    // Recheck the native route too, using the same serialized intent owner.
    let probing = false
    const timer = setInterval(() => {
      if (!engine.nativeActive || probing) return
      probing = true
      void reconcileOutput(null).finally(() => { probing = false })
    }, 2000)
    return () => {
      disposed = true
      clearInterval(timer)
      navigator.mediaDevices.removeEventListener('devicechange', onChange)
    }
  }, [engine, reconcileOutput])

  // Apply-then-commit: a pick that fails never lands in the prefs, so the
  // dropdown (valued from them) snaps back by itself.
  const changeOutput = useCallback(
    async (id: string | undefined) => {
      try {
        if (await outputArbiter.select(id)) {
          outputRouteSafety.confirmCurrentRoute()
          setOutputStatus(null)
        }
      } catch (err) {
        if (err instanceof PlaybackOutputSelectionError && !err.current) return
        const cause = err instanceof PlaybackOutputSelectionError ? err.causeValue : err
        const name = cause instanceof DOMException ? cause.name : ''
        // A current failed selection whose rollback succeeded positively
        // confirmed the committed physical route. It is therefore as
        // authoritative as a successful direct pick and may release one
        // retained unconfirmed-route owner. A stale failure never can.
        if (err instanceof PlaybackOutputSelectionError && !err.repairRequired) {
          outputRouteSafety.confirmCurrentRoute()
          setOutputStatus(name === 'NotAllowedError'
            ? t('app.output.switchDenied')
            : t('app.output.switchFailed'))
          return
        }
        // Keep the Settings route lease until the double-failure repair has
        // fully settled. The arbiter deliberately does not fire-and-forget
        // this sink write: a late repair after lease release could race the
        // preview or a newer user route.
        if (err instanceof PlaybackOutputSelectionError && err.repairRequired) {
          outputRouteSafety.retainUnconfirmed()
          setOutputStatus(playbackOutputUnconfirmedCopy())
          const repair = await reconcileOutput(err)
          if (repair?.kind === 'unconfirmed') throw repair.error
        }
      }
    },
    [outputArbiter, outputRouteSafety, reconcileOutput]
  )

  const changeNativeAudioProvider = useCallback(async (provider: 'wasapi' | 'asio') => {
    const previous = nativeProviderRef.current ?? 'wasapi'
    if (provider === previous) return
    try {
      const result = await switchPlaybackProvider(previous, provider, audioPrefs.nativeOutputUid, {
        inventory: async (current) => {
          const inventory = await window.singz.audioHostDevices(current)
          if (!inventory.ok) throw new Error(inventory.error)
          return inventory.devices
        },
        select: (id) => outputArbiter.select(id, id !== undefined || !!audioPrefs.nativeOutputUid || !audioPrefs.outputId),
        setProvider: (next) => {
          nativeProviderRef.current = next
          engine.setNativeAudioProvider(next)
          setAudioPrefs(current => sanitizeAudioPrefs({ ...current, nativeAudioProvider: next }))
        }
      })
      if (result === 'stale') return
      outputRouteSafety.confirmCurrentRoute()
      setOutputStatus(result === 'missing' ? t('app.output.missingDefault') : null)
    } catch (error) {
      if (error instanceof PlaybackOutputSelectionError && !error.current) return
      if (error instanceof PlaybackOutputSelectionError && error.repairRequired) {
        outputRouteSafety.retainUnconfirmed()
        setOutputStatus(playbackOutputUnconfirmedCopy())
        await reconcileOutput(error)
      } else {
        setOutputStatus(t('app.output.switchFailed'))
      }
    }
  }, [audioPrefs.nativeOutputUid, audioPrefs.outputId, engine, outputArbiter, outputRouteSafety, reconcileOutput])

  const changeInput = useCallback((nativeInputUid: string | undefined, inputId: string | undefined) => {
    // stored right away; PitchStrip restarts a running mic and validation
    // surfaces through micDevice when the mic next starts
    setAudioPrefs((p) => ({ ...p, nativeInputUid, inputId, inputChannel: 0 }))
  }, [])

  // The Voice strip's input select and Settings' microphone are one setting (ADR 0015).
  const voiceInputPref = useMemo(
    () => ({ uid: audioPrefs.nativeInputUid, channel: audioPrefs.inputChannel }),
    [audioPrefs.nativeInputUid, audioPrefs.inputChannel]
  )
  const chooseVoiceInput = useCallback((nativeInputUid: string, inputChannel: number) => {
    setAudioPrefs((p) => (p.nativeInputUid === nativeInputUid && (p.inputChannel ?? 0) === inputChannel ? p : { ...p, nativeInputUid, inputChannel, inputId: undefined }))
  }, [])

  const migrateNativeInput = useCallback((nativeInputUid: string) => {
    setAudioPrefs((p) => ({ ...p, nativeInputUid }))
  }, [])

  const changeInputChannel = useCallback((inputChannel: number) => {
    setAudioPrefs((p) => ({ ...p, inputChannel }))
  }, [])

  const [settingsRouteApplicationQueue] = useState(
    () => new SettingsRouteApplicationQueue()
  )
  useEffect(() => {
    const mutation = ++beatMutationSeq.current
    const songVersion = loadSeq.current
    const songEpoch = engine.songEpoch
    void engine.setBeats(beatInfo).catch((error) => {
      if (mutation !== beatMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      const accepted = engine.beats
      beatInfoRef.current = accepted
      setBeatInfo(accepted)
      setSongInfo((current) => ({ ...current, bpm: accepted?.bpm ?? null }))
      setNotice(t('app.native.beatNotApplied', { error: String(error) }))
    })
  }, [engine, beatInfo])

  useEffect(() => {
    const mutation = ++metronomeMutationSeq.current
    const songVersion = loadSeq.current
    const songEpoch = engine.songEpoch
    void engine.setMetronome(metCfg).catch((error) => {
      if (mutation !== metronomeMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      setMetCfg(engine.metronome)
      setNotice(t('app.native.metronomeNotApplied', { error: String(error) }))
    })
  }, [engine, metCfg])

  // Mirror the engine's ducked set (lane dimming + the pulsing train button).
  useEffect(
    () =>
      engine.subscribe(() => {
        setDuckedIds((prev) => {
          const next = engine.duckedStems
          return next.length === prev.length && next.every((v, i) => v === prev[i]) ? prev : next
        })
      }),
    [engine]
  )

  // Every song remembers its selection and loop arm (projects additionally
  // carry them in project.json, which wins on open). Guarded so the load-time
  // reset never clobbers the stored value before restore runs.
  useEffect(() => {
    const path = song?.path
    if (!path || !selMemReadyRef.current) return
    const key = `singz.sel:${path}`
    if (selection) {
      localStorage.setItem(key, JSON.stringify({ s: selection.s, e: selection.e, loop: loopOn }))
    } else {
      localStorage.removeItem(key)
    }
  }, [selection, loopOn, song])

  // How a released lane gets its samples back: the engine has never spoken to
  // `window.singz` and a decode helper is not the reason to start.
  useEffect(() => {
    engine.setLaneReader((path) => window.singz.readAudio(path))
    return () => engine.setLaneReader(null)
  }, [engine])

  // Warm the native addon once the library is on screen. Its first load
  // verifies the binary and, in a dev tree, fingerprints every native source
  // — and the open's lane measure is now the first thing to ask for it, where
  // the prepare-ahead used to, 400 ms after the song was already up. Measured
  // on the open's own critical path before this: the addon loaded 1.2 s after
  // the click and the measure itself took 0.45 s. Nothing waits on this; a
  // song opened inside the first second simply pays the load as it did.
  useEffect(() => {
    const timer = setTimeout(() => {
      void window.singz.desktopPlaybackCapability().catch(() => {})
    }, 800)
    return () => clearTimeout(timer)
  }, [])

  // The monitor can run with no song host. Publish only output/transport context;
  // availability remains a native inventory decision and never opens capture.
  useEffect(() => {
    if (detectedDesktopPlatform() !== 'darwin') return
    let revision = 0
    let last = ''
    let source = ''
    const publish = (force = false): void => {
      const next = JSON.stringify([engine.playing, engine.nativeActive, engine.outputDeviceId])
      if (!force && source === next) return
      source = next
      const token = ++revision
      void engine.voiceMonitorPlaybackContext().then(playbackContext => {
        if (token !== revision) return
        const key = JSON.stringify(playbackContext)
        if (key === last) return
        last = key
        return window.singz.voiceTakes.monitorAvailability({
          input: { deviceName: '', channelIndex: 0 }, contextOnly: true, playbackContext
        }).then(() => { if (token === revision) window.dispatchEvent(new Event('singz:voice-monitor-context')) })
      }).catch(() => { if (token === revision) { last = ''; source = '' } })
    }
    const refresh = (): void => publish(true)
    publish()
    const unsubscribe = engine.subscribe(publish)
    navigator.mediaDevices.addEventListener('devicechange', refresh)
    return () => { ++revision; unsubscribe(); navigator.mediaDevices.removeEventListener('devicechange', refresh) }
  }, [engine, audioPrefs.nativeOutputUid])

  useEffect(() => engine.subscribe(() => {
    setPlaying(engine.playing)
    setNativePlaybackLeaseBlocked(engine.nativeMonitorOwnsOutput)
    // Nothing here mirrors the samples — the lanes have none to mirror, and
    // that is the point (see UITrack). This is only the re-render that lets
    // the waveforms ask the engine again: once the native graph takes the
    // song they draw from `peaks`, and a Web Audio fallback that fetches the
    // lanes back gets the sample-accurate zoom returned.
    setLanesResident(engine.lanesResident)
    setEnginePlaybackError(engine.playbackError)
  }), [engine])

  useEffect(() => () => {
    void engine.teardown().catch((error) => {
      console.error('Native playback teardown remains incomplete:', error)
    })
  }, [engine])

  useEffect(() => {
    void window.singz.updateStateNow().then(setUpdate)
    return window.singz.onUpdateState(setUpdate)
  }, [])

  useEffect(() => {
    void window.singz.appVersion().then(setVer)
    void window.singz.checkEngine().then(setEngineStatus)
    // First-run setup: open when something required is missing. Otherwise,
    // once, the Qwen3-ASR offer to a machine that transcribed with whisper —
    // after a required download rather than on top of it, so a launch that
    // needs the splitter asks about that alone and this waits for the next.
    void window.singz.modelsStatus().then(async (models) => {
      if (models.some((m) => m.required && !m.present)) {
        setWizard({ models, origin: 'auto' })
        return
      }
      if (!(await window.singz.qwenOffer())) return
      setWizard({
        models,
        origin: 'manual',
        focusModel: 'qwen-asr',
        notice: t('app.wizard.qwenNotice')
      })
      void window.singz.dismissQwenOffer()
    }).finally(() => {
      void window.singz.whatsNew().then(result => { if (result.ok && result.notes) setWhatsNew(result.notes) }).finally(() => setStartupDialogsReady(true))
    })
  }, [])

  const closeWhatsNew = (): void => {
    if (whatsNew) void window.singz.dismissWhatsNew(whatsNew.version)
    setWhatsNew(null)
  }
  const openWhatsNew = (): void => {
    void window.singz.whatsNew(false).then(result => { if (result.ok && result.notes) setWhatsNew(result.notes) })
  }

  const openWizard = useCallback(async (origin: 'auto' | 'manual') => {
    const models = await window.singz.modelsStatus()
    setWizard({ models, origin })
  }, [])

  const closeWizard = useCallback(() => {
    setWizard(null)
    void window.singz.checkEngine(true).then(setEngineStatus)
  }, [])

  // body.modal-open — which pauses the background animation loops, because
  // the scrim's backdrop blur re-rasters the whole window on every change —
  // is now owned by the kit's <Modal>, ref-counted across every dialog. This
  // used to be one of two independent owners (DropScreen had the other), so
  // closing either cleared the flag while the other was still up.

  useEffect(() => {
    if (!error) return
    const t = setTimeout(() => setError(null), 7000)
    return () => clearTimeout(t)
  }, [error])

  useEffect(() => {
    if (!notice) return
    const t = setTimeout(() => setNotice(null), 6000)
    return () => clearTimeout(t)
  }, [notice])

  const openAudioSettings = useCallback((): boolean => {
    if (trainingCleanupCoordinator.blocksAudio) {
      setNotice(trainingCleanupSettingsBlockedCopy())
      return false
    }
    setShowSettings(true)
    return true
  }, [trainingCleanupCoordinator])
  const openAudioSettingsRef = useRef(openAudioSettings)
  openAudioSettingsRef.current = openAudioSettings

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code === 'Comma' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        openAudioSettingsRef.current()
        return
      }
      const modalOpen = document.body.classList.contains('modal-open') ||
        Boolean(document.querySelector('[role="dialog"]'))
      if (blocksSongTransportShortcut(e.target, e.code, modalOpen)) return
      // Song transport shortcuts never leak into the training section. The
      // exercise owns Space/arrow semantics while it is visible.
      if (appSectionRef.current !== 'songs') return
      if (engine.playbackError && ['Space', 'ArrowLeft', 'ArrowRight'].includes(e.code)) return
      if (e.code === 'Escape') {
        if (showCatalogRef.current) {
          setShowCatalog(false)
          return
        }
        if (selectionRef.current) {
          regionMutationSeq.current++
          setSelection(null)
          setSaveState((st) => (st === 'saved' ? 'idle' : st))
          return
        }
        setKaraoke(false)
        localStorage.setItem('singz.karaoke', '0')
      } else if (e.code === 'Space') {
        e.preventDefault()
        activatableAncestor(e.target)?.blur()
        togglePlayRef.current()
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault()
        engine.seekBy(-5)
      } else if (e.code === 'ArrowRight') {
        e.preventDefault()
        engine.seekBy(5)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [engine])

  const loadPath: (path: string) => Promise<void> = useCallback(
    async (path: string) => {
      const request=songLoadRequests.current.begin()
      // Validate/register first: an invalid drop must not tear down a live
      // exercise. Every successful file/project entry point then converges on
      // the same synchronous runtime revocation before loading begins.
      const reg = await window.singz.registerSource(path)
      if(!songLoadRequests.current.isLatest(request))return
      if(!reg.ok){continueAfterSourceRegistration(reg,()=>{},setError);return}
      if(!songLoadRequests.current.acceptIfLatest(request))return
      if (engine.duration === 0) {
        const error = await (await loadRetainedAudio()).releaseRetainedPlayback(() => songLoadRequests.current.isAccepted(request))
        if (!songLoadRequests.current.isAccepted(request)) return
        if (error) { setError(error); return }
      }
      if (appSectionRef.current === 'training') {
        // Registration proves the source is valid before foreground cleanup.
        // Continue this invocation with its original request token after the
        // app-shell lease confirms release. A newer valid load replaces this
        // pending intent without an older continuation minting a fresh token.
        if(!songLoadRequests.current.isAccepted(request))return
        const confirmed = await awaitTrainingCleanupExit(
          trainingCleanupCoordinator,
          () => songLoadRequests.current.isAccepted(request),
          () => {
            appSectionRef.current = 'songs'
            setAppSection('songs')
          }
        )
        if(!confirmed||!songLoadRequests.current.isAccepted(request))return
      }
      continueAfterSourceRegistration(reg,()=>stopTrainingForSongLoad({
        pauseSong: () => engine.pause(),
        cancelCues: () => trainingCues.cancel(),
        stopMicrophone: () => trainingMic.stop(),
        clearMicrophoneDevice: () => setMicDevice(null),
        endTrainingState: () => dispatchDesktopTraining({ type: 'end-for-song-load' })
      }),setError)
      appSectionRef.current = 'songs'
      setAppSection('songs')
      setShowCatalog(false)
      const seq = ++loadSeq.current
      unavailableCustom.current.reset(seq)
      if (splitRunRef.current) splitRunRef.current.cancelled = true
      splitRunRef.current = null
      // Native goes first: every control reset below would otherwise be a
      // structural rebuild of the song being left (and a failed one rolls
      // that song's grid into this one).
      engine.retireForSongSwitch()
      await window.singz.cancelSeparation()
      vocalSplitRequestsRef.current.cancel()
      await window.singz.cancelVocalSplit()
      if(!songLoadRequests.current.isAccepted(request)||seq!==loadSeq.current)return
      setPendingLeadVocal(null)
      if(!songLoadRequests.current.isAccepted(request)||seq!==loadSeq.current)return
      await window.singz.cancelLyrics()
      if(!songLoadRequests.current.isAccepted(request)||seq!==loadSeq.current)return
      setSep(null)
      setSplit(false)
      setStemFiles(null)
      setError(null)
      setEnginePlaybackError(null)
      setFailedOpenError(null)
      setFailedOpenPath(null)
      setNotice(null)
      setKaraoke(false)
      setLyrics({ status: 'idle' })
      setMelody({ status: 'none' })
      setMelodyInfo(null)
      storedMelodyRef.current = null
      // pYIN takes seconds; whatever it is still chewing on belongs to the song
      // being left, not the one arriving.
      melodyWorkerRef.current?.terminate()
      melodyWorkerRef.current = null
      void window.singz.cancelAnalyzeNative() // the core's children die with the song too
      vocalsSecondsRef.current = null
      stemPathsRef.current = null
      audibleIdsRef.current = []
      setSongInfo({ key: null, bpm: null })
      setBeatInfo(null)
      setKeyInfo(null)
      keyInfoRef.current = null
      preferRef.current = 'auto'
      setTranspose(0)
      void engine.setTranspose(0)
      setTempoRate(1)
      void engine.setTempo(1)
      selMemReadyRef.current = false
      setSelection(null)
      setLoopOn(false)
      setTraining(false)
      trainingRef.current = false // openKaraoke may consult it before the render flushes
      // A pan or zoom still waiting for its frame was asked of the song being left.
      viewSteps.cancel()
      setView(null)
      setDirty(false)
      setSaveState('idle')
      setPhase('loading')
      loadStepsRef.current = { t0: performance.now(), rows: [] }
      /** Report one step of this open — recorded for `__test.loadSteps()` and
       *  shown on the drop screen. Silent once another song has been asked
       *  for, like every other write in this function. */
      const mark = (msg: string, frac: number): void => {
        if (seq !== loadSeq.current) return
        loadStepsRef.current.rows.push({
          ms: Math.round(performance.now() - loadStepsRef.current.t0),
          frac,
          msg
        })
        setLoadProgress({ msg, frac })
      }
      mark(t('app.load.opening'), 0)
      setSong(createLoadedSongIdentity(reg.path,reg.name,`song-load-${seq}`))
      setSourceMissing(Boolean(reg.project?.sourceMissing))
      setIsProject(Boolean(reg.project))
      setLeadVocalSeparated(reg.project?.settings.leadVocalSeparated === true)
      const savedVolume = sanitizeSongVolume(reg.project?.settings.masterVolume)
      masterVolRef.current = { gain: savedVolume }
      setMasterVol(savedVolume)
      engine.setMasterVolume(savedVolume)
      setInLibrary(reg.project?.inLibrary ?? true)
      setProjectDir(reg.project?.dir ?? null)
      setEditName(null)
      setShowProjects(false)
      setShowCatalog(false)
      /** The project's added tracks as lanes, read by header like the stems
       *  (measured where the core can); a missing or unreadable one is dropped
       *  with a notice, and only that track. Their statistics are owed in
       *  `pending`, for armLaneStatistics once the lanes are loaded. */
      const decodeCustom = async (
        defs: CustomTrack[] | undefined,
        fresh: Map<string, AudioBuffer>,
        host: LaneMeasureHost,
        requiredLanes: { id: string; path: string }[]
      ): Promise<{ tracks: UITrack[]; pending: LaneEntry[] }> => {
        const out: UITrack[] = []
        const pending: LaneEntry[] = []
        if (!defs || defs.length === 0) return { tracks: out, pending }
        const { reads, heads, superseded } = await readOptionalLanes(
          defs.map((c) => ({ id: c.id, path: c.file })),
          async (path) => engine.decode(await window.singz.readAudio(path)),
          host,
          requiredLanes,
          { progressive: true }
        )
        if (superseded || seq !== loadSeq.current) return { tracks: out, pending }
        unavailableCustom.current.retain(seq, defs, defs.filter(c => !reads.has(c.id) && !heads.has(c.id)).map(c => c.id))
        for (const c of defs) {
          const read = reads.get(c.id) ?? heads.get(c.id)
          if (!read) {
            setNotice(t('app.load.laneMissing', { label: c.label }))
            continue
          }
          if ('buffer' in read && read.buffer) fresh.set(c.id, read.buffer)
          out.push(makeTrack(c.id, read, {
            label: c.label,
            color: c.color,
            custom: { file: c.file },
            sourcePath: c.file
          }))
          if (!('peaks' in read)) pending.push({ id: c.id, path: c.file })
        }
        return { tracks: out, pending }
      }
      /** Re-apply a project's saved mute/solo/volume to whichever lanes it has. */
      const applySavedMix = (lanes: UITrack[], saved?: ProjectSettings['tracks']): void => {
        for (const t of lanes) {
          const s = saved?.[t.id]
          if (!s) continue
          t.muted = s.muted
          t.solo = s.solo
          t.volume = s.volume
          engine.setMuted(t.id, s.muted)
          engine.setSolo(t.id, s.solo)
          engine.setVolume(t.id, s.volume)
        }
      }
      let projectGraphModule: typeof import('./audio/desktop-project-graph') | null = null
      try {
        projectGraphModule = reg.project
          ? await import('./audio/desktop-project-graph')
          : null
        if (seq !== loadSeq.current || !songLoadRequests.current.isAccepted(request)) return
        const loadedGraph = reg.project && projectGraphModule
          ? await projectGraphModule.loadDesktopProjectGraph(
              () => window.singz.readProjectGraph(reg.path),
              () => seq === loadSeq.current && songLoadRequests.current.isAccepted(request)
            )
          : { accepted: true as const, graphDocument: null }
        if (!loadedGraph.accepted) return
        const graphDocument = loadedGraph.graphDocument
        // Saved project with stems: load them directly and restore settings.
        if (reg.project?.stems) {
          let proj = reg.project
          if ((proj.formatVersion ?? 1) < 2) {
            // Native playback opens the files at Play, rather than retaining
            // decoded buffers. Finish compaction before adopting its paths:
            // background migration could otherwise unlink a WAV between the
            // open and the first native prepare. Refresh even after a partial
            // upgrade so only stems that actually moved get FLAC paths.
            await window.singz.upgradeProject(proj.dir)
            if (seq !== loadSeq.current) return
            const refreshed = await window.singz.registerSource(reg.path)
            if (seq !== loadSeq.current) return
            if (!refreshed.ok || !refreshed.project?.stems) {
              throw new Error(t('library.engine.songUnreadable'))
            }
            proj = refreshed.project
          }
          const stems = proj.stems as Record<string, string>
          const rawOrder = orderedStems(stems)
          /* All six at once, deliberately — the phones fetch theirs one after
             another and pay six times over for it. Which is why counting
             completions here would be theatre: they finish within a few
             milliseconds of each other after one long wait, so the bar would
             sit still for a second and then leap. The read is one opaque
             step and it is reported as one, easing toward its share and never
             reaching it until the stems are really in.

             The read is the core's measure when native playback will play
             this song (audio/lane-measure.ts) and Chromium's decode otherwise
             — the measure hands back the length, the picture and the
             silent-lane test off the files and keeps no samples, which is
             what "Reading the stems" used to spend its seconds decoding. A
             stem that can be neither measured nor decoded sinks the open,
             exactly as a stem that would not decode always has. */
          const reading = creepUntil(mark, t('app.load.readingStems'), 0.05, 0.58, 1400)
          let reads: Map<string, LaneRead | LaneHead>
          // Stems are required. Optional custom tracks are admitted separately
          // so one unsupported extra cannot prevent the project from opening.
          const host: LaneMeasureHost = {
            api: window.singz,
            applies: await desktopLaneMeasureApplies([
              ...rawOrder.map((st) => ({ id: st, path: stems[st] }))
            ])
          }
          try {
            const read = await readLanes(
              rawOrder.map((st) => ({ id: st, path: stems[st] })),
              async (path) => engine.decode(await window.singz.readAudio(path)),
              host,
              // The open waits for each stem's HEADER (its length, and that
              // it can be read at all) and for nothing else: the drawing and
              // the silent-lane test follow (armLaneStatistics below), so a
              // lane whose bytes are slow to arrive no longer holds the song.
              { progressive: true }
            )
            if (read.superseded) return
            // Healthy native song: the core measured at least one lane, so native
            // playback and analysis own it and any renderer PCM decode from here
            // on is logged by the decode guard (audio/decode-guard.ts).
            setNativeSongHealthy(read.heads.size > 0 || [...read.reads.values()].some((r) => r.buffer === null))
            const missing = rawOrder.find((st) => !read.reads.has(st) && !read.heads.has(st))
            if (missing) throw read.errors.get(missing) ?? new Error(`${missing} could not be read`)
            reads = new Map<string, LaneRead | LaneHead>([...read.reads, ...read.heads])
          } finally {
            reading.stop()
          }
          if (seq !== loadSeq.current) return
          mark(t('app.load.drawingWaveforms'), 0.62)
          const order = audibleStems(rawOrder, reads)
      const hidden = rawOrder.filter((st) => !order.includes(st))
      if (hidden.length > 0) setNotice(silentStemsNotice(hidden))
          // Tracks the singer added themselves are read after the stems and
          // sit below them; one that can no longer be read must not sink the
          // song. Whatever samples Chromium decoded travel to the engine in
          // their own map and stop there; the lanes carry only what the
          // screen needs, and a measured lane has no samples anywhere.
          const fresh = new Map<string, AudioBuffer>()
          for (const s of order) {
            const read = reads.get(s)
            if (read && 'buffer' in read && read.buffer) fresh.set(s, read.buffer)
          }
          const custom = await decodeCustom(proj.settings.custom, fresh, host, order.map(id => ({ id, path: stems[id] })))
          const lanes = [
            ...order.map((s) => makeTrack(s, reads.get(s)!, { sourcePath: stems[s] })),
            ...custom.tracks
          ]
          if (seq !== loadSeq.current) return
          mark(t('app.load.startingPlayback'), 0.9)
          engine.load(
            lanes.map((t) => ({ id: t.id, buffer: fresh.get(t.id) ?? null, duration: t.duration, path: t.sourcePath })),
            { graphDocument }
          )
          applySavedMix(lanes, proj.settings.tracks)
          setTracks(lanes)
          // The drawing of every lane the open took by its header, behind the
          // graph's prepare: the stems first, the added tracks after them.
          armLaneStatistics(seq, [
            order.filter((id) => reads.get(id) && !('peaks' in reads.get(id)!)).map((id) => ({ id, path: stems[id] })),
            custom.pending
          ], true)
          setSplit(true)
          setStemFiles(stems)
          setIsProject(true)
          vocalsSecondsRef.current = reads.get('vocals')?.duration ?? null
          stemPathsRef.current = stems
          audibleIdsRef.current = order
          // Restore training BEFORE karaoke may reopen: its auto-mute must
          // know training governs the vocals (the ref is set synchronously —
          // state alone would land a render too late).
          const savedTraining = proj.settings.training
          if (savedTraining) {
            setTrainCfg(sanitizeTraining(savedTraining))
            if (savedTraining.on === true) {
              setTraining(true)
              trainingRef.current = true
            }
          }
          // The saved analysis is restored BEFORE karaoke may reopen: adopting
          // a stored pitch line is synchronous, and it asks in the same breath
          // whether this song still needs its beat grid tracked. The refs are
          // assigned by hand for the same reason training's is — state alone
          // would land a render too late, and the answer would be "no grid
          // saved, track it again" on every open.
          const bg = sanitizeBeatInfo(proj.settings.beat)
          beatInfoRef.current = bg
          // A stored key with the current stamp fills the info card before the
          // stems even decode; any other stamp re-estimates in applyMelody.
          const kg = sanitizeKeyInfo(proj.settings.key)
          keyInfoRef.current = kg
          setKeyInfo(kg)
          const restoredKey =
            kg && !analysisIsStale(kg.detVersion, KEY_DETECT_VERSION) ? { pc: kg.pc, minor: kg.minor } : null
          if (bg || restoredKey) {
            if (bg) setBeatInfo(bg)
            setSongInfo({ key: restoredKey, bpm: bg?.bpm ?? null })
          }
          const md = decodeMelody(proj.settings.melody)
          storedMelodyRef.current = md
          setMelodyInfo(md?.info ?? null)
          if (localStorage.getItem('singz.karaoke') === '1') openKaraokeRef.current?.()
          else prepMelodyRef.current?.()
          const st = proj.settings.transpose ?? 0
          setTranspose(st)
          void engine.setTranspose(st)
          const tr = proj.settings.tempo ?? 1
          setTempoRate(tr)
          void engine.setTempo(tr)
          if (proj.settings.metronome) {
            const saved = sanitizeMetronome(proj.settings.metronome)
            // The click and the count-in belong to the song; the grid lines are
            // how the singer looks at any song — opening one saved before the
            // view existed must not switch them off underneath them.
            setMetCfg((cur) => ({ ...saved, grid: cur.grid }))
          }
          // Keeps the singer's zoom, anchored where the song starts — see
          // viewForOpen for the three symptoms that came of doing otherwise.
          const openView = viewForOpen(proj.settings.view)
          if (openView) setView(openView)
          const sel = proj.settings.selection
          if (sel && Number.isFinite(sel.s) && Number.isFinite(sel.e) && sel.e - sel.s > 0.05) {
            setSelection({ s: Math.max(0, sel.s), e: sel.e })
          }
          if (proj.settings.loop === true) setLoopOn(true)
          selMemReadyRef.current = true
          setSaveState('saved')
          mark('open', 1)
          setPhase('ready')
          setLoadProgress(null)
          void prepLyricsRef.current?.()
          return
        }

        const buf = await window.singz.readAudio(reg.path)
        const audio = await engine.decode(buf)
        if (seq !== loadSeq.current) return
        // A project saved before it was ever split has no stems, but it can
        // still carry tracks the singer added — those lanes come back here.
        const fresh = new Map<string, AudioBuffer>([['original', audio]])
        // The full mix is decoded whatever the gate says (a split needs its
        // samples), but the gate for the added tracks still counts it: an
        // mp3 original beside FLAC customs is a song native will refuse.
        const rawHost: LaneMeasureHost = {
          api: window.singz,
          applies: await desktopLaneMeasureApplies([
            { id: 'original', path: reg.path }
          ])
        }
        if (seq !== loadSeq.current) return
        const custom = await decodeCustom(reg.project?.settings.custom, fresh, rawHost, [{ id: 'original', path: reg.path }])
        const lanes = [
          makeTrack('original', laneReadFromBuffer(audio), { sourcePath: reg.path }),
          ...custom.tracks
        ]
        if (seq !== loadSeq.current) return
        engine.load(
          lanes.map((t) => ({ id: t.id, buffer: fresh.get(t.id) ?? null, duration: t.duration, path: t.sourcePath })),
          { graphDocument }
        )
        applySavedMix(lanes, reg.project?.settings.tracks)
        setTracks(lanes)
        armLaneStatistics(seq, [custom.pending], false)
        try {
          const mem = JSON.parse(localStorage.getItem(`singz.sel:${reg.path}`) ?? 'null') as {
            s: number
            e: number
            loop?: boolean
          } | null
          if (mem && Number.isFinite(mem.s) && Number.isFinite(mem.e) && mem.e - mem.s > 0.05) {
            setSelection({ s: Math.max(0, mem.s), e: mem.e })
            if (mem.loop === true) setLoopOn(true)
          }
        } catch {
          /* corrupt entry — ignore */
        }
        selMemReadyRef.current = true
        mark('open', 1)
        setPhase('ready')
        setLoadProgress(null)
        // Look for lyrics right away (cache/online only — never triggers the
        // model download without consent), so karaoke opens with answers ready.
        void prepLyricsRef.current?.()
      } catch (err) {
        console.error('song load failed:', err) // E2E drivers read this; the toast hides the cause
        if (seq !== loadSeq.current) return
        setLoadProgress(null)
        setPhase('empty')
        statisticsRef.current?.retire() // no song is open: nothing of the last one stays owed
        setSong(null)
        setTracks([])
        const failure = (err as { failure?: import('./audio/native-playback-failure').DesktopNativePlaybackFailure })?.failure
        if (failure) {
          setFailedOpenPath(path)
          setFailedOpenError({ reason: 'toggle', code: 'playback-failure', provider: null,
            message: failure.detail, cause: err, failure, userInitiated: true })
          return
        }
        setError(
          projectGraphModule !== null &&
          err instanceof projectGraphModule.DesktopProjectGraphLoadError
            ? t('app.load.graphError', { message: err.message })
            : t('app.load.decodeFailed')
        )
      }
    },
    [engine, armLaneStatistics, trainingCleanupCoordinator, trainingCues, trainingMic]
  )

  const loadFile = useCallback(
    async (file: File) => {
      const path = window.singz.pathForFile(file)
      if (!path) {
        setError(t('app.file.resolveFailed'))
        return
      }
      await loadPath(path)
    },
    [loadPath]
  )

  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean => Boolean(e.dataTransfer?.types.includes('Files'))
    const onDragOver = (e: DragEvent): void => e.preventDefault()
    const onDragEnter = (e: DragEvent): void => {
      e.preventDefault()
      if (hasFiles(e)) setDragDepth((d) => d + 1)
    }
    const onDragLeave = (e: DragEvent): void => {
      e.preventDefault()
      setDragDepth((d) => Math.max(0, d - 1))
    }
    const onDrop = (e: DragEvent): void => {
      e.preventDefault()
      setDragDepth(0)
      const file = e.dataTransfer?.files?.[0]
      if (file) void loadFile(file)
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [loadFile])

  /**
   * Swap the engine's lane set — adding, removing or replacing a lane rebuilds
   * every source. engine.load() hands back fresh lanes (unmuted, full volume),
   * so each lane's mixer state is re-applied here, and the playhead and
   * whether it was playing survive the swap.
   */
  const loadLanes = useCallback(
    (list: UITrack[], fresh?: Map<string, AudioBuffer>) => {
      const position = engine.position
      const play = engine.playing
      // A lane already in the engine keeps the samples it has — which may be
      // none, if the native graph took them; the engine reads its file again
      // when something needs them. Only lanes decoded just now bring audio.
      // Read before `load`, which replaces the engine's lane set.
      const inputs = list.map((t) => ({
        id: t.id,
        buffer: fresh?.get(t.id) ?? engine.getTrackBuffer(t.id),
        duration: t.duration,
        path: t.sourcePath
      }))
      engine.load(inputs, { position, play })
      for (const t of list) {
        if (t.muted) engine.setMuted(t.id, true)
        if (t.solo) engine.setSolo(t.id, true)
        if (t.volume !== 1) engine.setVolume(t.id, t.volume)
      }
      setTracks(list)
    },
    [engine]
  )

  const splitIsCurrent = useCallback((run: SplitRun): boolean =>
    splitRunRef.current === run && !run.cancelled && run.seq === loadSeq.current, [])

  const showSplitProgress = useCallback((run: SplitRun, phase: 'stems' | 'vocals', percent: number,
    stage: SeparationProgress['stage'] = 'separating'): void => {
    if (!splitIsCurrent(run)) return
    run.phase = phase
    setSep(splitProgress(run.mode, phase, percent, stage))
  }, [splitIsCurrent])

  const startSplit = useCallback(async (run: SplitRun): Promise<boolean> => {
    if (!song) return false
    const current = (): boolean => splitIsCurrent(run)
    const checked = <T,>(operation: Promise<T>): Promise<T> => checkedSplit(current, operation)
    const status = await checked(window.singz.checkEngine(true))
    setEngineStatus(status)
    if (!status.ok) {
      if (status.needsModels) {
        const models = await checked(window.singz.modelsStatus())
        setWizard({ models, origin: 'manual', focusModel: 'gpu-splitter' })
      } else setShowSetup(true)
      return false
    }
    // Some engines want a plain 44.1k WAV — render it from the decoded
    // audio so any source format/sample-rate works.
    //
    // The samples are FETCHED here rather than assumed. This leg used to be
    // guarded by `originalBufRef.current` being non-null, which meant two
    // things at once: "this song's full mix is decoded" and "a PCM hand-off
    // is possible". Now that the renderer lets its decode go to the native
    // graph, the first can be false while the second is still true — and the
    // old guard would then skip `provideSplitInput` ENTIRELY: no PCM, no
    // error, a split running without the input it asked for. The song is on
    // disk, right here in `song.path`, so the honest answer to "the samples
    // are not resident" is to read them again.
    if (status.needsPcm) {
      let orig = engine.getTrackBuffer('original')
      if (!orig) {
        try {
          // `readAudio` throws on a path main has not authorized, so it
          // belongs inside the try with the decode.
          orig = await checked(engine.decode(await checked(window.singz.readAudio(song.path))))
        } catch (err) {
          if (!current()) return false
          console.error('split: could not re-read the song for PCM hand-off:', err)
          setError(t('app.split.rereadFailed'))
          return false
        }
      }
      const off = new OfflineAudioContext(2, Math.ceil(orig.duration * 44100), 44100)
      const src = off.createBufferSource()
      src.buffer = orig
      src.connect(off.destination)
      src.start()
      const rendered = await checked(off.startRendering())
      await checked(window.singz.provideSplitInput(
        song.path,
        rendered.getChannelData(0),
        rendered.numberOfChannels > 1 ? rendered.getChannelData(1) : rendered.getChannelData(0)
      ))
    }
    showSplitProgress(run, 'stems', 0, 'preparing')
    const unsub = window.singz.onSeparationProgress(p => showSplitProgress(run, 'stems', p.percent, p.stage))
    const res = await checked(window.singz.separate(song.path).finally(unsub))
    if (!res.ok) {
      if (!res.cancelled) setError(res.error)
      return false
    }
    showSplitProgress(run, 'stems', 100, 'loading-stems')
    const seq = run.seq
    let stoppedAnalysis = false
    let stoppedLyrics = false
    const retryLyrics = (): void => restartPendingLyrics(stoppedLyrics,
      () => { lyricsRef.current = { status: 'idle' }; setLyrics({ status: 'idle' }) },
      () => { void prepLyricsRef.current?.() })
    try {
      const stems = res.stems as Record<string, string>
      const rawOrder = orderedStems(stems)
      // Read like an open: measured by the core where native will play them,
      // decoded otherwise. A stem that can be neither fails the split's
      // loading step, as a stem that would not decode always has.
      const kept = tracksRef.current.filter((t) => t.custom && t.sourcePath)
      const stemRead = await checked(readLanes(
        rawOrder.map((s) => ({ id: s, path: stems[s] })),
        async (path) => engine.decode(await window.singz.readAudio(path)),
        {
          api: window.singz,
          // New stems are required; unsupported custom tracks are dropped below.
          applies: await checked(desktopLaneMeasureApplies([
            ...rawOrder.map((s) => ({ id: s, path: stems[s] }))
          ]))
        },
        // Headers only, as an open: the drawing follows (armLaneStatistics).
        { progressive: true }
      ))
      const { errors, superseded } = stemRead
      if (superseded) throw new Error('the split was superseded by another open')
      const reads = new Map<string, LaneRead | LaneHead>([...stemRead.reads, ...stemRead.heads])
      const missing = rawOrder.find((s) => !reads.has(s))
      if (missing) throw errors.get(missing) ?? new Error(`${missing} could not be read`)
      const order = audibleStems(rawOrder, reads)
      const optional = await checked(readOptionalLanes(
        kept.map(track => ({ id: track.id, path: track.sourcePath! })),
        async path => engine.decode(await window.singz.readAudio(path)),
        { api: window.singz },
        order.map(id => ({ id, path: stems[id] })),
        { progressive: true }
      ))
      if (optional.superseded) throw new Error('the split was superseded by another open')
      for (const track of kept) {
        if (optional.errors.has(track.id)) setNotice(t('app.load.laneMissing', { label: laneLabel(track) }))
      }
      // The stems replace the full-mix lane; admitted custom tracks stay.
      const fresh = new Map<string, AudioBuffer>()
      for (const s of order) {
        const read = reads.get(s)
        if (read && 'buffer' in read && read.buffer) fresh.set(s, read.buffer)
      }
      // A cached re-split can finish while analysis of the previous vocals
      // is still running. Settle shared children before changing ownership;
      // no old callback may publish against the replacement lanes.
      stoppedAnalysis = true
      await checked(window.singz.cancelAnalyzeNative())
      if (lyricsRef.current.status === 'loading') {
        stoppedLyrics = true
        ++lyricsRequestRevisionRef.current
        await checked(settleCancelledLyrics(
          () => window.singz.cancelLyrics(), pendingLyricsRef.current
        ))
      }
      // Commit synchronously after the final cancellation check.
      unavailableCustom.current.advance(run.seq, loadSeq.current + 1)
      run.seq = ++loadSeq.current
      unavailableCustom.current.retain(run.seq, kept.map(t => ({
        id: t.id, label: t.label, color: t.color, file: t.custom!.file
      })), optional.errors.keys())
      melodyWorkerRef.current?.terminate()
      melodyWorkerRef.current = null
      pendingCoreAnalysisRef.current = null
      keyCarriedBySeqRef.current = null
      loadLanes(
        [
          ...order.map((s) => makeTrack(s, reads.get(s)!, { sourcePath: stems[s] })),
          ...tracksRef.current.filter((t) => t.custom && !optional.errors.has(t.id))
        ],
        fresh
      )
      // The new stems' drawing, and any kept track's that this swap found
      // still unmeasured: the open's own scan was cancelled by this one's
      // probes (and would be discarded by the new load seq anyway), so the
      // statistics are asked for again under it.
      armLaneStatistics(run.seq, [
        order.filter((id) => !('peaks' in reads.get(id)!)).map((id) => ({ id, path: stems[id] })),
        tracksRef.current
          .filter((t) => t.custom && t.measuring && t.sourcePath && !optional.errors.has(t.id))
          .map((t) => ({ id: t.id, path: t.sourcePath! }))
      ], true)
      setStemFiles(stems)
      setSplit(true)
      // Fresh stems in an open project are unsaved content.
      setDirty(true)
      setSaveState((st) => (st === 'saved' ? 'idle' : st))
      vocalsSecondsRef.current = reads.get('vocals')?.duration ?? null
      stemPathsRef.current = stems
      audibleIdsRef.current = order
      // These are different stems than any line already on screen was tracked
      // from (re-splitting an open project), so that line — and the stored one
      // it came from — is retired here rather than left to be saved as this
      // song's melody. The ref goes with it: prepMelody consults it below,
      // before the render.
      setMelody({ status: 'none' })
      melodyRef.current = { status: 'none' }
      setMelodyInfo(null)
      storedMelodyRef.current = null
      // Analyze right away (melody, key, bpm) so karaoke opens warm and the
      // bpm box fills in without a trip through karaoke mode. If karaoke was
      // open last session, reopen it.
      run.stemsLoaded = true
      setAnalysisAutoSave(false)
      retryLyrics()
      if (run.mode === 'stems') {
        if (localStorage.getItem('singz.karaoke') === '1') openKaraokeRef.current?.()
        else prepMelodyRef.current?.()
      }
      return true
    } catch (error) {
      // Cancellation during preparation keeps the original lanes usable.
      // A song switch owns its own recovery and must never be touched here.
      if (splitRunRef.current === run && seq === loadSeq.current) {
        retryLyrics()
        if (stoppedAnalysis && melodyRef.current.status === 'computing') {
          melodyWorkerRef.current?.terminate()
          melodyWorkerRef.current = null
          pendingCoreAnalysisRef.current = null
          keyCarriedBySeqRef.current = null
          setMelody({ status: 'none' }); melodyRef.current = { status: 'none' }
          prepMelodyRef.current?.()
        }
      }
      if (!current()) return false
      throw error instanceof SplitCancelled ? error : new Error(t('app.split.loadStemsFailed'))
    }
  }, [song, engine, loadLanes, armLaneStatistics, splitIsCurrent, showSplitProgress])

  const splitBackingVocals = useCallback(async (run: SplitRun) => {
    const path = stemPathsRef.current?.vocals
    if (!path || !splitIsCurrent(run)) return
    const seq = loadSeq.current
    const requestCurrent = vocalSplitRequestsRef.current.begin()
    const current = (): boolean => requestCurrent() && splitIsCurrent(run)
    showSplitProgress(run, 'vocals', 0)
    let stoppedAnalysis = false
    let stoppedLyrics = false
    const retryLyrics = (): void => restartPendingLyrics(stoppedLyrics,
      () => { lyricsRef.current = { status: 'idle' }; setLyrics({ status: 'idle' }) },
      () => { void prepLyricsRef.current?.() })
    const off = window.singz.onVocalSplitProgress(p => { if (current()) showSplitProgress(run, 'vocals', p) })
    try {
      await runVocalSplitRequest(current, {
        separate: () => window.singz.splitVocals(path),
        modelsRequired: async (ids) => {
          const models = await window.singz.modelsStatus()
          if (!current()) return
          setWizard({ models, origin: 'manual', focusModel: ids[0] })
        },
        read: file => { showSplitProgress(run, 'vocals', 100, 'loading-stems'); return window.singz.readAudio(file) },
        decode: bytes => engine.decode(bytes),
        prepare: async checked => {
          stoppedAnalysis = true
          await checked(window.singz.cancelAnalyzeNative())
          if (lyricsRef.current.status === 'loading') {
            stoppedLyrics = true
            // Disown progress/results now, before the old child exits. Await
            // its actual request settlement even if this split is cancelled
            // meanwhile, so recover cannot restart into Transcriber.busy.
            ++lyricsRequestRevisionRef.current
            await checked(settleCancelledLyrics(
              () => window.singz.cancelLyrics(), pendingLyricsRef.current
            ))
          }
        },
        commit: (result, lead, backing) => {
          // No await after this point: cancellation cannot interleave halfway
          // through publishing the new lanes and retiring the old analyses.
          unavailableCustom.current.advance(run.seq, loadSeq.current + 1)
          run.seq = ++loadSeq.current
          melodyWorkerRef.current?.terminate()
          melodyWorkerRef.current = null
          pendingCoreAnalysisRef.current = null
          keyCarriedBySeqRef.current = null
          const taken = new Set([
            ...tracksRef.current.map(t => t.id),
            ...unavailableCustom.current.forSave(run.seq, []).map(t => t.id)
          ])
          // customTrackId's argument seeds the generated file/lane id — kept in
          // English on purpose (see rule 6: not translated, unlike the label below)
          const id = customTrackId('Backing vocals', taken)
          const original = tracksRef.current.find(t => t.id === 'vocals')
          const guide = makeTrack('vocals', laneReadFromBuffer(lead), { sourcePath: result.lead })
          if (original) { guide.muted = original.muted; guide.solo = original.solo; guide.volume = original.volume }
          const harmony = makeTrack(id, laneReadFromBuffer(backing), {
            // English on purpose: the label is saved into project.json and
            // synced — laneLabel() translates it on screen
            label: BACKING_VOCALS_LABEL, color: CUSTOM_COLORS[0],
            custom: { file: result.backing }, sourcePath: result.backing
          })
          const lanes = [...tracksRef.current.map(t => t.id === 'vocals' ? guide : t), harmony]
          loadLanes(lanes, new Map([['vocals', lead], [id, backing]]))
          // The seq moved just above, so the open's own statistics scan no
          // longer applies to this song: any lane still on its header (a
          // singer who splits inside the open's pending window) is asked
          // about again under the new one.
          armLaneStatistics(run.seq, [
            lanes.filter(t => t.measuring && t.sourcePath).map(t => ({ id: t.id, path: t.sourcePath! }))
          ], true)
          const stems = { ...stemPathsRef.current, vocals: result.lead }
          stemPathsRef.current = stems
          setStemFiles(stems)
          vocalsSecondsRef.current = lead.duration
          setPendingLeadVocal(result.lead)
          setLeadVocalSeparated(true)
          setDirty(true)
          setSaveState('idle')
          setMelody({ status: 'none' }); melodyRef.current = { status: 'none' }
          setMelodyInfo(null); storedMelodyRef.current = null
          setAnalysisAutoSave(false)
          setNotice(t('app.split.backingReady'))
          retryLyrics()
          prepMelodyRef.current?.()
        },
        recover: () => {
          if (seq !== loadSeq.current) return
          retryLyrics()
          if (stoppedAnalysis && melodyRef.current.status === 'computing') {
            melodyWorkerRef.current?.terminate()
            melodyWorkerRef.current = null
            pendingCoreAnalysisRef.current = null
            keyCarriedBySeqRef.current = null
            setMelody({ status: 'none' }); melodyRef.current = { status: 'none' }
            prepMelodyRef.current?.()
          }
        }
      })
    } catch (error) {
      if (current()) setError(error instanceof Error ? error.message : String(error))
    } finally {
      off()
    }
  }, [engine, loadLanes, armLaneStatistics, splitIsCurrent, showSplitProgress])

  const cancelSplit = useCallback(() => {
    const run = splitRunRef.current
    if (!run) return
    run.cancelled = true
    setSep(p => p ? { ...p, label: 'Cancelling…', cancellable: false } : p)
    vocalSplitRequestsRef.current.cancel()
    if (run.phase === 'vocals') void window.singz.cancelVocalSplit()
    else void window.singz.cancelSeparation()
  }, [])

  const beginSplit = useCallback(async (mode: SplitMode) => {
    if (!song || splitRunRef.current || saveState === 'saving' || pendingLeadVocal || leadVocalSeparated) return
    if (mode === 'vocals' && !stemPathsRef.current?.vocals) return
    const run: SplitRun = { mode, seq: loadSeq.current, phase: mode === 'vocals' ? 'vocals' : 'stems', cancelled: false, stemsLoaded: false }
    splitRunRef.current = run
    setError(null)
    showSplitProgress(run, run.phase, 0, 'preparing')
    const current = (): boolean => splitIsCurrent(run)
    try {
      // The vocal stage spawns the PACK's python against the model inside the
      // pack. `checkEngine` does not answer that: it passes on a system demucs
      // with no pack at all, and on any pack whose interpreter runs, because
      // it never reads pack.json. Asking here — before minutes of stem
      // separation that would end in "download the splitter" — is the whole
      // point of a pre-check. `gpu-splitter` present IS `packComplete()`:
      // installed, new enough, and carrying the vocal model.
      const models = await checkedSplit(current, window.singz.modelsStatus())
      if (models.some(m => m.id === 'gpu-splitter' && !m.present)) {
        setWizard({ models, origin: 'manual', focusModel: 'gpu-splitter' })
        return
      }
      await runSplitPlan(mode, { current, stems: () => startSplit(run), vocals: () => splitBackingVocals(run) })
    } catch (error) {
      if (current() && !(error instanceof SplitCancelled)) setError(error instanceof Error ? error.message : String(error))
    } finally {
      if (splitRunRef.current === run) {
        splitRunRef.current = null
        setSep(null)
        // If stage two was cancelled/failed, the successfully loaded stems
        // remain useful and their analysis still needs to start.
        if (run.seq === loadSeq.current && run.stemsLoaded && melodyRef.current.status === 'none') {
          if (localStorage.getItem('singz.karaoke') === '1') openKaraokeRef.current?.()
          else prepMelodyRef.current?.()
        }
      }
    }
  }, [song, saveState, pendingLeadVocal, leadVocalSeparated, showSplitProgress, splitIsCurrent, startSplit, splitBackingVocals])

  /** Any settings change marks an open project as having unsaved changes. */
  const touchSettings = useCallback(() => {
    setDirty(true)
    setSaveState((s) => (s === 'saved' ? 'idle' : s))
  }, [])

  const handleMute = useCallback(
    (id: string, muted: boolean) => {
      touchSettings()
      engine.setMuted(id, muted)
      setTracks((ts) => ts.map((t) => (t.id === id ? { ...t, muted } : t)))
    },
    [engine, touchSettings]
  )
  const handleSolo = useCallback(
    (id: string, solo: boolean) => {
      touchSettings()
      statisticsRef.current?.noteUserSolo(id)
      engine.setSolo(id, solo)
      setTracks((ts) => ts.map((t) => (t.id === id ? { ...t, solo } : t)))
    },
    [engine, touchSettings]
  )
  const handleVolume = useCallback(
    (id: string, volume: number) => {
      touchSettings()
      engine.setVolume(id, volume)
      setTracks((ts) => ts.map((t) => (t.id === id ? { ...t, volume } : t)))
    },
    [engine, touchSettings]
  )

  /**
   * Add audio files of the singer's own as extra lanes — a backing track, a
   * harmony they recorded, a click, a spoken cue. They play from 0:00 next to
   * the stems and are copied into the project folder on the next save.
   */
  const addTracks = useCallback(
    async (files: File[]) => {
      const before = engine.duration
      const taken = new Set([
        ...tracksRef.current.map(t => t.id),
        ...unavailableCustom.current.forSave(loadSeq.current, []).map(t => t.id)
      ])
      const customSoFar = tracksRef.current.filter((t) => t.custom).length
      const added: UITrack[] = []
      const fresh = new Map<string, AudioBuffer>()
      for (const file of files) {
        const path = window.singz.pathForFile(file)
        if (!path) {
          setError(t('app.file.resolveFailed'))
          continue
        }
        const reg = await window.singz.registerTrack(path)
        if (!reg.ok) {
          setError(reg.error)
          continue
        }
        try {
          // Decoded rather than measured: a file the singer just picked can
          // be any format, and the notice below is what a bad one gets.
          const buf = await engine.decode(await window.singz.readAudio(reg.path))
          const id = customTrackId(reg.name, taken)
          taken.add(id)
          fresh.set(id, buf)
          added.push(
            makeTrack(id, laneReadFromBuffer(buf), {
              label: trackLabel(reg.name),
              color: CUSTOM_COLORS[(customSoFar + added.length) % CUSTOM_COLORS.length],
              custom: { file: reg.path },
              sourcePath: reg.path
            })
          )
        } catch {
          setError(t('app.tracks.decodeFailed', { name: reg.name }))
        }
      }
      if (added.length === 0) return
      loadLanes([...tracksRef.current, ...added], fresh)
      touchSettings()
      const names = added.map((t) => t.label).join(', ')
      const longest = Math.max(...added.map((t) => t.duration))
      setNotice(
        longest > before + 0.05
          ? t('app.tracks.addedExtends', { names, end: fmtTime(longest) })
          : t('app.tracks.addedAligned', { names })
      )
    },
    [engine, loadLanes, touchSettings]
  )

  /**
   * Rename a lane the singer added. The label is all that changes: the id is
   * the mixer key AND the file name inside the project, so renaming leaves the
   * audio exactly where it is — no re-upload to Drive, no re-download on the
   * phones, which pick up the new name with the next sync.
   */
  const renameTrack = useCallback(
    (id: string, label: string) => {
      setTracks((ts) => ts.map((t) => (t.id === id && t.custom ? { ...t, label } : t)))
      touchSettings()
    },
    [touchSettings]
  )

  /** Drop a lane the singer added; its copy in the project goes on next save. */
  const removeTrack = useCallback(
    (id: string) => {
      const next = tracksRef.current.filter((t) => t.id !== id)
      if (next.length === tracksRef.current.length) return
      loadLanes(next)
      touchSettings()
    },
    [loadLanes, touchSettings]
  )

  /**
   * Re-point added lanes at the project's own copies after a save, rename or
   * import — the paths they were added from (or lived at) are not where the
   * files are now.
   */
  const reanchorCustom = useCallback((list: CustomTrack[] | undefined) => {
    if (!list || list.length === 0) return
    unavailableCustom.current.reanchor(loadSeq.current, list)
    setTracks((ts) =>
      ts.map((t) => {
        const c = t.custom ? list.find((x) => x.id === t.id) : undefined
        return c ? { ...t, custom: { file: c.file } } : t
      })
    )
  }, [])

  const vocalsMuted = tracks.find((t) => t.id === 'vocals')?.muted ?? false

  const applyLyricsResult = useCallback((res: import('../../shared/types').LyricsResult) => {
    // Through the ref rather than the state so a result and the progress
    // report before it cannot cross in one flush, as every other write to
    // this state in this file does.
    lyricsRef.current = lyricsJobSettled(lyricsRef.current, res)
    setLyrics(lyricsRef.current)
  }, [])

  const [preciseCap, setPreciseCap] = useState(false)
  useEffect(() => {
    void window.singz.alignCaps().then((c) => setPreciseCap(c.precise))
  }, [])

  // The lyrics editor is per-song state — a song switch mid-edit closes it
  // (its Save and Align target the path it opened with). The seq captured at
  // open guards the renderer side the same way prepLyrics guards its own
  // results: a save resolving in the one-flush window where the switch has
  // committed but the editor's unmount cleanup hasn't run yet must not land
  // song A's lines in song B's state (linesRef feeds detectBeats' aux).
  const [editingLyrics, setEditingLyrics] = useState(false)
  const editorSeqRef = useRef(0)
  useEffect(() => {
    setEditingLyrics(false)
  }, [song?.path])

  const preferRef = useRef<'auto' | 'transcribe' | 'align' | 'precise'>('auto')
  const prepLyricsRef = useRef<
    ((allowDownload?: boolean, prefer?: 'auto' | 'transcribe' | 'align' | 'precise') => Promise<void>) | null
  >(null)

  const prepLyrics = useCallback(
    async (allowDownload = false, prefer?: 'auto' | 'transcribe' | 'align' | 'precise') => {
      if (!song) return
      if (prefer) preferRef.current = prefer
      const cur = lyricsRef.current.status
      if (!allowDownload && !prefer && (cur === 'loading' || cur === 'ready' || cur === 'consent'))
        return
      // Which song these lyrics are being looked up for. The LRCLIB ladder is
      // several network round-trips and a transcription is minutes, so the singer can
      // well be in another song by the time it answers — and lyrics that land
      // in the wrong song are not merely drawn there: linesRef feeds
      // detectBeats' lineStarts/words, and that grid is auto-saved into the
      // project. Same rule as prepMelody, for the same reason.
      const seq = loadSeq.current
      const revision = ++lyricsRequestRevisionRef.current
      const current = (): boolean => seq === loadSeq.current && revision === lyricsRequestRevisionRef.current
      // Ladder: cache → LRCLIB synced lyrics → Qwen3-ASR (with model consent).
      lyricsRef.current = lyricsJobStarted(lyricsRef.current)
      setLyrics(lyricsRef.current)
      const unsub = window.singz.onLyricsProgress((p) => {
        if (!current()) return
        lyricsRef.current = lyricsJobProgressed(lyricsRef.current, p)
        setLyrics(lyricsRef.current)
      })
      const pending = window.singz.getLyrics(
        song.path,
        engine.duration,
        allowDownload,
        preferRef.current
      )
      pendingLyricsRef.current = pending
      try {
        const res = await pending
        if (current()) applyLyricsResult(res)
      } finally {
        unsub()
        if (pendingLyricsRef.current === pending) pendingLyricsRef.current = null
      }
    },
    [song, engine, applyLyricsResult]
  )
  prepLyricsRef.current = prepLyrics

  /**
   * Hand a finished melody line to the app: the pitch strip, the key readout,
   * and — once per song — the beat track that rides on the same analysis pass.
   * `tracked` says pYIN just ran, so the line is new to this project and has
   * to be written down; a line adopted from project.json is already there.
   */
  applyKeyRef.current = (pc: number, minor: boolean, exact = true): void => {
    setSongInfo((s) => ({ ...s, key: { pc, minor } }))
    // `exact` is the inventory the key was derived from, as the analysis read
    // it: an optional stem whose RMS never arrived (its statistics failed, or
    // the wait reached its ceiling) leaves it unsettled, and the key is shown
    // but not stamped or saved — as the melody-histogram fallback is — because
    // a warm open would vote differently.
    if (!exact) return
    const ki = { pc, minor, detVersion: KEY_DETECT_VERSION }
    keyInfoRef.current = ki
    setKeyInfo(ki)
    setAnalysisAutoSave(true)
  }
  keyNeededRef.current = (): boolean => {
    const stored = keyInfoRef.current
    if (stored && !analysisIsStale(stored.detVersion, KEY_DETECT_VERSION)) return false
    return hasHarmonicStems()
  }

  /** The standalone key derivation — core first, TS stems fallback, melody
   *  histogram as display-only last resort. Runs when the combined pass
   *  cannot carry the key: applyMelody's standalone arm, and the release
   *  path when a pass that CLAIMED the carry ends keyless after applyMelody
   *  already stood down on it. Guarded by the song's own sequence number. */
  const deriveStandaloneKey = useCallback((f0: Float32Array | null): void => {
    if (!hasHarmonicStems()) {
      if (f0) setSongInfo((s) => ({ ...s, key: estimateKey(f0) }))
      return
    }
    // Which song this key is being derived for. The guards below used to
    // compare the analysis buffer refs by identity, which worked only while
    // those refs outlived the whole pass; `loadSeq` is what every other
    // long-running analysis in this file already asks.
    const seq = loadSeq.current
    void (async () => {
      // The key votes on every audible stem: wait until the inventory is the
      // settled one, or a quiet guitar the open had not measured yet is voted.
      const inventory = await settledInventory(seq)
      if (!inventory) return // song changed
      const { ids: audibleIds, exact } = inventory
      const core = await runCombinedCore(
        { melody: false, key: true, beats: false },
        stemPathsRef.current,
        audibleIds,
        async () => ({ ml: null, lineStarts: null, words: null })
      )
      if (seq !== loadSeq.current) return // song changed
      if (core.key) {
        ;(window as { __keySrc?: string }).__keySrc = 'core'
        applyKeyRef.current?.(core.key.pc, core.key.minor, exact)
        return
      }
      // Fallback: the TS detector on stems decoded off disk — same input
      // rule, renderer-side. The key answer measured identical across the
      // whole library at both input rates (17/17), which is why
      // KEY_DETECT_VERSION does not move for any of this.
      const allPaths = stemPathsRef.current
      const harmonicPaths = allPaths
        ? Object.fromEntries(Object.entries(allPaths).filter(([id]) => id !== 'drums' && id !== 'vocals'))
        : null
      // The fallback is narrowed to the same lanes as `harmonicPaths`. Without
      // that, `analysisStems` would find no path for drums and vocals and ask
      // for them anyway — and asking now means DECODING a stem this pass has
      // deliberately excluded, where the old code simply handed it a null.
      const { estimateKeyFromStems } = await loadAnalysisRuntime()
      if (seq !== loadSeq.current) return // song changed while loading detector
      // Decoded now (the core could not answer), dropped when the detector
      // has run. Only the harmonic stems — KEY_STEM_NEED.
      const stems = await withFallbackStems(
        KEY_STEM_NEED,
        (n) =>
          analysisStems(
            harmonicPaths,
            audibleIds,
            (id) => (id === 'drums' || id === 'vocals' ? Promise.resolve(null) : laneSamples(id)),
            n
          ),
        async (fromDisk) => {
          // let the melody paint before the synchronous chroma pass blocks
          await new Promise((r) => setTimeout(r, 30))
          if (!fromDisk || seq !== loadSeq.current) return undefined // song changed
          return estimateKeyFromStems(fromDisk.inst, fromDisk.bass) ?? null
        }
      )
      if (stems === undefined || seq !== loadSeq.current) return // song changed
      ;(window as { __keySrc?: string }).__keySrc = stems ? 'ts' : 'melody-histogram'
      // A melody-histogram fallback is displayed but never stored under
      // the v2 stamp — it is the method the stamp says we left behind.
      if (stems) applyKeyRef.current?.(stems.pc, stems.minor, exact)
      else if (f0) setSongInfo((s) => ({ ...s, key: estimateKey(f0) }))
    })()
  }, [hasHarmonicStems, laneSamples, settledInventory])
  const deriveStandaloneKeyRef = useRef(deriveStandaloneKey)
  deriveStandaloneKeyRef.current = deriveStandaloneKey

  const applyMelody = useCallback(
    (f0: Float32Array, hopSec: number, tracked: boolean) => {
      const next: MelodyState = { status: 'ready', f0, hopSec }
      melodyRef.current = next // prepMelody may re-enter before the render
      setMelody(next)
      if (tracked) setMelodyInfo(encodeMelody(f0, hopSec))
      // Beat track from the drums (once per song — a hand-tuned track wins
      // over re-detection; restored auto tracks from an older detector are
      // silently re-tracked so downbeat fixes reach saved projects). The
      // pack's neural grid is fetched first when available — detectBeats
      // fuses it with the stem cues; without a pack it changes nothing.
      const info = beatInfoRef.current
      const fresh = !info
      const stale = info?.source === 'auto' && analysisIsStale(info.detVersion, BEAT_DETECT_VERSION)
      if ((fresh || stale) && hasStem('drums')) {
        // Which song these beats are for — the guards below compared the
        // drums buffer by identity, which stopped being a song identity the
        // moment a lane could be let go mid-pass.
        const seq = loadSeq.current
        void (async () => {
          setBeatProg(0.02)
          try {
            // The tracker's inputs — the neural mix, the key's stems — are the
            // SETTLED inventory (see settledInventory); the stored melody that
            // brought us here is adopted without waiting for it.
            const inventory = await settledInventory(seq)
            if (!inventory) return // song changed
            const { ids: audibleIds, exact } = inventory
            // A combined pass prepMelody armed for this song leaves a
            // PROMISE of its stems, lattice and results — await it rather
            // than decode, render and spawn again (spawning here raced the
            // single-flight the first time: the melody part event fires
            // seconds before the pass finishes). Otherwise (stored/worker
            // melody) this block does the whole job itself.
            const pending = pendingCoreAnalysisRef.current
            pendingCoreAnalysisRef.current = null
            const stashed = pending && pending.seq === loadSeq.current ? await pending.promise : null
            if (seq !== loadSeq.current) return // song changed while awaiting the pass
            // The lattice: the pass's own when it got that far, else fetched
            // here (the core renders the model's mix from the stem FILES).
            const lattice: MlLattice =
              stashed && stashed.ml !== undefined
                ? { grid: stashed.ml, exact: stashed.exact }
                : ((await fetchMlGridRef.current?.()) ?? NO_LATTICE)
            const ml = lattice.grid
            if (seq !== loadSeq.current) return // song changed mid-flight
            // let the bar paint before the synchronous tracker blocks
            setBeatProg((cur) => (cur === null ? cur : Math.max(cur, 0.97)))
            await new Promise((r) => setTimeout(r, 30))
            const lineStarts = linesRef.current?.map((l) => l.words[0]?.s ?? l.start) ?? null
            const words = linesRef.current?.flatMap((l) => l.words.map((w) => ({ s: w.s, e: w.e }))) ?? null
            const dbg = {}
            // ONE combined child for beats + key when the pass left nothing
            // (melody is already in hand on this path — stored or worker).
            const keyWanted = keyNeededRef.current?.() ?? false
            const passRan = stashed !== null && stashed.ml !== undefined
            // The grid is exact only if every input it was derived from was: the
            // lattice (which, from a pass, carries that pass's own inventory), and
            // this block's inventory whenever IT ran the child or the TS fallback.
            let beatsExact = lattice.exact && (passRan || exact)
            const core = passRan
              ? { beats: stashed.beats, key: stashed.key }
              : await runCombinedCore(
                  { melody: false, key: keyWanted, beats: true },
                  stemPathsRef.current,
                  audibleIds,
                  async () => ({ ml, lineStarts, words })
                )
            if (seq !== loadSeq.current) return // song changed mid-flight
            // The core's key answer, applied here only when this block ran the
            // child itself (a pass that ran applied its own in prepMelody).
            if (keyWanted && !passRan && core.key) {
              ;(window as { __keySrc?: string }).__keySrc = 'core'
              applyKeyRef.current?.(core.key.pc, core.key.minor, exact)
            }
            // Each part falls back independently, and only a part the core did
            // not answer decodes anything: healthy native analysis reaches
            // here with need === null and ZERO renderer decodes.
            const keyOwed = keyWanted && (passRan || !core.key)
            const need = fallbackNeed(
              { beats: true, key: keyWanted },
              core,
              keyOwed && (keyNeededRef.current?.() ?? false)
            )
            const { detectBeats, estimateKeyFromStems } = await loadAnalysisRuntime()
            if (seq !== loadSeq.current) return // song changed while loading detector
            let det = null as DetectedBeats | null
            if (core.beats !== undefined) {
              det = core.beats
              publishBeatDbg('auto', 'core', null, null, det, dbg)
            }
            if (need) {
              // The stems off DISK, at the rate the files state — only the
              // ones the failed part reads, dropped when the fallback ends.
              const stop = await withFallbackStems(
                need,
                (n) => analysisStems(stemPathsRef.current, audibleIds, laneSamples, n),
                async (stems) => {
                  if (!stems || seq !== loadSeq.current) return true // song changed
                  if (core.beats === undefined) {
                    if (!stems.drums) return true // neither the file nor a re-decode: nothing to track
                    const aux = { bass: stems.bass, vocals: stems.vocals, inst: stems.inst, lineStarts, words, ml }
                    det = detectBeats(stems.drums, aux, dbg)
                    beatsExact &&= exact
                    publishBeatDbg('auto', 'ts', stems.drums, aux, det, dbg)
                  }
                  if (keyOwed && (keyNeededRef.current?.() ?? false) && core.key === undefined) {
                    // the TS fallback — including for a stash whose key part
                    // failed (prepMelody released the carry in that case)
                    const k = estimateKeyFromStems(stems.inst, stems.bass)
                    ;(window as { __keySrc?: string }).__keySrc = k ? 'ts' : 'melody-histogram'
                    if (k) applyKeyRef.current?.(k.pc, k.minor, exact)
                    else setSongInfo((s2) => ({ ...s2, key: estimateKey(f0) })) // the last resort, displayed never stored
                  }
                  return false
                }
              )
              if (stop || seq !== loadSeq.current) return
            }
            if (det) {
              // Hand-placed bar lines are re-folded onto the FRESH beat
              // array — they are stored as times precisely so they survive a
              // re-detection that renumbers every beat. This is what lets a
              // song the singer corrected go on receiving detector work
              // instead of being frozen at whatever version fixed it.
              // `gridFromDetection` does that fold for BOTH re-derivations;
              // Re-detect used to have its own copy of this object and lost
              // the singer's bar lines through it.
              //
              // Everything here is decided AT THE COMMIT, not from the `info`
              // snapshot this pass started from. The pass runs for seconds
              // with the Metronome popover open and enabled (it is gated on
              // `engine.duration`, nothing else) and the grid's drag handles
              // live, so both halves of that panel can land work while
              // "Finding the beat" is on screen — and this used to overwrite
              // it and then auto-save the loss:
              //
              //   a bar line dragged in the meantime, folded away by a grid
              //   captured before it existed; and a tempo tapped or typed in
              //   the meantime, which lands a whole 'manual' grid. The rule
              //   at the top of this block — a hand-tuned track wins over
              //   re-detection — has to hold at the commit too, and the
              //   `fresh || stale` gate above only sampled it seconds ago.
              const live = beatInfoRef.current
              if (!live || live.source === 'auto') {
                beatMutationSeq.current++
                const found: DetectedBeats = det
                setBeatInfo((prev) => (prev && prev.source !== 'auto' ? prev : gridFromDetection(found, prev, beatsExact)))
                if (stale && beatsExact) touchSettings()
                setSongInfo((s) => ({ ...s, bpm: found.bpm }))
              }
            }
            // What analysis just worked out must reach the project file — and
            // through Drive the phones, which have neither detector of their
            // own — without waiting for a manual save. One save for the whole
            // pass, deferred via state so the save handler's closure sees both
            // the new grid and the new line.
            // A grid that is not exact is for the screen: there is nothing of it to save.
            if (tracked || (det && beatsExact)) setAnalysisAutoSave(true)
          } finally {
            setBeatProg(null)
          }
        })()
      } else if (tracked) {
        setAnalysisAutoSave(true)
      }
      // Key: asked of the harmonic stems, not the sung line — Zeit's vocal
      // touches its Gm tonic on 1.3% of voiced frames and the histogram of it
      // answered A major. The melody histogram survives only as the answer of
      // last resort for a project whose stems went missing.
      //
      // When the BEAT pass above runs, the key rides its combined child (one
      // spawn for beats + key + sometimes melody). This standalone path is
      // only for songs the beat pass skips — no drums, or a current grid —
      // where the key still has to come from somewhere.
      const storedKey = keyInfoRef.current
      const beatPassCarriesKey =
        ((fresh || stale) && hasStem('drums')) || keyCarriedBySeqRef.current === loadSeq.current
      if (storedKey && !analysisIsStale(storedKey.detVersion, KEY_DETECT_VERSION)) {
        setSongInfo({ key: { pc: storedKey.pc, minor: storedKey.minor }, bpm: info?.bpm ?? null })
      } else if (beatPassCarriesKey) {
        setSongInfo({ key: null, bpm: info?.bpm ?? null }) // the combined pass fills it in
      } else if (hasHarmonicStems()) {
        setSongInfo({ key: null, bpm: info?.bpm ?? null })
        deriveStandaloneKeyRef.current?.(f0)
      } else {
        setSongInfo({ key: estimateKey(f0), bpm: info?.bpm ?? null })
      }
    },
    [touchSettings, hasStem, hasHarmonicStems, laneSamples, settledInventory]
  )

  const prepMelody = useCallback(() => {
    if (melodyRef.current.status !== 'none') return
    const stored = storedMelodyRef.current
    // The vocals lane's length, and not any buffer's duration. Those are the
    // same number and two different questions: how long the song is, and
    // whether its samples are in hand. Tying the staleness check to residency
    // would make a released lane take the "no lane at all" arm below and
    // adopt a stored line WITHOUT checking that it fits — precisely the
    // cross-song contamination that arm's own comment is about. The vocals
    // lane specifically, not engine.duration: lanes may differ in length,
    // since a custom track can outlast the song.
    const songSeconds = vocalsSecondsRef.current
    // A stored line tracked by THIS detector, and covering THIS song, is
    // adopted as it is — the pitch strip draws instantly instead of after
    // seconds of pYIN, and the phones' copy of the song stays the line the
    // singer already practised against. An older stamp — or a line whose
    // length says it was tracked from a different song — is re-tracked, and
    // the fresh line saves itself, which is how the two projects that caught a
    // neighbour's line heal on the next open. With no vocals lane at all (a
    // project whose stems went missing) even a stale line beats none.
    if (
      stored &&
      (songSeconds === null ||
        (!analysisIsStale(stored.info.detVersion, PITCH_DETECT_VERSION) &&
          melodyFitsSong(stored.f0, stored.info.hopSec, songSeconds)))
    ) {
      storedMelodyRef.current = null
      ;(window as { __melody?: unknown }).__melody = {
        src: 'stored',
        f0: stored.f0,
        hopSec: stored.info.hopSec,
        stored: true
      }
      applyMelody(stored.f0, stored.info.hopSec, false)
      return
    }
    storedMelodyRef.current = null
    // No vocals stem — an unsplit song, or a project whose stems went
    // missing. Asked of the INVENTORY: "the vocals samples are not resident"
    // is a fact about memory, and answering it here would leave the pitch
    // strip empty on every song the native graph is playing.
    if (!hasStem('vocals')) return
    setMelody({ status: 'computing', p: 0 })
    // The ref too: reading the stem back off disk below is asynchronous, so
    // without this a second prepMelody — karaoke opening in the same breath as
    // the load that called it — would walk straight past the guard at the top
    // and start a second pYIN on the same song.
    melodyRef.current = { status: 'computing', p: 0 }
    // Which song this line is being tracked for. pYIN runs for seconds, so the
    // singer can well be in another song by the time it answers — and a line
    // that lands in the wrong song is not merely drawn there, it is saved
    // there (analysis auto-saves), and then adopted on every open thereafter.
    const seq = loadSeq.current
    const path = stemPathsRef.current?.vocals ?? null
    void (async () => {
      // The C++ core first (singz-analyze, spawned by main like the lyrics engine).
      // It reads the stem FILE at the file's own rate — the same input
      // discipline melodyInput enforces below — and the parity gates hold it
      // bit-identical to the worker's TS, so which one ran is invisible in
      // the line and visible only in __melody.src. The worker survives as
      // the fallback for a build with no binary, and every fallback says so
      // out loud: silent substitution is how input bugs shipped before.
      if (path) {
        const avail = await window.singz.melodyNativeAvailable().catch(() => ({ ok: false, available: false }))
        if (seq !== loadSeq.current) return
        if (avail.available) {
          // Everything this song still owes, in the ONE child: melody now,
          // and — when they are owed too — key and beats ride along. The
          // stems and the lattice are prepared inside provideMl (the child is
          // already tracking melody while the model renders), then stashed
          // with the results for applyMelody's adoption machinery, which owns
          // setBeatInfo/gridFromDetection/publish and must not be duplicated.
          const beatInfo = beatInfoRef.current
          const wantBeats =
            (!beatInfo || (beatInfo.source === 'auto' && analysisIsStale(beatInfo.detVersion, BEAT_DETECT_VERSION))) &&
            hasStem('drums')
          const wantKey = keyNeededRef.current?.() ?? false
          // The child reads the stem inventory for the key and the beats only
          // (the tracker reads the vocals), so only a pass that owes one waits
          // for the inventory to settle — a melody-only pass never does.
          const inventory =
            wantKey || wantBeats ? await settledInventory(seq) : { ids: audibleIdsRef.current, exact: true }
          if (!inventory) return // song changed
          const { ids: audibleIds, exact } = inventory
          let stashMl: MlGrid | null | undefined
          let latticeExact = true
          let melodyAdopted = false
          if (wantKey) keyCarriedBySeqRef.current = seq
          let resolveStash!: (v: Awaited<NonNullable<typeof pendingCoreAnalysisRef.current>['promise']> extends infer T ? T : never) => void
          if (wantBeats) {
            pendingCoreAnalysisRef.current = {
              seq,
              promise: new Promise((r) => {
                resolveStash = r
              })
            }
          }
          const unsub = window.singz.onMelodyNativeProgress((p) => {
            if (seq === loadSeq.current) setMelody({ status: 'computing', p })
          })
          // The melody part streams out of the child the moment the tracker
          // finishes — seconds before the beats stage even has its lattice.
          // Adopt it here; the final result's copy is only the fallthrough.
          const unsubPart = window.singz.onAnalyzePart((part) => {
            if (seq !== loadSeq.current || melodyAdopted) return
            const m = part.melody
            if (m?.ok && m.f0 && m.hopSec && m.detVersion === PITCH_DETECT_VERSION) {
              melodyAdopted = true
              ;(window as { __melody?: unknown }).__melody = {
                src: 'core',
                f0: m.f0,
                raw: m.raw,
                rms: m.rms,
                hopSec: m.hopSec
              }
              applyMelody(m.f0, m.hopSec, true)
            }
          })
          const core = await runCombinedCore(
            { melody: true, key: wantKey, beats: wantBeats },
            stemPathsRef.current,
            audibleIds,
            async () => {
              // NO stem decode here: singz-analyze reads the files itself, and
              // the neural mix is rendered by the core from paths too. The
              // in-app detectors decode lazily, per part, if the core fails one.
              if (seq !== loadSeq.current) return { ml: null, lineStarts: null, words: null }
              const lattice = (await fetchMlGridRef.current?.()) ?? NO_LATTICE
              stashMl = lattice.grid
              latticeExact = lattice.exact
              // gathered NOW, after the model render — the lyrics have loaded
              // by this point where at spawn they had not (measured: 0 words)
              return {
                ml: stashMl,
                lineStarts: linesRef.current?.map((l) => l.words[0]?.s ?? l.start) ?? null,
                words: linesRef.current?.flatMap((l) => l.words.map((w) => ({ s: w.s, e: w.e }))) ?? null
              }
            }
          )
          unsub()
          unsubPart()
          if (wantBeats) resolveStash({ ml: stashMl, beats: core.beats, key: core.key, exact: exact && latticeExact })
          if (seq !== loadSeq.current) return
          if (wantKey) {
            if (core.key) {
              ;(window as { __keySrc?: string }).__keySrc = 'core'
              applyKeyRef.current?.(core.key.pc, core.key.minor, exact)
            } else {
              // the pass could not answer the key — release the carry so the
              // fallback machinery (the beat block's arm, or the standalone
              // path on a later prep) is allowed to run it. If the part event
              // already ran applyMelody, its standalone arm stood down on the
              // carry and will not come back this session: run it now.
              keyCarriedBySeqRef.current = null
              // beats owed → the beat block's own keyNeeded arm covers this;
              // kicking too would spawn a redundant key-only child
              if (melodyAdopted && !wantBeats) deriveStandaloneKeyRef.current?.(core.melody?.f0 ?? null)
            }
          }
          if (melodyAdopted) return // the part event already applied it
          if (core.melody) {
            // belt: the event can only have been missed by a subscription
            // race — the validated final copy is identical
            ;(window as { __melody?: unknown }).__melody = {
              src: 'core',
              f0: core.melody.f0,
              raw: core.melody.raw,
              rms: core.melody.rms,
              hopSec: core.melody.hopSec
            }
            applyMelody(core.melody.f0, core.melody.hopSec, true)
            return
          }
          // the melody part fell through (warned inside runCombinedCore) —
          // the worker below takes it, and any stashed beats/key still adopt
          // when applyMelody fires at its end.
        }
      }
      const src = await melodyInput(path, () => laneSamples('vocals'))
      if (seq !== loadSeq.current) return // a different song is open now
      if (!src) {
        // Neither the stem file nor a re-decode of it — there is nothing to
        // track. Stand the status back down so a later prep (the karaoke
        // open, a re-split) can try again rather than find 'computing'.
        console.warn('melody: the vocals stem could not be read, so no line was tracked')
        melodyRef.current = { status: 'none' }
        setMelody({ status: 'none' })
        return
      }
      const worker = new Worker(new URL('./audio/pitch.worker.ts', import.meta.url), {
        type: 'module'
      })
      melodyWorkerRef.current = worker
      worker.onmessage = (e: MessageEvent<{ type: string; p?: number; f0?: Float32Array; raw?: Float32Array; clarity?: Float32Array; rms?: Float32Array; hopSec?: number }>) => {
        if (seq !== loadSeq.current) {
          worker.terminate() // a different song is open now
          return
        }
        if (e.data.type === 'progress') {
          setMelody({ status: 'computing', p: e.data.p ?? 0 })
        } else if (e.data.type === 'done' && e.data.f0 && e.data.hopSec) {
          // diagnostics hook: E2E drivers dump this to tune the melody cleaner
          ;(window as { __melody?: unknown }).__melody = {
            src: 'worker',
            f0: e.data.f0,
            raw: e.data.raw,
            clarity: e.data.clarity,
            rms: e.data.rms,
            hopSec: e.data.hopSec
          }
          applyMelody(e.data.f0, e.data.hopSec, true)
          worker.terminate()
          if (melodyWorkerRef.current === worker) melodyWorkerRef.current = null
        }
      }
      worker.postMessage({ mono: src.mono, sampleRate: src.sampleRate }, [src.mono.buffer])
    })().catch((e) => {
      // Nothing above is expected to throw — melodyInput swallows its own — but
      // a pitch strip stuck on "computing" forever is a worse way to find out
      // than a line in the console and a state that can be asked again.
      console.error('melody: tracking could not start:', e)
      if (seq !== loadSeq.current) return
      melodyRef.current = { status: 'none' }
      setMelody({ status: 'none' })
    })
  }, [applyMelody, hasStem, laneSamples, settledInventory])
  const prepMelodyRef = useRef<(() => void) | null>(null)
  prepMelodyRef.current = prepMelody

  const openKaraoke = useCallback(() => {
    setKaraoke(true)
    // Karaoke normally mutes the guide so you sing over the band — but with
    // training armed, the training schedule governs the vocals instead.
    if (!trainingRef.current) {
      engine.setMuted('vocals', true)
      setTracks((ts) => ts.map((t) => (t.id === 'vocals' ? { ...t, muted: true } : t)))
    }
    void prepLyrics()
    prepMelody()
  }, [engine, prepLyrics, prepMelody])
  const openKaraokeRef = useRef(openKaraoke)
  openKaraokeRef.current = openKaraoke

  const toggleKaraoke = useCallback(() => {
    if (karaoke) {
      setKaraoke(false)
      localStorage.setItem('singz.karaoke', '0')
      return
    }
    if (!split) return
    localStorage.setItem('singz.karaoke', '1')
    openKaraoke()
  }, [karaoke, split, openKaraoke])

  const openPicker = useCallback(() => fileInputRef.current?.click(), [])
  const openTrackPicker = useCallback(() => trackInputRef.current?.click(), [])

  const handleSaveProject = useCallback(async () => {
    if (!song || saveState === 'saving' || splitRunRef.current !== null) return
    // Which song this save is about. Saving converts six stems to FLAC, so it
    // runs for seconds — long enough to open another song meanwhile — and its
    // answer carries the PATH of the folder it wrote. Splicing that onto the
    // song now on screen leaves a header naming one song and a path pointing
    // at another, and the next save or rename acts on the wrong folder: that
    // is how a rename typed for one song moved a different song's folder.
    const seq = loadSeq.current
    const gainState = masterVolRef.current
    setSaveState('saving')
    // A grid derived from stems nobody settled stays on the screen only: the
    // project keeps whatever it had (main: a save with no beat keeps the stored one).
    const storedBeat = storableGrid(beatInfo)
    const settings = {
      pendingLeadVocal: pendingLeadVocal ?? undefined,
      leadVocalSeparated: leadVocalSeparated || undefined,
      transpose,
      tempo: tempoRate,
      masterVolume: masterVol,
      view: view ?? undefined,
      selection: selection ?? undefined,
      loop: loopOn || undefined,
      training: { on: training || undefined, ...trainCfg },
      // Beat times rounded to the millisecond keep project.json readable.
      beat: storedBeat
        ? { ...storedBeat, beats: storedBeat.beats.map((b) => Math.round(b * 1000) / 1000) }
        : undefined,
      melody: melodyInfo ?? undefined,
      key: keyInfo ?? undefined,
      metronome: metCfg,
      custom: unavailableCustom.current.forSave(seq, tracks
        .filter((t) => t.custom)
        .map((t) => ({ id: t.id, label: t.label, color: t.color, file: t.custom!.file }))),
      tracks: Object.fromEntries(
        tracks.map((t) => [t.id, { muted: t.muted, solo: t.solo, volume: t.volume }])
      )
    }
    const res = await window.singz.saveProject(song.path, cleanSongName(song.name), settings)
    // Another song took the stage while this one was being written. The save
    // itself stands (main finished it, and the log says so) — it is only this
    // screen's state that must not learn about a project it is no longer on.
    if (res.ok) {
      // Capture this song's holder: gain edits during a long first save must
      // reach its project even if another song is opened before it finishes.
      let savedGain = settings.masterVolume
      while (savedGain !== gainState.gain) {
        const latestGain = gainState.gain
        const gainResult = await window.singz.saveProjectSongVolume(res.songPath, latestGain)
        if (!gainResult.ok) {
          if (seq === loadSeq.current) {
            setDirty(true)
            setSaveState('idle')
            setError(gainResult.error)
          }
          return
        }
        savedGain = latestGain
      }
    }
    if (seq !== loadSeq.current) return
    if (res.ok) {
      setPendingLeadVocal(null)
      setDirty(false)
      setSaveState('saved')
      // The song now lives inside its project folder — anchor there so
      // renaming and future saves act on the project, not the original file.
      setSong((s) => (s ? reanchorLoadedSongIdentity(s,{path:res.songPath}) : s))
      setIsProject(true)
      setInLibrary(res.inLibrary)
      setProjectDir(res.dir)
      reanchorCustom(res.custom)
      // A track whose file disappeared between adding and saving is still
      // playing here but is not in the project — say so rather than let the
      // next open be quietly short of a lane.
      const kept = new Set((res.custom ?? []).map((c) => c.id))
      const lost = settings.custom.filter((c) => !kept.has(c.id)).map((c) => c.label)
      setNotice(
        lost.length > 0
          ? t('app.project.savedMissingFile', { dir: res.dir, names: lost.join(', ') })
          : res.driveSignedOut
            ? t('app.project.savedDriveSignedOut', { dir: res.dir })
            : t('app.project.saved', { dir: res.dir })
      )
      // The seek bar's envelope, measured from stems this app has ALREADY
      // decoded and written beside the hashes the save just refreshed. It buys
      // the phones the one thing they cannot cheaply have: a bar drawn before
      // the first frame, without decoding every sample of every stem to
      // measure it. Best-effort and deliberately unawaited-for-failure — a
      // song whose envelope cannot be stored simply has the phone measure it.
      void (async () => {
        try {
          const envelopes: Record<string, number[]> = {}
          for (const track of tracks)
            if (track.envelope && track.envelope.length > 0)
              envelopes[track.id] = track.envelope
          if (Object.keys(envelopes).length > 0)
            await window.singz.saveProjectWaveforms(res.songPath, envelopes)
        } catch {
          // Costs the phone a background pass, never a wrong picture.
        }
      })()
      setTimeout(() => setSaveState('idle'), 2500)
    } else {
      setSaveState('idle')
      setError(t('app.project.saveFailed', { error: res.error }))
    }
  }, [song, saveState, transpose, tempoRate, masterVol, view, selection, loopOn, training, trainCfg, beatInfo, melodyInfo, keyInfo, metCfg, tracks, reanchorCustom, pendingLeadVocal, leadVocalSeparated])

  /** A silently tracked pitch line or (re)detected grid saves itself — but
   *  only into an existing project (never creating one under a raw file), and
   *  after the commit so the save closure already sees them. */
  useEffect(() => {
    if (!analysisAutoSave || pendingLeadVocal || sep !== null) return
    // A save already writing would swallow this one (handleSaveProject
    // early-returns mid-save) — leave the flag set so the effect re-fires
    // when saveState settles and the later analysis still reaches disk.
    // Two analyses can now finish inside one save's window: the key job's
    // autosave runs for seconds on a re-split while the beat detector lands.
    if (saveState === 'saving') return
    setAnalysisAutoSave(false)
    if (song && isProject) void handleSaveProject()
  }, [analysisAutoSave, saveState, song, isProject, handleSaveProject, pendingLeadVocal, sep])

  /**
   * The project's folder moved under the open song (a rename, an import that
   * relocated or copied it): every lane that read a file in it, the engine's
   * lanes and the statistics still owed follow the files — see
   * `LaneStatisticsSession.relocate`. Called BEFORE `reanchorCustom`, which
   * rewrites the added tracks' own file and would hide which lane read it.
   */
  const followFolderMove = useCallback(
    (res: { dir: string; songPath: string; custom?: CustomTrack[] }, oldSongPath: string, oldDir: string | null): void => {
      statisticsRef.current!.follow({
        from: [oldDir, oldSongPath.replace(/[\\/][^\\/]*$/, '')].filter((dir): dir is string => !!dir),
        to: res.dir,
        songFrom: oldSongPath,
        songTo: res.songPath,
        custom: res.custom
      })
    },
    []
  )

  /** Bring a project opened from outside the library in, and follow it there. */
  const handleImport = useCallback(
    async (mode: 'copy' | 'move') => {
      if (!song || importing) return
      const seq = loadSeq.current
      setImporting(true)
      const res = await window.singz.importProject(song.path, mode)
      setImporting(false)
      if (seq !== loadSeq.current) return // a different song is open now
      if (!res.ok) {
        setShowImport(false)
        setError(res.error)
        return
      }
      // the copy in the library is the one we keep working on from here
      followFolderMove(res, song.path, projectDir)
      setSong((s) => (s ? reanchorLoadedSongIdentity(s,{path:res.songPath}) : s))
      if (res.stems) {
        setStemFiles(res.stems)
        stemPathsRef.current = res.stems // the folder moved
      }
      reanchorCustom(res.custom)
      setInLibrary(true)
      setProjectDir(res.dir)
      setShowImport(false)
      setNotice(
        res.moved
          ? t('app.project.moved', { dir: res.dir })
          : t('app.project.copied', { dir: res.dir })
      )
    },
    [song, importing, reanchorCustom, followFolderMove, projectDir]
  )

  const commitRename = useCallback(
    async (raw: string) => {
      setEditName(null)
      const name = raw.trim()
      if (!song || !name || name === song.name) return
      if (isProject) {
        const seq = loadSeq.current
        const res = await window.singz.renameProject(song.path, name)
        if (seq !== loadSeq.current) return // the folder moved; this screen has since moved on
        if (!res.ok) {
          setError(res.error)
          return
        }
        followFolderMove(res, song.path, projectDir)
        setSong(reanchorLoadedSongIdentity(song,{path:res.songPath,name:res.name}))
        if (res.stems) {
          setStemFiles(res.stems)
          stemPathsRef.current = res.stems // the folder moved
        }
        reanchorCustom(res.custom)
        setProjectDir(res.dir)
        setNotice(t('app.project.renamed', { dir: res.dir }))
      } else {
        setSong(reanchorLoadedSongIdentity(song,{name}))
        setSaveState('idle')
      }
    },
    [song, isProject, reanchorCustom, followFolderMove, projectDir]
  )

  const handleTranspose = useCallback(
    (st: number) => {
      const clamped = clampNativeTranspose(st)
      const mutation = ++pitchTempoMutationSeq.current
      const songVersion = loadSeq.current
      const songEpoch = engine.songEpoch
      touchSettings()
      setTranspose(clamped)
      // Re-sync afterwards: if the stretch worklet fails, the engine reverts
      // to 0 and the badge must not keep promising a shift that isn't heard.
      void engine.setTranspose(clamped).catch((error) => {
        if (mutation === pitchTempoMutationSeq.current && songVersion === loadSeq.current && songEpoch === engine.songEpoch) {
          setNotice(t('app.native.transposeNotApplied', { error: String(error) }))
        }
      }).finally(() => {
        if (mutation !== pitchTempoMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
        setTranspose(engine.transpose)
        setTempoRate(engine.tempo)
      })
    },
    [engine, touchSettings]
  )

  // Selection/loop region: with loop the region repeats; without it,
  // playback started inside the selection stops at its end.
  useEffect(() => {
    const mutation = ++regionMutationSeq.current
    const songVersion = loadSeq.current
    const songEpoch = engine.songEpoch
    const requested = selection
      ? { start: selection.s, end: selection.e }
      : loopOn
        ? { start: 0, end: engine.duration }
        : null
    void engine.setRegion(requested, loopOn).then(() => {
      if (mutation !== regionMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      acceptedRegionUiRef.current = { selection, loopOn }
    }).catch((error) => {
      if (mutation !== regionMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      const accepted = acceptedRegionUiRef.current
      setSelection(accepted.selection)
      setLoopOn(accepted.loopOn)
      setNotice(t('app.native.loopNotApplied', { error: String(error) }))
    })
  }, [engine, loopOn, selection, tracks])

  const handleSelection = useCallback(
    (sel: { s: number; e: number } | null) => {
      regionMutationSeq.current++
      touchSettings()
      setSelection(sel)
    },
    [touchSettings]
  )

  /** Space / play button: starting with a selection armed targets the selection. */
  const togglePlay = useCallback(() => {
    if (engine.playbackError) return
    const trainingCleanupBlocked = trainingCleanupCoordinator.blocksAudio
    // An owner lease may prevent opening a new physical output session, but
    // an already-playing song keeps its pause/stop path.
    if (!engine.playing && (trainingCleanupBlocked || outputRouteSafety.unconfirmed)) {
      setNotice(trainingCleanupBlocked
        ? trainingCleanupSongBlockedCopy()
        : playbackOutputUnconfirmedCopy())
      return
    }
    if (!engine.playing) {
      const sel = selectionRef.current
      if (sel) {
        const pos = engine.position
        if (pos < sel.s - 0.05 || pos >= sel.e - 0.05) engine.seek(sel.s)
      }
    }
    engine.toggle()
  }, [engine, outputRouteSafety, trainingCleanupCoordinator])
  const togglePlayRef = useRef(togglePlay)
  togglePlayRef.current = togglePlay

  /** Catalog covers the transport, so nothing may be left playing behind it. */
  const toggleCatalog = useCallback(() => {
    const opening = !showCatalogRef.current
    if (opening) engine.pause()
    setShowCatalog(opening)
  }, [engine])

  /**
   * A project was deleted from the catalog. If it was the one open behind the
   * catalog, what is on screen now describes files that no longer exist —
   * every lane, the pencil and Save would all be pointing into a folder that
   * is gone. Let it go rather than leave a song nothing can be saved into.
   */
  const handleDeleted = useCallback(
    (dir: string) => {
      if (dir !== projectDir) return
      loadSeq.current++ // anything still in flight for that song lands nowhere
      statisticsRef.current?.retire() // and nothing of it is kept: its solos, its owed statistics
      engine.pause()
      engine.load([], { graphDocument: null })
      setSong(null)
      setTracks([])
      setStemFiles(null)
      setIsProject(false)
      setProjectDir(null)
      setSplit(false)
      setKaraoke(false)
      setLyrics({ status: 'idle' })
      setBeatInfo(null)
      setMelodyInfo(null)
      setSaveState('idle')
      setDirty(false)
      setShowCatalog(false)
      setPhase('empty')
    },
    [engine, projectDir]
  )

  const toggleLoop = useCallback(() => {
    regionMutationSeq.current++
    touchSettings()
    setLoopOn((on) => {
      const next = !on
      if (next && selection) {
        const pos = engine.position
        if (pos < selection.s || pos > selection.e) engine.seek(selection.s)
      }
      return next
    })
  }, [engine, selection, touchSettings])

  const handleMetCfg = useCallback(
    (m: MetronomeConfig) => {
      metronomeMutationSeq.current++
      touchSettings()
      setMetCfg(m)
    },
    [touchSettings]
  )

  const handleBeat = useCallback(
    (g: BeatInfo) => {
      beatMutationSeq.current++
      touchSettings()
      setBeatInfo(g)
      setSongInfo((s) => ({ ...s, bpm: g.bpm }))
    },
    [touchSettings]
  )

  // Hand-placed bar lines. Note what these do NOT do: touch `source`. Every
  // other beat edit in this app marks the track 'manual', which quietly opts
  // it out of the auto-heal gate forever — fix one song's downbeat and it
  // stops receiving detector work for good. A moved bar line is stored as a
  // time, re-folded after each re-detection, and the track stays 'auto'.
  // These SAVE, they do not merely mark the project dirty. A corrected bar
  // line is grid truth of exactly the kind the detected grid is, and the
  // comment on that path applies word for word: it has to reach the project
  // file — and through Drive the phones, which have no detector of their own
  // — without waiting for a manual save. A correction the singer made and
  // then lost by closing the song is worse than never offering the edit.
  const handleMoveBar = useCallback((fromT: number, toT: number) => {
    beatMutationSeq.current++
    touchSettings()
    setBeatInfo((g) => (g ? setUserBar(g, toT, fromT) : g))
    setAnalysisAutoSave(true)
  }, [touchSettings])

  const handleClearBar = useCallback((t: number) => {
    beatMutationSeq.current++
    touchSettings()
    setBeatInfo((g) => (g ? clearUserBar(g, t) : g))
    setAnalysisAutoSave(true)
  }, [touchSettings])

  /** Full-mix neural beat grid from the splitter pack (null without a pack —
   *  the detector then takes its homegrown path unchanged). The mix is
   *  rendered offline at the model's 22.05 kHz from whatever stems are
   *  loaded: the model wants what the singer hears, not one stem. */
  const fetchMlGrid = useCallback(async (): Promise<MlLattice> => {
    try {
      const avail = await window.singz.beatsMlAvailable()
      if (!avail.ok || !avail.available) return NO_LATTICE
      // The mix is rendered by the CORE from the stem FILES (main spawns
      // singz-analyze mlmix) — never by an OfflineAudioContext here, whose
      // render moved with every Electron upgrade and whose input rode the
      // playback buffers (the device-rate bug class, twice fixed).
      const paths = stemPathsRef.current
      // The model hears the mix of the SETTLED inventory (a quiet guitar the
      // open had not measured yet is not part of what the singer hears).
      const inventory = await settledInventory(loadSeq.current)
      if (!inventory) return NO_LATTICE // song changed
      const stemPaths = inventory.ids
        .map((id) => paths?.[id])
        .filter((p): p is string => typeof p === 'string')
      if (stemPaths.length === 0) return NO_LATTICE
      const res = await window.singz.beatsMlDetectStems(stemPaths)
      if (!res.ok) {
        // A failed model run is a silent quality downgrade (the detector
        // falls back to drums-only) — it must at least be diagnosable.
        console.warn('beat model failed:', res.error)
        ;(window as { __mlGrid?: unknown }).__mlGrid = { ok: false, error: res.error }
        return NO_LATTICE
      }
      ;(window as { __mlGrid?: unknown }).__mlGrid = { ok: true, beats: res.beats.length }
      return {
        grid: {
          beats: res.beats,
          downbeats: res.downbeats,
          beatProb: res.beatProb,
          downbeatProb: res.downbeatProb,
          fps: res.fps
        },
        exact: inventory.exact
      }
    } catch (e) {
      console.warn('beat model unavailable:', e)
      ;(window as { __mlGrid?: unknown }).__mlGrid = { ok: false, error: String(e) }
      return NO_LATTICE
    }
  }, [settledInventory])
  const fetchMlGridRef = useRef<typeof fetchMlGrid | null>(null)
  fetchMlGridRef.current = fetchMlGrid

  /** Re-track the beats from the stems (the popover's Re-detect). */
  const redetectBeat = useCallback(() => {
    if (!hasStem('drums')) return
    const seq = loadSeq.current
    void (async () => {
      setBeatProg(0.02)
      try {
        const inventory = await settledInventory(seq)
        if (!inventory) return // song changed
        const audibleIds = inventory.ids
        // Same as the auto pass: the core reads the files; stems are decoded
        // (lazily, and released) only if it cannot answer the beats.
        const lattice = await fetchMlGrid()
        const ml = lattice.grid
        // Exact only if the inventory AND the lattice rendered from it were.
        const exact = inventory.exact && lattice.exact
        if (seq !== loadSeq.current) return // song changed mid-flight
        setBeatProg((cur) => (cur === null ? cur : Math.max(cur, 0.97)))
        await new Promise((r) => setTimeout(r, 30))
        const lineStarts = linesRef.current?.map((l) => l.words[0]?.s ?? l.start) ?? null
        const words = linesRef.current?.flatMap((l) => l.words.map((w) => ({ s: w.s, e: w.e }))) ?? null
        const dbg = {}
        const core = await runCombinedCore(
          { melody: false, key: false, beats: true },
          stemPathsRef.current,
          audibleIds,
          async () => ({ ml: ml ?? null, lineStarts, words })
        )
        if (seq !== loadSeq.current) return // song changed mid-flight
        const { detectBeats } = await loadAnalysisRuntime()
        if (seq !== loadSeq.current) return // song changed while loading detector
        let det = null as DetectedBeats | null
        if (core.beats !== undefined) {
          det = core.beats
          publishBeatDbg('redetect', 'core', null, null, det, dbg)
        } else {
          const stop = await withFallbackStems(
            BEATS_STEM_NEED,
            (n) => analysisStems(stemPathsRef.current, audibleIds, laneSamples, n),
            (stems) => {
              if (!stems?.drums || seq !== loadSeq.current) return true // nothing to track
              const aux = { bass: stems.bass, vocals: stems.vocals, inst: stems.inst, lineStarts, words, ml }
              det = detectBeats(stems.drums, aux, dbg)
              publishBeatDbg('redetect', 'ts', stems.drums, aux, det, dbg)
              return false
            }
          )
          if (stop) return
        }
        if (det) {
          beatMutationSeq.current++
          touchSettings()
          // The singer's bar lines ride across, re-folded onto the new beat
          // array — same conversion as the automatic pass, because it is the
          // same detector and the same grid. What this button re-reads is the
          // drums; the singer's corrections are evidence about the song, not
          // about the grid they were made on.
          const found: DetectedBeats = det
          setBeatInfo((prev) => gridFromDetection(found, prev, exact))
          setSongInfo((s) => ({ ...s, bpm: found.bpm }))
        } else {
          setNotice(t('app.beat.notFound'))
        }
      } finally {
        setBeatProg(null)
      }
    })()
  }, [touchSettings, fetchMlGrid, hasStem, laneSamples, settledInventory])

  const handleTempo = useCallback(
    (rate: number) => {
      const clamped = clampPlaybackRate(rate, engine.nativeActive)
      const mutation = ++pitchTempoMutationSeq.current
      const songVersion = loadSeq.current
      const songEpoch = engine.songEpoch
      touchSettings()
      setTempoRate(clamped)
      void engine.setTempo(clamped).catch((error) => {
        if (mutation === pitchTempoMutationSeq.current && songVersion === loadSeq.current && songEpoch === engine.songEpoch) {
          setNotice(t('app.native.tempoNotApplied', { error: String(error) }))
        }
      }).finally(() => {
        if (mutation !== pitchTempoMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
        setTempoRate(engine.tempo)
        setTranspose(engine.transpose)
      })
    },
    [engine, touchSettings]
  )

  const lines = lyrics.status === 'ready' ? lyrics.lines : null
  linesRef.current = lines

  /** Arm/disarm vocal training; arming un-mutes the stems it alternates. */
  const toggleTraining = useCallback(() => {
    trainingMutationSeq.current++
    touchSettings()
    const arming = !trainingRef.current
    if (arming) {
      for (const id of trainCfgRef.current.stems) {
        const t = tracksRef.current.find((x) => x.id === id)
        if (t?.muted) handleMute(id, false)
      }
    }
    setTraining(arming)
  }, [touchSettings, handleMute])

  const handleTrainCfg = useCallback(
    (cfg: TrainingConfig) => {
      trainingMutationSeq.current++
      touchSettings()
      setTrainCfg(cfg)
      // Line mode needs the lyrics — fetch them if nothing has yet (no-op
      // when they are already loading or ready; never downloads models).
      if (cfg.mode === 'lines') void prepLyricsRef.current?.()
    },
    [touchSettings]
  )

  // Push the training schedule into the engine. Line mode falls back to the
  // timer until synced lyrics are actually available.
  useEffect(() => {
    const mutation = ++trainingMutationSeq.current
    const songVersion = loadSeq.current
    const songEpoch = engine.songEpoch
    const spec = !training || !split
      ? null
      : trainCfg.mode === 'lines' && lines && lines.length > 0
        ? {
            mode: 'windows' as const,
            windows: trainingWindows(lines, trainCfg.hear, trainCfg.sing, engine.duration),
            stems: trainCfg.stems
          }
        : { mode: 'period' as const, periodSec: trainCfg.periodSec, stems: trainCfg.stems }
    void engine.setTraining(spec).then(() => {
      if (mutation !== trainingMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      acceptedTrainingUiRef.current = { enabled: training, config: trainCfg }
    }).catch((error) => {
      if (mutation !== trainingMutationSeq.current || songVersion !== loadSeq.current || songEpoch !== engine.songEpoch) return
      const accepted = acceptedTrainingUiRef.current
      trainingRef.current = accepted.enabled
      setTraining(accepted.enabled)
      setTrainCfg(accepted.config)
      setNotice(t('app.native.trainingNotApplied', { error: String(error) }))
    })
  }, [engine, training, split, trainCfg, lines])

  /** Which lyric lines the singer carries alone (karaoke tints them). */
  const singMask = useMemo(() => {
    if (!training || trainCfg.mode !== 'lines' || !lines) return null
    const cycle = trainCfg.hear + trainCfg.sing
    return lines.map((_, i) => i % cycle >= trainCfg.hear)
  }, [training, trainCfg, lines])

  /** Global timeline zoom shared by the lanes and the pitch strip. */
  const clampView = useCallback(
    (s: number, e: number): TimeView | null => {
      const dur = engine.duration
      if (dur <= 0 || e - s >= dur) return null
      let span = Math.max(2, e - s)
      let ns = s
      if (ns < 0) ns = 0
      if (ns + span > dur) ns = dur - span
      return { s: ns, e: ns + span }
    },
    [engine]
  )

  const followAnim = useRef<{ from: number; span: number; to: number; t0: number; raf: number } | null>(
    null
  )

  /** Drop any follow glide in flight — the singer's own scrolling outranks it. */
  const stopFollow = useCallback(() => {
    const a = followAnim.current
    if (a) {
      cancelAnimationFrame(a.raf)
      followAnim.current = null
    }
  }, [])

  useEffect(() => stopFollow, [stopFollow])

  const zoomBy = useCallback(
    (factor: number, center?: number) => {
      touchSettings()
      stopFollow()
      viewSteps.push((v) => {
        const dur = engine.duration
        if (dur <= 0) return v
        const cur = v ?? { s: 0, e: dur }
        const span = (cur.e - cur.s) * factor
        const c = center ?? Math.min(Math.max(engine.position, cur.s), cur.e)
        const ratio = span > 0 ? (c - cur.s) / (cur.e - cur.s) : 0.5
        return clampView(c - span * ratio, c - span * ratio + span)
      })
    },
    [engine, clampView, touchSettings, stopFollow, viewSteps]
  )

  /**
   * Scroll the timeline along by dt seconds — by a delta, never to absolute
   * bounds. A trackpad fires wheel events far faster than React re-renders,
   * and panning from the last *rendered* view meant every event that arrived
   * within a frame overwrote its predecessor instead of adding to it: ten
   * events back to back moved the view 2.2s where they had asked for 22s.
   * Nor is every event rendered: pans and zooms land at most once a frame
   * (view-frames.ts), because each one redraws every lane.
   */
  const panView = useCallback(
    (dt: number) => {
      touchSettings()
      stopFollow()
      viewSteps.push((v) => (v ? clampView(v.s + dt, v.e + dt) : v))
    },
    [clampView, touchSettings, stopFollow, viewSteps]
  )

  useEffect(() => () => viewSteps.cancel(), [viewSteps])

  /**
   * The playhead pulls the view along, as a glide rather than a cut: landing
   * the next screenful in one frame threw two thirds of a span sideways and
   * read as the grid lurching. Eased over FOLLOW_MS instead, so the song
   * slides under a playhead that walks back across it.
   *
   * Not a continuous scroll — every view change fully repaints two canvases
   * per lane plus the beat grid and the pitch strip, which per frame for the
   * length of a song is exactly what the weak-iGPU rules exist to prevent.
   * One eased turn per screenful costs about what a short two-finger scroll
   * already does, and only while the song plays.
   */
  const followView = useCallback(
    (s: number, e: number, smooth: boolean) => {
      // A seek cuts. Only the page-turn under a playing song glides: easing
      // across a jump to somewhere else in the song would smear the whole
      // way there, repainting every lane at each stop.
      if (!smooth) {
        stopFollow()
        // Straight to state, not through viewSteps: this is called from the
        // playhead's own frame loop, which has just landed anything held, so
        // nothing can be waiting ahead of it — and held, it would render
        // later in this frame, after that loop had placed the playhead.
        setView(clampView(s, e))
        return
      }
      // Already on its way there: the trailing edge stays tripped for the
      // frame or two before the view actually moves.
      if (followAnim.current) return
      const from = viewLive.current
      if (!from) return
      const span = e - s
      const step = (): void => {
        const a = followAnim.current
        if (!a) return
        const k = Math.min(1, (performance.now() - a.t0) / FOLLOW_MS)
        // easeInOutSine: leaves and arrives at rest like any ease-in-out, but
        // peaks at 1.57x its average speed where a cubic peaks at 3x — and it
        // is that peak, not the trip, that the eye reads as a lurch.
        const eased = (1 - Math.cos(Math.PI * k)) / 2
        const at = a.from + (a.to - a.from) * eased
        setView(clampView(at, at + a.span))
        if (k < 1) a.raf = requestAnimationFrame(step)
        else followAnim.current = null
      }
      followAnim.current = { from: from.s, span, to: s, t0: performance.now(), raf: 0 }
      followAnim.current.raf = requestAnimationFrame(step)
    },
    [clampView, stopFollow]
  )

  const switchSection = useCallback(
    (section: AppSection) => {
      if (queueTrainingSectionExit(
        appSectionRef.current,
        section,
        'training',
        trainingCleanupCoordinator,
        (next) => {
          appSectionRef.current = next
          setAppSection(next)
        },
        () => songLoadRequests.current.invalidate()
      )) return
      // One audible world at a time. The loaded song, playhead and exercise
      // reducer remain untouched; only active sound/capture is stopped.
      engine.pause()
      trainingCues.cancel()
      trainingMic.stop()
      setMicDevice(null)
      appSectionRef.current = section
      setAppSection(section)
    },
    [engine, trainingCleanupCoordinator, trainingCues, trainingMic]
  )

  // A loaded training runtime fault has already run the app-owned cleanup.
  // Its terminal boundary cannot restart exercise audio, so leaving that safe
  // boundary must not start a duplicate microphone-stop operation.
  const leaveTrainingAfterConfirmedCleanup = useCallback(() => {
    if (trainingCleanupCoordinator.blocksAudio || appSectionRef.current !== 'training') return
    appSectionRef.current = 'songs'
    setAppSection('songs')
  }, [trainingCleanupCoordinator])

  const backToSong = useCallback((sourceSongId: string) => {
    if (!songPreparationMatches({ sourceSongId }, song?.preparationSourceId ?? null)) {
      dispatchDesktopTraining({ type: 'invalidate-song-preparation', currentSongId: song?.preparationSourceId ?? null })
      return
    }
    engine.pause()
    setShowCatalog(false)
    dispatchDesktopTraining({ type: 'back-home' })
    switchSection('songs')
  }, [engine, song, switchSection])

  // The desktop player-session driver's door (tests/e2e/mac/player-session-
  // e2e.cjs): the same session replayed on Web Audio and on the native graph,
  // judged by the phone harness's rules. Published ONLY when main was
  // launched with SINGZ_E2E_HOOKS=1 — the phone's `__test` is the model. It
  // hands out the live objects and the same setters the UI uses, so a
  // measurement goes through the app's own state, not around it.
  useEffect(() => {
    if (!window.singz.e2eHooks) return
    ;(window as { __test?: unknown }).__test = {
      engine,
      desktopTraining,
      trainingMic,
      trainingCues,
      dispatchDesktopTraining,
      // The transport BUTTON's own state, which is not `engine.playing`: it is
      // React state fed from the engine, and the two diverging is a bug a
      // driver reading the engine alone cannot see. The phones learned this
      // the hard way (PlayerScreen's `__test.playing`, added after a button
      // that lagged the engine by a poll); the desktop shipped without it,
      // and a field session then found the button stuck on Play through a
      // whole song while the core played it.
      playing,
      phase,
      showCatalog,
      tracks,
      met: metCfg,
      training,
      trainCfg,
      transpose,
      loadPath,
      setMetCfg,
      // The selection as the singer makes it. A driver that set the engine's
      // region directly would skip `togglePlay`'s own seek to the selection's
      // start, which is the route a real second Play takes.
      selection,
      setSelection,
      setTraining,
      setTrainCfg,
      setShowCatalog,
      setTranspose: (st: number) => {
        setTranspose(st)
        void engine.setTranspose(st)
      },
      log: () => window.singz.getLog(),
      loadSteps: () => loadStepsRef.current.rows.slice(),
      // The decode's own picture of a lane, for a driver to hold the core's
      // measure against: null while the lane has no samples in the renderer
      // (which, under native playback, is from the open onwards) — fetch
      // them with `engine.ensureTrackBuffer(id)` first.
      computePeaks: (id: string) => {
        const buffer = engine.getTrackBuffer(id)
        return buffer ? computePeaks(buffer) : null
      }
    }
  }, [engine, desktopTraining, trainingMic, trainingCues, playing, phase, showCatalog, tracks, metCfg, training, trainCfg, transpose, loadPath, selection])

  const playbackFailureLane = tracks.find(track => track.id === enginePlaybackError?.failure?.laneId)
  return (
    <div className="app">
      <header className="titlebar">
        {document.body.classList.contains('win') && <WindowButtons />}
        <div className="logo">
          Sing<span>Z</span>
          {ver && <button type="button" className="ver whats-new-link no-drag" title={t('app.whatsNew.title')} aria-label={t('app.whatsNew.title')} onClick={openWhatsNew}>{ver}</button>}
        </div>
        <nav className="app-sections no-drag" aria-label={t('app.titlebar.sections')}>
          <button
            type="button"
            className={appSection === 'songs' ? 'active' : ''}
            aria-current={appSection === 'songs' ? 'page' : undefined}
            onClick={() => switchSection('songs')}
          >
            {t('app.titlebar.songs')}
          </button>
          <button
            type="button"
            className={appSection === 'training' ? 'active' : ''}
            data-guide="training"
            aria-current={appSection === 'training' ? 'page' : undefined}
            onClick={() => switchSection('training')}
          >
            {t('app.titlebar.training')}
          </button>
        </nav>
        {appSection === 'songs' && phase === 'ready' && (
          <button
            type="button"
            className={`pill ghost small catalog-btn${showCatalog ? ' active' : ''}`}
            title={
              showCatalog
                ? t('app.titlebar.catalogBack')
                : t('app.titlebar.catalogBrowse')
            }
            // The label is hidden at narrow widths; keep the button's name "Catalog"
            // rather than letting it fall back to the tooltip.
            aria-label={t('app.titlebar.catalog')}
            aria-pressed={showCatalog}
            onClick={toggleCatalog}
          >
            <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <rect x="1.5" y="1.5" width="5.4" height="5.4" rx="1.3" />
              <rect x="9.1" y="1.5" width="5.4" height="5.4" rx="1.3" />
              <rect x="1.5" y="9.1" width="5.4" height="5.4" rx="1.3" />
              <rect x="9.1" y="9.1" width="5.4" height="5.4" rx="1.3" />
            </svg>
            <span className="catalog-label">{t('app.titlebar.catalog')}</span>
          </button>
        )}
        {/* Always here — with a song open, on the drop screen, in Training —
            and it carries the download queue's state, so a song fetching in the
            background is visible without opening anything. */}
        <TorrentEntry
          onOpen={setShowTorrent}
          // the open dialog already shows it finishing — the toast is for when it is closed
          onFinished={(name) => { if (!showTorrent) setNotice(t('app.titlebar.downloadFinished', { name })) }}
        />
        {update.state === 'ready' && (
          <button
            type="button"
            className="pill primary small no-drag update-chip"
            title={t('app.update.restartTitle')}
            onClick={() => window.singz.installUpdate()}
          >
            {t('app.update.restart')}
          </button>
        )}
        {update.state === 'available' && (
          <button
            type="button"
            className="pill ghost small no-drag update-chip"
            title={t('app.update.availableTitle')}
            onClick={() => void window.singz.openExternal(update.url)}
          >
            {t('app.update.get', { version: update.version })}
          </button>
        )}
        {update.state === 'downloading' && (
          <span className="chip-status no-drag update-chip" title={t('app.update.downloadingTitle')}>
            <span className="dot idle" /> {t('app.update.downloading', { percent: update.percent })}
          </span>
        )}
        {appSection === 'songs' && song && phase === 'ready' && (
          <div className="song-title">
            {editName === null ? (
              <>
                <span className="song-title-text">{song.name}</span>
                <button
                  type="button"
                  className="pencil"
                  title={isProject ? t('app.titlebar.renameProject') : t('app.titlebar.renameSong')}
                  onClick={() => setEditName(song.name)}
                >
                  ✎
                </button>
              </>
            ) : (
              <input
                className="title-input"
                value={editName}
                autoFocus
                spellCheck={false}
                onChange={(e) => setEditName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void commitRename(editName)
                  else if (e.key === 'Escape') setEditName(null)
                }}
                onBlur={() => void commitRename(editName)}
              />
            )}
          </div>
        )}
        <div className="header-right no-drag">
          <Suspense fallback={null}><RetainedAudioControl songLoaded={song !== null} /></Suspense>
          {appSection === 'songs' && phase === 'ready' && (
            <button
              type="button"
              className="pill ghost small"
              title={
                isProject
                  ? t('app.save.tooltipProject')
                  : t('app.save.tooltipLibrary')
              }
              disabled={saveState === 'saving' || sep !== null}
              onClick={() => void handleSaveProject()}
            >
              {saveState === 'saved' ? (
                t('app.save.saved')
              ) : saveState === 'saving' ? (
                t('app.save.saving')
              ) : (
                <>
                  {t('app.save.save')}
                  {isProject && dirty && <span className="dirty-dot" title={t('app.save.unsavedTitle')} />}
                </>
              )}
            </button>
          )}
          {appSection === 'songs' && phase === 'ready' && isProject && !inLibrary && (
            <button
              type="button"
              className="pill ghost small"
              title={t('app.library.addTooltip')}
              onClick={() => setShowImport(true)}
            >
              {t('app.library.add')}
            </button>
          )}
          {/* the catalog page already lists the library — no second door to it */}
          {appSection === 'songs' && phase === 'ready' && !showCatalog && (
            <button type="button" className="pill ghost small" onClick={() => setShowProjects(true)}>
              {t('app.library.open')}
            </button>
          )}
          <button
            type="button"
            className="pill ghost small"
            title={t('app.titlebar.logTooltip')}
            onClick={() => setShowLog(true)}
          >
            {t('app.titlebar.log')}
          </button>
          {voiceSeen && (
            <Suspense fallback={null}>
              <VMC engine={engine} />
            </Suspense>
          )}
          <EngineChip
            status={engineStatus}
            onClick={() => {
              if (engineStatus && !engineStatus.ok && !engineStatus.needsModels) {
                setShowSetup(true)
              } else {
                void openWizard('manual')
              }
            }}
          />
          {/* The flag alone, beside the gear: the one control someone who
              cannot read the window needs to find, on every screen. */}
          <Language compact />
          <button type="button" className="pill ghost small" data-guide="help" title={quickStartTitle(getLocale())} aria-label={quickStartTitle(getLocale())} onClick={() => setQuickStart('tour')}>?</button>
          <button
            type="button"
            data-guide="settings"
            className="pill ghost small gear"
            title={t('app.titlebar.settings')}
            aria-label={t('app.titlebar.settings')}
            onClick={openAudioSettings}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M9.405 1.05c-.413-1.4-2.397-1.4-2.81 0l-.1.34a1.464 1.464 0 0 1-2.105.872l-.31-.17c-1.283-.698-2.686.705-1.987 1.987l.169.311c.446.82.023 1.841-.872 2.105l-.34.1c-1.4.413-1.4 2.397 0 2.81l.34.1a1.464 1.464 0 0 1 .872 2.105l-.17.31c-.698 1.283.705 2.686 1.987 1.987l.311-.169a1.464 1.464 0 0 1 2.105.872l.1.34c.413 1.4 2.397 1.4 2.81 0l.1-.34a1.464 1.464 0 0 1 2.105-.872l.31.17c1.283.698 2.686-.705 1.987-1.987l-.169-.311a1.464 1.464 0 0 1 .872-2.105l.34-.1c1.4-.413 1.4-2.397 0-2.81l-.34-.1a1.464 1.464 0 0 1-.872-2.105l.17-.31c.698-1.283-.705-2.686-1.987-1.987l-.311.169a1.464 1.464 0 0 1-2.105-.872l-.1-.34zM8 10.93a2.929 2.929 0 1 1 0-5.86 2.929 2.929 0 0 1 0 5.858z" />
            </svg>
          </button>
        </div>
      </header>

      {appSection === 'training' && !trainingProgressLoaded ? (
        <main className="vt-screen vt-empty" aria-busy={!trainingLoadError}>
          <p className="vt-eyebrow">{t('app.titlebar.training')}</p>
          <h1>{trainingLoadError ? t('app.training.unavailable') : t('app.training.loading')}</h1>
          {trainingLoadError && (
            <>
              <p>{t('app.training.unavailableBody')}</p>
              <button
                type="button"
                className="pill primary"
                onClick={() => {
                  setTrainingLoadError(null)
                  setTrainingLoadAttempt((attempt) => attempt + 1)
                }}
              >
                {t('app.retry')}
              </button>
            </>
          )}
        </main>
      ) : appSection === 'training' ? (
        <VocalTraining
          state={desktopTraining}
          dispatch={dispatchDesktopTraining}
          engine={engine}
          cues={trainingCues}
          mic={trainingMic}
          inputId={audioPrefs.inputId}
          nativeInputUid={audioPrefs.nativeInputUid}
          inputChannel={audioPrefs.inputChannel}
          onMicDevice={setMicDevice}
          settingsOwnsMic={showSettings}
          audioLeaseBlocked={trainingCleanupPhase !== 'idle'}
          audioLeaseCopy={trainingCleanupAudioBlockedCopy()}
          onSetupChange={changeDesktopTrainingSetup}
          trainingSound={audioPrefs.trainingSound ?? 'piano'}
          onTrainingSoundChange={changeTrainingSound}
          referenceVolume={audioPrefs.referenceVolume ?? DEFAULT_TRAINING_REFERENCE_VOLUME}
          onReferenceVolumeChange={changeTrainingReferenceVolume}
          progress={trainingProgress}
          receipts={trainingReceipts}
          songPreparation={
            song
              ? {
                  songName: cleanSongName(song.name),
                  sourceSongId: song.preparationSourceId,
                  key: effectiveSongPreparationKey(keyInfo, transpose, KEY_DETECT_VERSION),
                  transpose
                }
              : null
          }
          onBackToSong={backToSong}
          onBackToSongs={() => switchSection('songs')}
          onBackAfterCleanup={leaveTrainingAfterConfirmedCleanup}
          cleanupPhase={trainingCleanupPhase}
          onRequestCleanup={() => trainingCleanupCoordinator.requestCleanup()}
          onRetryCleanup={() => trainingCleanupCoordinator.retry()}
        />
      ) : phase === 'ready' && !showCatalog ? (
        <>
          <div className="main-row">
            <div className="main-col">
              <TrackStack
                tracks={tracks}
                engine={engine}
                lanesResident={lanesResident}
                view={view}
                beat={metCfg.grid ? beatInfo : null}
                onMoveBar={handleMoveBar}
                onClearBar={handleClearBar}
                ducked={duckedIds}
                selection={selection}
                onSelection={handleSelection}
                onZoom={zoomBy}
                onViewPan={panView}
                settleView={viewSteps.flush}
                onFollow={followView}
                onResetZoom={() => {
                  touchSettings()
                  // A page-turn glide still under way would zoom straight back in.
                  stopFollow()
                  viewSteps.push(() => null)
                }}
                onMute={handleMute}
                onSolo={handleSolo}
                onVolume={handleVolume}
                onAddTrack={openTrackPicker}
                onRemoveTrack={removeTrack}
                onRenameTrack={renameTrack}
                extra={
                  <VoiceBoundary>
                    <Suspense fallback={null}>
                      <VH e={engine} s={song} p={projectDir} v={view} i={voiceInputPref} c={chooseVoiceInput} />
                    </Suspense>
                  </VoiceBoundary>
                }
              />
              {karaoke && (
                <PitchStrip
                  engine={engine}
                  melody={melody}
                  beatProg={beatProg}
                  transpose={transpose}
                  tempo={tempoRate}
                  view={view}
                  onZoom={zoomBy}
                  onViewPan={panView}
                  settleView={viewSteps.flush}
                  info={songInfo}
                  nativeInputUid={audioPrefs.nativeInputUid}
                  inputId={audioPrefs.inputId}
                  inputChannel={audioPrefs.inputChannel}
                  onMicDevice={setMicDevice}
                  settingsOwnsMic={showSettings}
                  audioLeaseBlocked={trainingCleanupPhase !== 'idle'}
                  audioLeaseCopy={trainingCleanupAudioBlockedCopy()}
                />
              )}
            </div>
            {karaoke && (
              <LyricsPanel
                engine={engine}
                lyrics={lyrics}
                singMask={singMask}
                songPath={song?.path ?? ''}
                songName={cleanSongName(song?.name ?? '')}
                guideOn={!vocalsMuted}
                onToggleGuide={() => handleMute('vocals', !vocalsMuted)}
                onRetry={() => void prepLyrics()}
                onDownloadModel={() => void prepLyrics(true)}
                onTranscribe={() => void prepLyrics(false, 'transcribe')}
                onRefineTiming={() => void prepLyrics(false, 'align')}
                onPreciseAlign={preciseCap ? () => void prepLyrics(false, 'precise') : null}
                onEdit={() => {
                  editorSeqRef.current = loadSeq.current
                  setEditingLyrics(true)
                }}
                onResult={applyLyricsResult}
                beginRequest={() => {
                  const seq = loadSeq.current
                  return () => seq === loadSeq.current
                }}
                onCancel={() => void window.singz.cancelLyrics()}
              />
            )}
          </div>
          {enginePlaybackError ? <PlaybackFailurePanel error={enginePlaybackError}
            laneName={playbackFailureLane ? laneLabel(playbackFailureLane) : undefined}
            onRetry={() => engine.retryPlayback()}
            onChooseDevice={() => { setSettingsAudioRouteFocus(true); setShowSettings(true) }} /> : <Transport
            engine={engine}
            playing={playing}
            onTogglePlay={togglePlay}
            split={split}
            sep={sep}
            karaokeOn={karaoke}
            loopOn={loopOn}
            onToggleLoop={toggleLoop}
            hasSelection={selection !== null}
            selection={selection}
            meterKey={song?.path}
            volume={masterVol}
            onVolume={changeMasterVol}
            training={training}
            trainCfg={trainCfg}
            onToggleTraining={toggleTraining}
            onTrainCfg={handleTrainCfg}
            ducking={duckedIds.length > 0}
            linesReady={lines !== null && lines.length > 0}
            lanes={split ? tracks : []}
            transpose={transpose}
            onTranspose={handleTranspose}
            tempo={tempoRate}
            onTempo={handleTempo}
            bpm={songInfo.bpm}
            analysis={analysisNote}
            beat={beatInfo}
            met={metCfg}
            canDetectBeat={hasStem('drums')}
            onMetCfg={handleMetCfg}
            onBeat={handleBeat}
            onRedetectBeat={redetectBeat}
            onToggleKaraoke={toggleKaraoke}
            onSplit={mode => void beginSplit(mode)}
            canResplit={!sourceMissing && split && canResplitVocals(pendingLeadVocal, sep !== null, leadVocalSeparated)}
            canSplitBacking={split && !pendingLeadVocal && !leadVocalSeparated}
            splitDisabled={saveState === 'saving'}
            onCancelSplit={cancelSplit}
            onReveal={
              stemFiles ? () => void window.singz.revealInFolder(stemFiles.vocals) : null
            }
          />}
        </>
      ) : (
        <DropScreen
          gdriveIcon={gdriveIcon}
          loading={phase === 'loading'}
          progress={loadProgress}
          songName={song?.name}
          openName={showCatalog ? song?.name : undefined}
          onBrowse={openPicker}
          onTorrent={() => setShowTorrent('search')}
          onOpenProject={(p) => void loadPath(p)}
          onManageStorage={() => setShowProjects(true)}
          onShowLog={() => setShowLog(true)}
          onDeleted={handleDeleted}
        />
      )}

      {phase !== 'ready' && failedOpenError && failedOpenPath && <PlaybackFailurePanel error={failedOpenError}
        onRetry={() => loadPath(failedOpenPath)}
        onChooseDevice={() => { setSettingsAudioRouteFocus(true); setShowSettings(true) }} />}

      {dragDepth > 0 && (
        <div className="drop-overlay">
          <div className="drop-frame">{t('app.drop.release')}</div>
        </div>
      )}

      {visibleError && (
        <div className="toast" role="alert">
          {visibleError}
        </div>
      )}

      {notice && !visibleError && <div className="toast ok">{notice}</div>}

      {trainingSaveError && (
        <div className="toast training-save-warning" role="alert">
          <span>{t('app.training.saveError', { error: trainingSaveError ?? '' })}</span>
          <button type="button" onClick={() => trainingProgressMutations.retry()}>{t('app.retry')}</button>
        </div>
      )}

      {showSetup && (
        <RecoverableSetupModal
          status={engineStatus}
          onClose={() => setShowSetup(false)}
          onStatus={setEngineStatus}
        />
      )}

      {whatsNew && !wizard && !showSetup && !showLog && !showProjects && !showSettings && !showImport && (
        <RecoverableWhatsNew notes={whatsNew} onClose={closeWhatsNew} />
      )}
      {wizard && (
        <SetupWizard
          models={wizard.models}
          origin={wizard.origin}
          focusModel={wizard.focusModel}
          notice={wizard.notice}
          onClose={closeWizard}
        />
      )}

      {showLog && (
        <RecoverableLogPanel onClose={() => setShowLog(false)} />
      )}

      {editingLyrics && song && (
        <Suspense fallback={null}>
          <LyricsEditor
            engine={engine}
            songPath={song.path}
            songName={cleanSongName(song.name)}
            initialLines={lyrics.status === 'ready' ? lyrics.lines : []}
            credit={lyrics.status === 'ready' ? lyrics.credit : undefined}
            preciseCap={preciseCap}
            onSaved={(res) => {
              if (editorSeqRef.current === loadSeq.current) applyLyricsResult(res)
            }}
            onClose={() => setEditingLyrics(false)}
          />
        </Suspense>
      )}

      {quickStart && startupDialogsReady && !wizard && !whatsNew && !showSetup && !showLog && !showProjects && !showSettings && !showImport && !editingLyrics && (
        <Suspense fallback={null}><QuickStart welcome={quickStart === 'welcome'} onClose={closeQuickStart} /></Suspense>
      )}
      {showSettings && (
        <SettingsModal
          onQuickStart={() => { setShowSettings(false); setQuickStart('tour') }}
          audio={audioPrefs}
          focusAudioRoute={settingsAudioRouteFocus}
          onChangeOutput={changeOutput}
          onChangeInput={changeInput}
          onMigrateNativeInput={migrateNativeInput}
          onChangeInputChannel={changeInputChannel}
          onChangeNativeAudioProvider={changeNativeAudioProvider}
          nativePlaybackLeaseBlocked={nativePlaybackLeaseBlocked}
          externalAudioLeaseBlocked={trainingCleanupPhase !== 'idle'}
          externalAudioLeaseCopy={trainingCleanupSettingsBlockedCopy()}
          routeApplicationQueue={settingsRouteApplicationQueue}
          outputRouteUnconfirmed={outputRouteUnconfirmed}
          onRetryOutputRoute={reconcileOutput}
          outputStatus={outputStatus}
          micDevice={micDevice}
          onClose={() => { setShowSettings(false); setSettingsAudioRouteFocus(false) }}
        />
      )}

      {showProjects && (
        <RecoverableProjectPicker
          gdriveIcon={gdriveIcon}
          onOpen={(p) => void loadPath(p)}
          onBrowse={() => {
            setShowProjects(false)
            openPicker()
          }}
          onClose={() => setShowProjects(false)}
        />
      )}

      {showImport && projectDir && (
        <RecoverableLibraryImport
          dir={projectDir}
          busy={importing}
          onImport={(mode) => void handleImport(mode)}
          onClose={() => !importing && setShowImport(false)}
        />
      )}

      {showTorrent && <Suspense fallback={null}><TorrentDialog initialView={showTorrent} onClose={() => setShowTorrent(null)} onImport={file => {
        setShowTorrent(null)
        void loadPath(file.path)
      }} /></Suspense>}

      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT}
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) void loadFile(file)
          e.target.value = ''
        }}
      />

      <input
        ref={trackInputRef}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        data-testid="add-track-input"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          if (files.length > 0) void addTracks(files)
          e.target.value = ''
        }}
      />
    </div>
  )
}
