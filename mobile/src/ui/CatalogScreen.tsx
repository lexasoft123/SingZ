import { GlassHeader } from '@singz/ui/native'
import { TorrentEntry } from '../features/torrent-feature'
import { GuideTarget, QuickStartWelcome, useGuideAnchor } from './QuickStart'
import { useMobileLayout } from './uiKit'
import { mobileSongVolumePersistence } from '../playback/song-volume-persistence'
import { Icon } from '@singz/ui/native/icons'
import { HeaderIconButton } from './HeaderIconButton'
import { LogButton } from './LogButton'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  DeviceEventEmitter,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View
} from 'react-native'
import { decodeAudioData } from 'react-native-audio-api'
import { useIsFocused } from '@react-navigation/native'
import { useLibraryRefresh } from './useLibraryRefresh'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  driveAccountEmail,
  driveAvailable,
  driveListProjects,
  driveSignedIn,
  driveSignIn,
  driveSignOut,
  driveStoredProjects
} from '../gdrive'
import { getCrumb, getStoredText, setCrumb, setStoredText } from '../latency'
import { fmtBytes, fmtMs, log } from '../log'
import { type OpeningTrack, createLoadingProgress, openingStatusKey, openingFraction, waitForProgressPaint } from '../loading-progress'
import type { MultitrackEngine } from '../engine'
import { addedTracks, STEM_ORDER_ALL, type LyricsDoc, type ProjectDoc } from '../model'
import {
  cacheUsage,
  clearCache,
  clearRoot,
  getRoot,
  isDownloaded,
  decodedBytes,
  listProjects,
  pickFolder,
  localProjectFile,
  readProjectText,
  releaseProject,
  releaseStems,
  type CacheUsage,
  type LoadedProject,
  type ProjectEntry,
  type RootInfo
} from '../projects'
import { nativePlayback } from '../playback/native'
import Swipeable from 'react-native-gesture-handler/ReanimatedSwipeable'
import Reanimated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated'
import {
  C,
  FolderGlyph,
  LyricsGlyph,
  PhoneGlyph,
  RedetectGlyph,
  SearchGlyph,
  Seg,
  splitSongName,
  StemTile,
  STEM_TILE_COLORS,
  TrashGlyph,
  white
} from './bits'
import { TEST } from './testhooks'
import type { AddSongRequest } from './AddSongSheet'
import { addSongHeadless, findLyrics, readSongFacts } from '../addflow'
import { deleteProject, pickAudioFile, writeLyrics, type PickedFile } from '../writer'
import {
  cancelSplit,
  clearSplitJob,
  failedJobHoldsEngine,
  splitAvailable,
  splitStatus,
  subscribeSplit,
  type SplitJobStatus
} from '../split/service'
import {
  splitFailureCopy,
  finishSplit,
  recordFailure,
  splitGate,
  startProjectSplit
} from '../split/flow'
import { pullFromDrive } from '../split/pull-from-drive'
import {
  BEAT_MODELS_MB,
  SPLIT_MODEL,
  beatModelsStatus,
  cancelBeatModels,
  cancelModelDownload,
  ensureBeatModels
} from '../analysis/models'
import { nativeMlGridAvailable } from '../analysis/native'
import { planAnalysis } from '../analysis/pipeline'
import {
  ANALYSIS_EVENT,
  analysisPending,
  startAnalysis,
  subscribeAnalysis,
  type AnalysisDone,
  type AnalysisProgress
} from '../analysis/run'
import { SPLIT_STEMS } from '../split/adopt'
import { getLocale, t, tn, type Key } from '../i18n'
import { records as moveRecords } from '../publish-record'
import {
  abandonMove,
  finishCompletedMoves,
  moveAllToDrive,
  moveSize,
  audioSignature,
  type BatchResult
} from '../publish'

const GDRIVE_ICON = require('../../assets/gdrive.png')
const SAMPLE_PROJECT = require('../../assets/sample/project.json') as ProjectDoc
const SAMPLE_LYRICS = require('../../assets/sample/lyrics.json') as LyricsDoc
const SAMPLE_STEMS: Record<string, number> = {
  vocals: require('../../assets/sample/stems/vocals.flac'),
  drums: require('../../assets/sample/stems/drums.flac'),
  bass: require('../../assets/sample/stems/bass.flac'),
  guitar: require('../../assets/sample/stems/guitar.flac'),
  piano: require('../../assets/sample/stems/piano.flac'),
  other: require('../../assets/sample/stems/other.flac')
}
const SAMPLE_DIR = '~sample'

/** Songs from which the library gets a search box. Below this the list is
 *  shorter than the screen and the box is clutter over something already
 *  readable; above it, finding a song by scrolling stops working. */
const SEARCH_FROM = 8

// iPhone and iPad are untranslated product names in every library locale.
// Keep the existing sentence translations while naming the actual device,
// including when an iPad window is as narrow as a phone.
const iosLibraryText = (key: Extract<Key, `phone.library.${string}Iphone`>): string =>
  t(key).replaceAll('iPhone', Platform.OS === 'ios' && Platform.isPad ? 'iPad' : 'iPhone')

interface Loading {
  track?: OpeningTrack
  dir: string
  msg: string
  frac: number
}

/**
 * Sizes as a SINGER reads them, which is why this is not `fmtBytes` from the
 * log. That one goes down to kB because a log line wants the real number;
 * this one floors at 1 MB, so a small song is never offered for deletion as
 * "0 MB". Two formatters on purpose — the log and the screen are different
 * audiences.
 */
/** One optional card action, living in the swipe — icon, not word. */
export interface CardSwipeAction {
  key: string
  label: string
  icon: React.ReactNode
  danger?: boolean
  onPress: () => void
}

/**
 * The revealed swipe actions. A component rather than inline JSX because it
 * needs a hook: at REST the actions must be fully invisible — Android's
 * renderer let the block's rounded corner bleed a 1px rim around the card
 * face's own corner arc, so every card wore an outline it had not earned
 * (measured on the API 36 emulator). Opacity keyed to the swipe progress
 * kills the bleed without touching the geometry. Callers wrap each onPress
 * with the Swipeable's close() so the card snaps shut when an action is
 * taken — a cancelled confirm otherwise left it hanging open.
 */
function SwipeActions({
  progress,
  actions
}: {
  progress: SharedValue<number>
  actions: CardSwipeAction[]
}): React.JSX.Element {
  const style = useAnimatedStyle(() => ({
    opacity: progress.value > 0.02 ? 1 : 0
  }))
  return (
    <Reanimated.View style={[style, s.swipeActionsRow]}>
      {actions.map((a, i) => (
        <Pressable
          key={a.key}
          onPress={a.onPress}
          accessibilityRole="button"
          accessibilityLabel={a.label}
          style={[
            s.swipeAction,
            a.danger === true && s.swipeActionDanger,
            i === actions.length - 1 && s.swipeActionLast
          ]}
        >
          {a.icon}
        </Pressable>
      ))}
    </Reanimated.View>
  )
}

const fmtSize = (bytes: number): string =>
  bytes >= 1e9
    ? t('phone.library.sizeGb', { n: (bytes / 1e9).toFixed(1).replace('.', getLocale() === 'ru' ? ',' : '.') })
    : t('phone.library.sizeMb', { n: Math.max(1, Math.round(bytes / 1e6)) })

/** The card's key · tempo line — singers pick songs by key, and both numbers
 *  are already saved in project.json. Same spelling as the Song sheet's Key
 *  row, compacted to card size. Null when the song has neither. */
const KEY_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B']
const keyTempoOf = (doc: ProjectDoc): string | null => {
  const k = doc.settings?.key
  const bpm = doc.settings?.beat?.bpm
  const parts: string[] = []
  if (k) parts.push(`${KEY_NAMES[k.pc % 12]} ${t(k.minor ? 'phone.player.header.keyMinor' : 'phone.player.header.keyMajor')}`)
  if (typeof bpm === 'number' && bpm > 0) parts.push(`${Math.round(bpm)} bpm`)
  return parts.length > 0 ? parts.join(' · ') : null
}

/**
 * The shelf this screen showed last, kept at MODULE scope on purpose.
 *
 * `projects` starts null on every mount and the screen renders a spinner
 * until the listing lands — measured at 75 ms on the sim with four phone
 * projects, more on a real phone — so returning from a song flashed a
 * spinner over an interface the singer had just been looking at ("Catalog
 * page flickering when swiping back from player"). Seeding from the last
 * list paints the shelf immediately and lets the refresh below replace it
 * quietly: the same stale-while-revalidate the Drive path already does
 * deliberately, applied to the mount.
 *
 * Carries its mode, because a folder library's list says nothing about the
 * phone's — and the mode state seeds from it too, so the header and the rows
 * cannot disagree for a frame. What it costs is the entries staying alive —
 * project docs and stem metadata, no audio: the buffers are the player's
 * and `releaseProject` frees those on the way out.
 */
let lastShelf: {
  mode: 'gdrive' | 'folder' | 'phone'
  items: ProjectEntry[]
  /** What each project holds on disk — what the ✓ and the cloud badge read. */
  usage: Record<string, CacheUsage>
  driveOn: boolean
  driveEmail: string | null
} | null = null

export default function CatalogScreen({
  active = true,
  engine,
  sampleRate,
  onLoaded,
  onOpenSettings,
  onQuickStart,
  onOpenLog,
  onOpenAddSong,
  onOpenTorrent,
  onCloseAddSong
}: {
  active?: boolean
  engine: MultitrackEngine
  sampleRate: number
  onLoaded: (p: LoadedProject) => void
  onQuickStart?: () => void
  onOpenSettings: () => void
  onOpenLog: () => void
  onOpenAddSong: (request: AddSongRequest) => void
  onOpenTorrent: (onDownloaded: (src: PickedFile) => void) => void
  onCloseAddSong: () => void
}): React.JSX.Element {
  const sampleGuideRef = useGuideAnchor('catalog-sample')
  const splitGuideRef = useGuideAnchor('catalog-split')
  const isFocused = useIsFocused()
  const insets = useSafeAreaInsets()
  const layout = useMobileLayout()
  const catalogWidth = Math.min(layout.width, 1120)
  const twoColumns = catalogWidth >= 900 * Math.max(1, layout.fontScale)
  const cardWidth = twoColumns ? (catalogWidth - 40 - 16) / 2 : undefined
  const [root, setRoot] = useState<RootInfo | null>(null)
  const [projects, setProjects] = useState<ProjectEntry[] | null>(lastShelf?.items ?? null)
  const [loading, setLoading] = useState<Loading | null>(null)
  const loadAbort = useRef<AbortController | null>(null)
  const [failedOpen, setFailedOpen] = useState<{ dir: string; mode: string; message: string } | null>(null)
  useEffect(() => () => { loadAbort.current?.abort() }, [])
  /**
   * Every step of the open that is in flight, with the millisecond it landed.
   *
   * The bar is the only thing that says where a song open spends its time, and
   * reading it off a screen is guesswork — a step that takes four seconds and
   * one that takes forty milliseconds look the same going past. `TEST.loadSteps()`
   * hands the sequence back so a driver can print it, which is how the native
   * path was found to reach 98% before the work had started.
   */
  const stepLog = useRef<{ t0: number; rows: { ms: number; frac: number; msg: string }[] }>({
    t0: 0,
    rows: []
  })
  const [error, setError] = useState<string | null>(null)
  /** "Add all local songs to Google Drive", while it runs: which song of how
   *  many, and how far through the whole batch. The song on its way cannot be
   *  opened or deleted mid-upload (movingRef answers that in callbacks). */
  const [moveBatch, setMoveBatch] = useState<{
    index: number
    count: number
    dir: string
    pct: number
    stopping: boolean
  } | null>(null)
  const movingRef = useRef<string | null>(null)
  const moveStop = useRef(false)
  /** Set before the first await and cleared in `finally`: two taps must never
   *  run two batches over the same songs, nor open two confirms. */
  const batchRunningRef = useRef(false)
  const confirmOpenRef = useRef(false)
  /** The phone song open in the player — busy for a move while the player
   *  has it. Set on open, cleared whenever the catalog is back in focus: the
   *  Add-song sheet, the Log and Settings unfocus it too. */
  const openedPhoneDirRef = useRef<string | null>(null)
  const isFocusedRef = useRef(true)
  const loadingDirRef = useRef<string | null>(null)
  /** A phone song whose delete is in flight: not the batch's to move. */
  const deletingDirRef = useRef<string | null>(null)
  /** The offer itself: every movable song on this phone and what it costs to
   *  send — its stems, or its source track for a song with none. */
  const [driveOffer, setDriveOffer] = useState<{
    dirs: string[]
    bytes: number
    /** Songs whose audio the Drive library already has: they stay. */
    copies: number
    /** Every song in the phone library, offered or not. */
    total: number
  } | null>(null)
  /** Phone songs the Drive library already holds (same stems), marked on
   *  their cards: in both lists, and the singer should see why. */
  const [driveCopies, setDriveCopies] = useState<ReadonlySet<string>>(() => new Set())
  /** What the app was doing when it died last time, if it did.
   *
   *  Kept apart from `error` on purpose. That one slot was carrying six
   *  unrelated things — a crash report, a rejected file pick, a folder-picker
   *  failure, a listing failure, a sign-in failure and a song-load failure —
   *  so whichever spoke last silenced the rest, and nothing cleared it but the
   *  next action that happened to. This one is durable, is the only one worth
   *  acting on, and unlike the others it has somewhere to go: the Log. */
  const [crashNote, setCrashNote] = useState<string | null>(null)
  /** Library source: Drive API / picked folder (SAF, iCloud) / on-device. */
  /* Seeded from the same cache as the shelf, so the source the header names
     and the rows underneath it agree on the very first frame. Within a
     session the last mode IS the mode; the pref read below still runs and
     still wins, it just usually agrees. */
  const [mode, setMode] = useState<'gdrive' | 'folder' | 'phone'>(lastShelf?.mode ?? 'phone')
  const [modeReady, setModeReady] = useState(lastShelf != null)
  const [shelfReady, setShelfReady] = useState(lastShelf != null)
  /* Seeded with the rows, because they are read TOGETHER: a signed-in Drive
     library remounting with driveOn false renders its own "Sign in to see
     it" banner over the songs for a frame (photographed on the phone). */
  const [driveEmail, setDriveEmail] = useState<string | null>(lastShelf?.driveEmail ?? null)
  const [driveOn, setDriveOn] = useState(lastShelf?.driveOn ?? false)
  const [pulling, setPulling] = useState(false)
  /** What each project holds on this phone: total bytes and the size of every
   *  file present, which is what the ✓ compares against project.json. */
  const [usage, setUsage] = useState<Record<string, CacheUsage>>(lastShelf?.usage ?? {})
  /** The listing on screen is the stored one; the refresh behind it failed. */
  const [offline, setOffline] = useState(false)
  /** The add-a-song sheet (phone library only). The pick happens BEFORE the
   *  native route exists, and that order is the
   *  whole point: iOS presents one view controller at a time, so a sheet that
   *  opened its own picker put two presentations in flight from one commit —
   *  UIKit kept the picker ("waiting for a delayed presention to complete")
   *  and silently refused the sheet, which then ran its whole flow invisibly.
   *  One presentation at a time makes that unrepresentable. */
  const [addOpen, setAddOpen] = useState(false)
  /** `addOpen` as the driver hooks read it. Opening the sheet pushes its own
   *  route, which takes focus away from the catalog, and the hook effect stops
   *  republishing the moment focus goes (it says why it must). A hook that
   *  closed over the state kept the value from BEFORE the sheet opened, so
   *  `__test.setAddOpen(false)` closed nothing, the catalog never came back
   *  into focus, and every hook it publishes stayed frozen behind the sheet. */
  const addOpenRef = useRef(false)
  const refreshRef = useRef<((force?: boolean) => Promise<void>) | null>(null)
  const presentAddRef = useRef<(src: PickedFile) => void>(() => {})
  /** A pick is on screen: no sheet exists yet to hold that state. */
  const picking = useRef(false)
  /** A cancel during the model load has to wait for ORT's blocking load to
   *  return — the engine only checks between chunks. Saying nothing makes the
   *  button look broken (it did, in the field), so the card says what it is
   *  doing and the tap still lands. */
  const [cancelPending, setCancelPending] = useState(false)
  /** Bumping this token abandons any in-flight load (switch or cancel). */
  const token = useRef(0)
  // Switching the library retires its in-flight open, including native I/O.
  useEffect(() => () => {
    token.current++
    loadAbort.current?.abort()
    loadAbort.current = null
    setLoading(null)
  }, [mode])
  /** Bumping this drops a superseded listing (mode switched mid-flight). */
  const listSeq = useRef(0)
  /* Which library the newest listing was asked for. The cache below pairs
     items with THIS, not with whatever `mode` happens to be current when the
     items land: a mode switch renders before its refresh resolves, so the
     current value there would file the old library's rows under the new
     library's name. Set by the listing that wins `listSeq`, so an overtaken
     refresh cannot claim the pairing either. */
  const modeOfList = useRef<'gdrive' | 'folder' | 'phone'>(lastShelf?.mode ?? 'phone')

  /** What the singer typed into the library search box (see `shown`). */
  const [query, setQuery] = useState('')

  /** The song's own name, which is what the singer searches and sorts by. */
  const titleOf = (p: ProjectEntry): string => p.doc.name ?? p.dir

  /** The library in a fixed, findable order.
   *
   *  `listProjects` returns whatever the filesystem or Drive handed back, so
   *  the same library came out in a different order on each source and the
   *  same card moved between refreshes. Sorted by name, numeric so "Take 2"
   *  sorts before "Take 10", and case- and accent-insensitive so a lowercase
   *  title does not sink to the bottom. */
  const sorted = useMemo(
    () =>
      (projects ?? []).slice().sort(
        (a, b) =>
          titleOf(a).localeCompare(titleOf(b), undefined, {
            numeric: true,
            sensitivity: 'base'
          }) ||
          // 'base' calls "Ballad" and "ballad" EQUAL, and a stable sort then
          // falls back to whatever order the listing arrived in — which is
          // the one thing this memo exists to stop. The folder name is
          // unique, so it makes the order total.
          a.dir.localeCompare(b.dir)
      ),
    [projects]
  )

  /** What the list actually renders: the sorted library, narrowed to what the
   *  singer is looking for. */
  const q = query.trim().toLowerCase()
  const shown = useMemo(
    () => (q ? sorted.filter(p => titleOf(p).toLowerCase().includes(q)) : sorted),
    [sorted, q]
  )

  /** The floating search bar rides above the keyboard on iOS (Android's
   *  adjustResize moves the whole window, so the absolute bar rises free).
   *  Same measurement AddSongSheet trusts. */
  const [kbInset, setKbInset] = useState(0)
  // The app's own "ready" mark for the cold-restart timing: a phone-clock
  // stamp in the pref store the player-session harness polls through
  // `run-as`, so the restart is timed with no JS evaluation on a booting
  // thread (a 100 ms inspector poll during boot was the last thing on the
  // JS thread before a Fabric first-commit crash on the POCO, measured once).
  useEffect(() => {
    void setStoredText('singz.boot', String(Date.now()))
  }, [])

  useEffect(() => {
    if (Platform.OS !== 'ios') return
    const onShow = Keyboard.addListener('keyboardWillChangeFrame', e =>
      setKbInset(Math.max(0, e?.endCoordinates?.height ?? 0))
    )
    const onHide = Keyboard.addListener('keyboardWillHide', () => setKbInset(0))
    return () => {
      onShow.remove()
      onHide.remove()
    }
  }, [])

  /* Ready or not — the library's one question: can you sing this now? A
   * split song is ready; an unsplit one states its next step. The groups
   * render headers only when BOTH exist, so a library that is all one thing
   * (every Drive library — the desktop splits before it syncs) stays the
   * flat alphabetical list it always was. Deliberately NOT connectivity-
   * aware: a cloud song counts as ready even offline, because a list that
   * reorders itself when the wifi drops is churn, not honesty — the ☁ and
   * the ✓ already carry the download fact. */
  const isSplit = (p: ProjectEntry): boolean => Object.keys(p.stems).length > 0
  const readyShown = shown.filter(isSplit)
  const pendingShown = shown.filter(p => !isSplit(p))

  /** The bundled sample is a song in this list like any other, so it answers
   *  to the search too — left unfiltered it sat under two matches looking
   *  like a third. */
  const sampleTitle = t('phone.library.sampleTitle', { name: SAMPLE_PROJECT.name })
  const sampleShown = !q || sampleTitle.toLowerCase().includes(q)

  /** A project's name for the cards that only know its directory. The split
   *  and analysis cards were titling themselves with the folder slug while
   *  every other surface said `doc.name` — during the longest wait in the app,
   *  the song stopped being called by its name. */
  const nameOf = useCallback(
    (dir: string): string => (projects ?? []).find(p => p.dir === dir)?.doc?.name ?? dir,
    [projects]
  )

  /** `seq` is a listing's `listSeq` ticket: an overtaken refresh must not
   *  write usage, because usage rides in the shelf cache and would be filed
   *  against the winning listing's mode. The delete paths pass nothing —
   *  they answer to a tap, not to a listing. */
  const loadUsage = useCallback(async (seq?: number) => {
    const rows = await cacheUsage()
    if (seq != null && seq !== listSeq.current) return
    const map: Record<string, CacheUsage> = {}
    for (const r of rows) map[r.project] = r
    setUsage(map)
  }, [])

  /** Add a song: the system picker first, the sheet only once a file is in
   *  hand (presenting both at once loses the sheet). Cancelling
   *  the picker leaves nothing open, which is what cancelling should do. */
  const beginAdd = useCallback(async () => {
    // A pick in flight has no sheet to speak for it, so the second tap is
    // stopped here rather than by the natives' "busy" reject (which would
    // shout an error at the singer for what is a double tap).
    if (addOpen || picking.current) return
    picking.current = true
    log('song', 'add-song: opening the picker')
    let picked: PickedFile | null = null
    try {
      setError(null)
      picked = await pickAudioFile()
    } catch (e) {
      // With the pick out here, this catch IS the error UI — a rejected pick
      // used to reach the sheet and say so; silence would read as the app
      // ignoring the tap.
      const msg = String(e instanceof Error ? e.message : e)
      log('song', `add-song: the picker failed — ${msg}`, 'error')
      setError(t('phone.library.pickFailed', { msg }))
      return
    } finally {
      picking.current = false
    }
    if (!picked) {
      log('song', 'add-song: picker cancelled')
      return
    }
    log('song', `add-song: picked ${picked.name} (${fmtBytes(picked.size)})`)
    presentAddRef.current(picked)
  }, [addOpen])

  const refresh = useCallback(
    async (force = false) => {
      if (!modeReady) return
      const my = ++listSeq.current
      modeOfList.current = mode
      try {
        setError(null)
        if (mode === 'gdrive') {
          setRoot({ kind: 'picked', path: 'gdrive', name: 'Google Drive' })
          // Stale-while-revalidate, and the stale copy outlives the process:
          // whatever listing we have shows INSTANTLY (a song outlives the
          // freshness window, and a spinner on every exit reads as the
          // library re-downloading), then the network replaces it quietly.
          // The full-screen spinner is ONLY for an empty screen — on
          // pull-to-refresh the pull indicator is already spinning.
          // Publish one local snapshot: a catalog without its account and
          // file status changes header height and remounts rows moments later.
          // These reads touch only preferences and disk, never the network.
          const [cached, signed, email, rows] = await Promise.all([
            driveStoredProjects(), driveSignedIn(), driveAccountEmail(), cacheUsage()
          ])
          if (my !== listSeq.current) return
          setDriveOn(signed)
          setDriveEmail(email)
          setUsage(Object.fromEntries(rows.map(r => [r.project, r])))
          setProjects(signed ? (cached?.length ? cached : null) : [])
          setShelfReady(true)
          if (!signed) return
          try {
            const fresh = await driveListProjects(force)
            if (my === listSeq.current) {
              setProjects(fresh)
              setOffline(false)
            }
          } catch (e) {
            // No signal is not an error when the phone already knows the
            // library — say so quietly rather than replacing a working
            // catalog with red text.
            if (!cached?.length) throw e
            if (my === listSeq.current) setOffline(true)
          }
        } else {
          const r = await getRoot()
          const list = await listProjects()
          if (my === listSeq.current) {
            setRoot(r)
            setProjects(list)
          }
        }
        void loadUsage(my)
      } catch (e) {
        if (my === listSeq.current) {
          setError(String(e instanceof Error ? e.message : e))
          setProjects([])
        }
      } finally {
        if (my === listSeq.current) setShelfReady(true)
      }
    },
    [mode, modeReady, loadUsage]
  )

  refreshRef.current = (force?: boolean) => refresh(force)
  isFocusedRef.current = isFocused
  loadingDirRef.current = loading?.dir ?? null
  const presentAdd = useCallback(
    (src: PickedFile): void => {
      addOpenRef.current = true
      if (TEST) {
        TEST.addOpen = true
        TEST.addSheetShown = false
      }
      setAddOpen(true)
      onOpenAddSong({
        src,
        sampleRate,
        onShown: () => {
          log('song', 'add-song sheet: on screen')
          if (TEST) TEST.addSheetShown = true
        },
        onStep: (k, seconds) => {
          if (TEST) {
            TEST.addSheetStep = k
            TEST.addSheetSecs = seconds
          }
        },
        onClose: addedDir => {
          addOpenRef.current = false
          setAddOpen(false)
          if (TEST) {
            TEST.addOpen = false
            TEST.addSheetShown = false
          }
          if (addedDir) void refreshRef.current?.()
        }
      })
    },
    [onOpenAddSong, sampleRate]
  )
  presentAddRef.current = presentAdd

  /* Native-stack keeps the catalog mounted underneath the player so the iOS
     back gesture can reveal the real shelf. Re-read it whenever that shelf
     becomes current; the old conditional router got the same refresh from a
     full remount after every song. */
  useLibraryRefresh(active && isFocused && modeReady, mode === 'gdrive', refresh)

  /* One writer for the cache above, so no listing path can forget it. The
     four facts are cached together because they are READ together: rows with
     no usage draw every song as a cloud to download, and a signed-in library
     with driveOn false draws a sign-in banner over songs it already has. A
     shelf seeded from three of the four is still a flicker, just a subtler
     one. `offline` deliberately stays out: it is a fact about this second's
     network, and the header would claim "no signal" before anything looked. */
  useEffect(() => {
    if (projects != null)
      lastShelf = {
        mode: modeOfList.current,
        items: projects,
        usage,
        driveOn,
        driveEmail
      }
  }, [projects, usage, driveOn, driveEmail])

  useEffect(() => {
    void (async () => {
      try {
        const m = await getStoredText('singz.libMode')
        if (m === 'gdrive' && driveAvailable()) setMode('gdrive')
        else if (m === 'folder') setMode('folder')
        else {
          const r = await getRoot()
          setMode(r.kind === 'picked' ? 'folder' : 'phone')
        }
      } catch (e) {
        log('catalog', `Could not read library preference: ${String(e)}`)
      } finally {
        setModeReady(true)
      }
    })()
    void getCrumb().then(c => {
      if (c) {
        setCrashNote(c)
        void setCrumb('')
      }
    })
  }, [])

  const selectMode = useCallback(
    (next: 'gdrive' | 'folder' | 'phone'): void => {
      // Opening a picked folder moves the root the batch reads its songs'
      // docs from; Drive and this phone leave it where it is.
      if (next === 'folder' && batchRunningRef.current) {
        Alert.alert(t('phone.library.moveBusyTitle'), t('phone.library.moveBusyBody'))
        return
      }
      void (async () => {
        try {
          setError(null)
          if (next === 'phone') await clearRoot()
          if (next === 'folder') {
            const r = await getRoot()
            if (r.kind !== 'picked') {
              const picked = await pickFolder()
              if (!picked) return // kept the current source
            }
          }
          setMode(next)
          // a query typed against the phone library means nothing against Drive
          setQuery('')
          void setStoredText('singz.libMode', next)
        } catch (e) {
          setError(String(e instanceof Error ? e.message : e))
        }
      })()
    },
    [mode, root]
  )

  const driveSignInFlow = useCallback(async () => {
    try {
      setError(null)
      await driveSignIn()
      setDriveOn(true)
      await refresh()
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      // Backing out of the consent screen is a completed choice, not a fault.
      // It was being reported back as red error text ("Google sign-in was
      // cancelled"), telling the singer their own tap had gone wrong. Same
      // idiom as the split and the model download.
      if (!msg.toLowerCase().includes('cancel')) setError(msg)
    }
  }, [refresh])

  const openDrive = useCallback(async () => {
    setMode('gdrive')
    void setStoredText('singz.libMode', 'gdrive')
    if (!(await driveSignedIn())) await driveSignInFlow()
  }, [driveSignInFlow])

  const cancelLoad = useCallback(() => {
    token.current++
    loadAbort.current?.abort()
    loadAbort.current = null
    setLoading(null)
    void loadUsage()
  }, [loadUsage])

  const forget = useCallback(
    async (project: string) => {
      try {
        await clearCache(project)
        await loadUsage()
      } catch (e) {
        setError(String(e instanceof Error ? e.message : e))
      }
    },
    [loadUsage]
  )

  /** Long-press a downloaded song: drop its files, keep it in the library. */
  const confirmForget = useCallback(
    (entry: ProjectEntry) => {
      const have = usage[entry.dir]?.bytes ?? 0
      if (have <= 0) return
      Alert.alert(
        entry.doc.name ?? entry.dir,
        t('phone.library.forgetBody', { size: fmtSize(have) }),
        [
          { text: t('phone.library.keepIt'), style: 'cancel' },
          {
            text: t('phone.library.remove'),
            style: 'destructive',
            onPress: () => void forget(entry.dir)
          }
        ]
      )
    },
    [forget, usage]
  )

  const confirmForgetAll = useCallback(
    (total: number) => {
      Alert.alert(
        t('phone.library.freeUpSpace'),
        t('phone.library.freeUpSpaceBody', { size: fmtSize(total) }),
        [
          { text: t('phone.library.keepThem'), style: 'cancel' },
          {
            text: t('phone.library.delete'),
            style: 'destructive',
            onPress: () => void forget('')
          }
        ]
      )
    },
    [forget]
  )

  const openEntry = useCallback(
    async (entry: ProjectEntry) => {
      loadAbort.current?.abort()
      const abort = new AbortController()
      loadAbort.current = abort
      setFailedOpen(null)
      const tok = ++token.current
      setError(null)
      stepLog.current = { t0: Date.now(), rows: [] }
      setLoading({ dir: entry.dir, msg: t('phone.library.opening'), frac: 0 })
      let completedFraction = 0
      const progress = createLoadingProgress<Loading>(setLoading,
        () => tok === token.current && !abort.signal.aborted)
      try {
        const pickedRoot =
          mode === 'folder' ? (root?.kind === 'picked' ? root : await getRoot()) : null
        if (mode === 'folder' && pickedRoot?.kind !== 'picked')
          throw new Error(t('phone.library.folderInactive'))
        const metronomeRef =
          mode === 'gdrive'
            ? ({ source: 'gdrive', dir: entry.dir } as const)
            : mode === 'folder'
              ? ({
                  source: 'picked',
                  dir: entry.dir,
                  root: pickedRoot?.path ?? ''
                } as const)
              : ({ source: 'phone', dir: entry.dir } as const)
        if (metronomeRef.source === 'picked' && !metronomeRef.root)
          throw new Error(t('phone.library.folderIdentityUnavailable'))
        const entryForLoad: ProjectEntry = { ...entry, metronomeRef }
        const loaded = await nativePlayback.load({
          entry: entryForLoad,
          signal: abort.signal,
          engine,
          sampleRate,
          onStep: (msg, frac, activity, track) => {
            if (tok !== token.current) return
            stepLog.current.rows.push({ ms: Date.now() - stepLog.current.t0, frac, msg })
            completedFraction = openingFraction(completedFraction, frac)
            progress.update({ dir: entry.dir,
              msg: track ? `${t(openingStatusKey(activity)).replace(/(?:…|\.{3})$/, '')} · ${track.label}` : t(openingStatusKey(activity)),
              track,
              frac: completedFraction })
          },
          crumb: setCrumb,
          isCurrent: () => tok === token.current
        })
        if (tok !== token.current) {
          await loaded.nativePlayback?.unload('catalog load superseded')
          releaseProject(loaded) // superseded by another tap — don't strand its stems
          return
        }
        await setCrumb('')
        stepLog.current.rows.push({ ms: Date.now() - stepLog.current.t0, frac: 1, msg: 'open' })
        progress.finish({ dir: entry.dir, msg: t('phone.library.ready'), frac: 1 })
        // Give the completed bar a paint opportunity, without a timed dwell.
        await waitForProgressPaint()
        if (tok !== token.current || abort.signal.aborted) {
          await loaded.nativePlayback?.unload('catalog completion superseded')
          releaseProject(loaded)
          return
        }
        setLoading(null)
        // the player has it from here (while loading, loadingDirRef answers);
        // a load that failed or was superseded never gets this far
        if (mode === 'phone') openedPhoneDirRef.current = entry.dir
        onLoaded({ ...loaded, library: mode, metronomeRef })
        // A phone-library song missing its grid (or carrying an older
        // detector's) is analysed now, behind the player — the desktop's
        // on-open rule. Only the phone's own library: a picked folder or
        // Drive is the desktop's to write. The vocals' length is unknown here
        // (null), so the length rule for a stored melody is not judged from
        // this trigger — it is applied inside a run started for any other
        // reason; a phone-split song's line was tracked from its own vocals,
        // so nothing is lost. A song still waiting for its split has no
        // drums/vocals stems yet, so the plan asks for nothing there.
        if (mode === 'phone') {
          // mlNow=true here is the OPTIMISTIC question — "would the models,
          // if present, change the answer?" — so a song declared gridless
          // before the beat models arrived is handed to the runner, which
          // asks the real question (models on disk, stems the core reads)
          // and plans again; when they are not, it finds nothing to do and
          // costs one stat. Asking pessimistically would leave that song
          // gridless forever after the download.
          const plan = planAnalysis(entry.doc, entry.stems, null, true)
          // plan.compact alone re-queues a v1 WAV project whose detectors
          // are all current — the phone-died-during-the-encode case. The
          // runner re-checks the native probe and does nothing on a build
          // that cannot encode, same cost as any other no-op plan.
          if (plan.beat || plan.key || plan.melody || plan.compact)
            startAnalysis(entry.dir, entry.stems, loaded.lyrics)
        }
      } catch (e) {
        progress.stop()
        await setCrumb('')
        if (tok === token.current) {
          setLoading(null)
          const message = String(e instanceof Error ? e.message : e)
          if (mode === 'gdrive') setFailedOpen({ dir: entry.dir, mode, message })
          else setError(message)
          void loadUsage()
        }
      } finally {
        progress.stop()
        if (loadAbort.current === abort) loadAbort.current = null
      }
    },
    [engine, onLoaded, sampleRate, mode, root, loadUsage]
  )

  const openSample = useCallback(async () => {
    loadAbort.current?.abort()
    loadAbort.current = null
    setFailedOpen(null)
    const tok = ++token.current
    setError(null)
    try {
      const ids = STEM_ORDER_ALL.filter(s => s in SAMPLE_STEMS)
      const stems: LoadedProject['stems'] = []
      // The sample decodes from bundled assets, so it never touches
      // loadProject and used to leave no trace at all — which is the worst
      // possible gap, because a tester with no library of their own has
      // nothing else to open.
      log('song', `opening the bundled sample · ${ids.length} lanes`)
      const openedAt = Date.now()
      const spent: string[] = []
      for (let i = 0; i < ids.length; i++) {
        if (tok !== token.current) return releaseStems(stems)
        setLoading({
          dir: SAMPLE_DIR,
          msg: t('phone.library.decoding', { id: ids[i], i: i + 1, n: ids.length }),
          frac: i / ids.length
        })
        const t0 = Date.now()
        stems.push({
          id: ids[i],
          buffer: await decodeAudioData(SAMPLE_STEMS[ids[i]], sampleRate)
        })
        spent.push(`${ids[i]} ${fmtMs(Date.now() - t0)}`)
      }
      if (tok !== token.current) return
      setLoading(null)
      log(
        'song',
        `opened the bundled sample — ${stems.length} lanes in ${fmtMs(Date.now() - openedAt)} · ` +
          `${fmtBytes(decodedBytes(stems))} decoded · decode ${spent.join(', ')}`
      )
      const sampleDoc = await mobileSongVolumePersistence.resolve(
        { source: 'readonly', dir: 'bundled-sample' }, SAMPLE_PROJECT
      )
      if (tok !== token.current) return releaseStems(stems)
      onLoaded({
        name: SAMPLE_PROJECT.name,
        doc: sampleDoc,
        lyrics: SAMPLE_LYRICS,
        stems
      })
    } catch (e) {
      if (tok === token.current) {
        setLoading(null)
        const msg = String(e instanceof Error ? e.message : e)
        log('song', `the bundled sample failed to open — ${msg}`, 'error')
        setError(msg)
      }
    }
  }, [onLoaded, sampleRate])

  const changeFolder = useCallback(async () => {
    try {
      const picked = await pickFolder()
      if (picked) {
        await refresh()
        setTimeout(() => void refresh(), 1500)
      }
    } catch (e) {
      setError(t('phone.library.folderPickerError', { error: String(e instanceof Error ? e.message : e) }))
    }
  }, [refresh])

  /** Find synced lyrics later, from the card — the down-verdict path. */
  const findLyricsFor = useCallback(
    async (p: ProjectEntry) => {
      try {
        setLoading({ dir: p.dir, msg: t('phone.library.lookingForLyrics'), frac: 0.5 })
        log('lyrics', `Library lookup: ${p.dir}`)
        const docJson = await readProjectText(p.dir, 'project.json')
        const doc = JSON.parse(docJson) as ProjectDoc
        // real duration (LRCLIB match tolerance) + the file's own artist tag;
        // the confirmed project name outranks whatever the tag title says
        const songPath = await localProjectFile(p.dir, doc.songFile)
        const facts = await readSongFacts(songPath, doc.songFile, sampleRate)
        const outcome = await findLyrics({
          title: doc.name,
          artist: facts.artist,
          durationSec: facts.durationSec
        }, { retry: true })
        if (typeof outcome === 'object') {
          // writeLyrics enters the shared project transaction and re-reads
          // NOW: the lookup took seconds, and a project deleted meanwhile
          // must fail rather than be resurrected with only its lyrics.
          await writeLyrics(p.dir, outcome.hit)
          setLoading(null)
          await refresh()
        } else {
          setLoading(null)
          Alert.alert(
            t('phone.library.noLyricsYet'),
            outcome === 'down' ? t('phone.library.lyricsServiceDown') : t('phone.library.lyricsNoMatch')
          )
        }
      } catch (e) {
        log('lyrics', `Library lookup failed: ${String(e instanceof Error ? e.message : e)}`, 'error')
        setLoading(null)
        setError(String(e instanceof Error ? e.message : e))
      }
    },
    [refresh, sampleRate]
  )

  /**
   * The split job's card state. job.json (via splitStatus) is the truth —
   * this state is a viewer over it plus the live event stream; a relaunch
   * mid-split reconstructs the card from the file alone.
   */
  type SplitUi =
    | null
    // Bringing a Drive-only song home before splitting it — no job.json
    // exists yet, so this phase is never reconstructed after a relaunch the
    // way the ones below are; a killed pull is simply started again, safely
    // (pullFromDrive resumes on its own). project is the ORIGINAL Drive
    // name throughout, so the card matches the entry the singer is looking
    // at even though the song is about to move to a different tab.
    | { phase: 'pulling'; project: string }
    | { phase: 'model'; project: string; gotMB: number; totalMB: number }
    | {
        phase: 'run'
        project: string
        text: string
        frac: number
        /** Whether the job has been heard from at all — a progress event or
         *  job.json. A card still waiting for its first sign of life when the
         *  liveness poll finds no file is a start that never happened, not a
         *  job that cleaned up after itself. */
        started: boolean
      }
    | { phase: 'adopting'; project: string }
    | { phase: 'failed'; project: string; error: string; attempts: number; sessionId?: string; currentSessionId?: string }
  const [splitUi, setSplitUi] = useState<SplitUi>(null)
  // The latest card, for the liveness poll: its timer closes over the render
  // that armed it, and `started` flips inside a run without re-arming.
  const splitUiRef = useRef<SplitUi>(null)
  useEffect(() => {
    splitUiRef.current = splitUi
  }, [splitUi])
  const adoptingRef = useRef(false)
  const splitStartSeq = useRef(0)
  const splitStopRef = useRef<Promise<void> | null>(null)
  useEffect(() => () => { splitStartSeq.current += 1 }, [])

  /* Beat / key / melody for a phone-library project (Phase 4). One queue
   * app-wide (analysis/run.ts); the card below is a viewer over its progress. */
  const [analysisUi, setAnalysisUi] = useState<AnalysisProgress | null>(null)
  useEffect(() => (active ? subscribeAnalysis(setAnalysisUi) : undefined), [active])
  // A landed analysis changed a doc on disk; the listing must say so, or the
  // next open of that song would ask for the same analysis again off a stale
  // entry.doc.
  useEffect(() => {
    if (!active) return
    const sub = DeviceEventEmitter.addListener(ANALYSIS_EVENT, (e: AnalysisDone) => {
      if (e.changed) void refresh()
    })
    return () => sub.remove()
  }, [active, refresh])
  const kickAnalysis = useCallback(
    async (dir: string, stems: Record<string, string>, force = false) => {
      let lyrics: LyricsDoc | null = null
      try {
        lyrics = JSON.parse(await readProjectText(dir, 'lyrics.json')) as LyricsDoc
      } catch {
        lyrics = null // no lyrics yet — the grid does without the line cues
      }
      /* `force` belongs to the swipe's redetect ONLY: unforced runs honour
         every stamp and stored no-grid verdict, so on a song with a current
         grid — the normal state — an unforced "detect again" plans nothing
         and shows nothing, the exact silent no-op this file outlawed. */
      startAnalysis(dir, stems, lyrics, force)
    },
    []
  )

  /* The "better beats" offer (Phase 4b): the Beat This! models are an
   * optional 87 MB extra — the neural lattice the desktop's packs carry,
   * which holds a grid through drumless intros and rubato the drums-first
   * tracker loses. Offered in the phone library only when the installed
   * native can use them AND the library holds at least one song with stems
   * to hear them on — an empty library, or one of unsplit songs, has
   * nothing the models would change yet, so it is not asked. Dismissing
   * keeps it away (one pref). Never started on anyone's behalf — 87 MB is a
   * tap, not a side effect. What the download changes is stated on the
   * card: songs the detector has not heard yet, and any it found no grid
   * in; a song already holding a current grid keeps it (desktop semantics —
   * there is no re-analyse here either). */
  type BeatModelsUi =
    | null
    | { phase: 'offer' }
    | { phase: 'downloading'; gotMB: number; totalMB: number }
  const [beatModelsUi, setBeatModelsUi] = useState<BeatModelsUi>(null)
  const BEAT_MODELS_DISMISSED = 'singz.beatModels.dismissed'
  // Keyed on `projects` (a new array every refresh), not on a derived
  // boolean: the models are a fact about the DISK, and whether they are
  // there is re-asked whenever the library is re-read — the way the ✓ on a
  // song is re-asked of its files. A boolean that happened not to flip
  // would have frozen the first answer for the session (measured: the
  // offer stayed hidden after the files were gone, because the effect had
  // no reason to look again).
  useEffect(() => {
    if (!active) return
    const anyStemmed = (projects ?? []).some(p => Object.keys(p.stems).length > 0)
    if (mode !== 'phone' || !nativeMlGridAvailable() || !anyStemmed) {
      setBeatModelsUi(cur => (cur?.phase === 'downloading' ? cur : null))
      return
    }
    let alive = true
    void (async () => {
      if ((await getStoredText(BEAT_MODELS_DISMISSED)) === '1') return
      const st = await beatModelsStatus()
      if (!alive) return
      // The disk is the truth both ways: present → no offer (and not while
      // a download is in flight, which is its own card state).
      setBeatModelsUi(cur =>
        cur?.phase === 'downloading' ? cur : st.have ? null : { phase: 'offer' }
      )
    })()
    return () => {
      alive = false
    }
  }, [active, mode, projects])
  const fetchBeatModels = useCallback(async () => {
    setBeatModelsUi({
      phase: 'downloading',
      gotMB: 0,
      totalMB: BEAT_MODELS_MB
    })
    try {
      await ensureBeatModels((got, total) =>
        setBeatModelsUi({
          phase: 'downloading',
          gotMB: Math.round(got / 1e6),
          totalMB: Math.round(total / 1e6)
        })
      )
      setBeatModelsUi(null)
      // Songs already declared gridless before the models were here are
      // asked once more — the runner re-plans with the real answer. The
      // catalog's next open does this per song anyway; this just does not
      // make the singer reopen every one.
      for (const p of projects ?? []) {
        if (p.doc && Object.keys(p.stems).length > 0) {
          const plan = planAnalysis(p.doc, p.stems, null, true)
          if (plan.beat) void kickAnalysis(p.dir, p.stems)
        }
      }
    } catch (e) {
      setBeatModelsUi({ phase: 'offer' })
      const msg = String(e instanceof Error ? e.message : e)
      if (!msg.includes('cancelled')) Alert.alert(t('phone.library.couldNotDownloadBeatModels'), msg)
    }
  }, [projects, kickAnalysis])
  /** 87 MB started from a bare text link, while deleting one song took a
   *  long-press, a menu, a destructive item and a second dialog — the ceremony
   *  ran opposite to the consequence. This is the cheaper half to put right. */
  const confirmBeatModels = useCallback(() => {
    Alert.alert(
      t('phone.library.downloadBeatModelsTitle'),
      t('phone.library.downloadBeatModelsBody', { mb: BEAT_MODELS_MB }),
      [
        { text: t('phone.library.notNow'), style: 'cancel' },
        { text: t('phone.library.download'), onPress: () => void fetchBeatModels() }
      ]
    )
  }, [fetchBeatModels])

  const dismissBeatModels = useCallback(() => {
    setBeatModelsUi(null)
    void setStoredText(BEAT_MODELS_DISMISSED, '1')
  }, [])

  const adoptDone = useCallback(
    async (status: SplitJobStatus): Promise<void> => {
      if (adoptingRef.current) return
      adoptingRef.current = true
      setSplitUi({ phase: 'adopting', project: status.projectDir })
      try {
        await finishSplit(status.projectDir, status.jobDir)
        setSplitUi(null)
        await refresh()
        // Six stems in place — now the beat, the key and the melody, the way
        // the desktop would on its first open. Off the tap's critical path:
        // the card below tracks it, and a song opened meanwhile picks the
        // grid up when it lands.
        void kickAnalysis(status.projectDir, Object.fromEntries(SPLIT_STEMS.map(id => [id, 'wav'])))
      } catch (e) {
        setSplitUi({
          phase: 'failed',
          project: status.projectDir,
          error: String(e instanceof Error ? e.message : e),
          attempts: 0
        })
      } finally {
        adoptingRef.current = false
      }
    },
    [refresh, kickAnalysis]
  )

  const showFailed = useCallback(async (status: SplitJobStatus, fallbackError: string) => {
    const attempts = await recordFailure(status.srcPath, status.updatedAtMs, status.error ?? fallbackError)
    setSplitUi({
      phase: 'failed',
      project: status.projectDir,
      error: status.error ?? fallbackError,
      sessionId: status.sessionId,
      currentSessionId: status.currentSessionId,
      attempts
    })
  }, [])

  // One subscription while this retained scene is visible: events only flow
  // while the service lives, and every terminal state is re-checked against
  // the durable file when the scene becomes active again.
  useEffect(() => {
    if (!active) return
    const unsubscribe = subscribeSplit(
      p => {
        setSplitUi(cur => {
          if (!cur || (cur.phase !== 'run' && cur.phase !== 'model')) return cur
          const project = cur.project
          if (p.stage === 'decode') {
            return {
              phase: 'run',
              project,
              text: t('phone.library.readingTheSong'),
              frac: p.frac * 0.05,
              started: true
            }
          }
          if (p.stage === 'resample' || p.stage === 'load-model') {
            return {
              phase: 'run',
              project,
              text: t('phone.library.warmingUp'),
              frac: 0.06,
              started: true
            }
          }
          if (p.stage === 'chunk' && p.total > 0) {
            return {
              phase: 'run',
              project,
              text: t('phone.library.splittingChunk', { done: p.done, total: p.total }),
              frac: 0.08 + 0.92 * (p.done / p.total),
              started: true
            }
          }
          return cur
        })
      },
      st => {
        if (st.state === 'done' || st.state === 'failed') {
          void splitStatus().then(status => {
            if (!status) return
            if (status.state === 'done') void adoptDone(status)
            else if (status.state === 'failed') void showFailed(status, t('phone.library.splitFailed'))
          })
        } else if (st.state === 'cancelled') {
          setSplitUi(null)
        }
      }
    )
    return unsubscribe
  }, [active, adoptDone, showFailed])

  // Liveness while the card claims "running": the service heartbeats
  // job.json at every stage, so a file frozen past 90 s means the :split
  // process died without a verdict — a relaunch seconds after a kill sees
  // fresh timestamps and would otherwise show progress forever.
  useEffect(() => {
    if (!active) return
    if (splitUi?.phase !== 'run') return
    const timer = setInterval(() => {
      void splitStatus().then(status => {
        if (!status) {
          // No job.json at all. A job that was heard from and then left no
          // file cleaned up after itself (a cancel) — the card goes. One
          // never heard from is a start that silently never happened: an
          // Android 15 phone refuses the mediaProcessing service while the
          // app is not visible, and :split died right there before writing
          // a line, leaving "Starting…" for this poll to clear in silence
          // (the first device pass). Say so — the singer asked for a split
          // and did not get one. A Cancel they pressed themselves wins.
          const cur = splitUiRef.current
          if (cur?.phase !== 'run') return
          if (cur.started || cancelPending) {
            setSplitUi(c => (c?.phase === 'run' ? null : c))
            return
          }
          // The one verdict no event carries — write it down, or a release
          // build's log ends at "start fresh …" and says nothing more.
          log('split', `never started — no job.json since the kick (${cur.project})`, 'warn')
          setSplitUi(c =>
            c?.phase === 'run'
              ? {
                  phase: 'failed',
                  project: c.project,
                  error: t('phone.library.splitNeverStarted'),
                  attempts: 0
                }
              : c
          )
          return
        }
        if (status.state === 'done') void adoptDone(status)
        else if (status.state === 'failed') void showFailed(status, t('phone.library.splitFailed'))
        else if (Date.now() - status.updatedAtMs > 90_000) {
          void showFailed(status, t('phone.library.splitInterrupted'))
        } else {
          // A live record is the job's existence, whether or not its events
          // reached us — a later vanished file is then a cancel, not a
          // start that never happened.
          setSplitUi(c => (c?.phase === 'run' && !c.started ? { ...c, started: true } : c))
        }
      })
    }, 20_000)
    return () => clearInterval(timer)
  }, [active, splitUi?.phase, cancelPending, adoptDone, showFailed])

  // The durable handoff: a job finished (or died) while the app was away.
  useEffect(() => {
    if (!active) return
    void splitStatus().then(status => {
      if (!status) return
      if (status.state === 'done') {
        void adoptDone(status)
      } else if (status.state === 'failed') {
        void showFailed(status, t('phone.library.splitFailed'))
      } else if (status.state === 'decoding' || status.state === 'splitting') {
        const fresh = Date.now() - status.updatedAtMs < 90_000
        if (fresh) {
          setSplitUi({
            phase: 'run',
            project: status.projectDir,
            text:
              status.totalChunks > 0
                ? t('phone.library.splittingChunk', { done: status.chunksDone, total: status.totalChunks })
                : t('phone.library.splittingEllipsis'),
            frac:
              status.totalChunks > 0 ? 0.08 + 0.92 * (status.chunksDone / status.totalChunks) : 0,
            started: true
          })
        } else {
          // The service died without a verdict (battery pull, lmkd) — the
          // tail makes Resume safe.
          void showFailed(status, t('phone.library.splitInterrupted'))
        }
      }
    })
    // Recheck whenever this retained scene becomes visible again; while
    // hidden it owns no polling timer or event subscription.
  }, [active, adoptDone, showFailed])

  const startSplitFor = useCallback(
    async (
      dir: string,
      resume: boolean,
      watchdogCapMs = 0 // test seam, threaded through to the service
    ): Promise<void> => {
      const seq = ++splitStartSeq.current
      const isCurrent = (): boolean => seq === splitStartSeq.current
      try {
        await splitStopRef.current
        if (!isCurrent()) return
        const gate = await splitGate()
        if (!isCurrent()) return
        if (!gate.ok) {
          // Not "needs a bigger phone": the device is not the singer's fault and
          // they cannot act on it. Say what cannot happen and why.
          Alert.alert(t('phone.library.tooBigToSplitTitle'), gate.reason)
          return
        }
        setCancelPending(false)
        // A fresh split on a song still living in Drive brings it home
        // first — see pull-from-drive.ts. A RESUME never takes this branch:
        // by the time a resume is possible, an earlier fresh attempt has
        // already pulled the song (or it would have nothing to resume), so
        // mode is 'phone' by then, the tab having followed the song home.
        let project = dir
        if (!resume && mode === 'gdrive') {
          setSplitUi({ phase: 'pulling', project: dir })
          const pulled = await pullFromDrive(dir)
          project = pulled.dir
          await refresh()
          if (!isCurrent()) return
        }
        setSplitUi({ phase: 'model', project, gotMB: 0, totalMB: 136 })
        await startProjectSplit(project, {
          resume,
          watchdogCapMs,
          isCurrent,
          onModelProgress: (got, total) =>
            setSplitUi(cur =>
              isCurrent() && cur?.phase === 'model'
                ? {
                    phase: 'model',
                    project,
                    gotMB: Math.round(got / 1e6),
                    totalMB: Math.round(total / 1e6)
                  }
                : cur
            )
        })
        if (!isCurrent()) return
        // The service has the intent; nothing has come back yet. `started`
        // flips on the first event or file — see the liveness poll.
        setSplitUi({
          phase: 'run',
          project,
          text: t('phone.library.starting'),
          frac: 0,
          started: false
        })
      } catch (e) {
        if (!isCurrent()) return
        setSplitUi(null)
        const msg = String(e instanceof Error ? e.message : e)
        if (!msg.includes('cancelled')) {
          Alert.alert(t('phone.library.couldNotStartSplitTitle'), msg)
        }
      }
    },
    [mode, refresh]
  )

  /** Can this song be split right now? PHONE LIBRARY, or a song still on
   *  Google Drive — both bring the song's audio through docDirFor, the app's
   *  own documents root, before splitting touches it: a fresh phone song is
   *  already there, and a Drive one is pulled home first (pull-from-drive.ts)
   *  and its Drive copy retired once that pull is verified, so nothing is
   *  left half-done on either side. PICKED FOLDER stays excluded — that is
   *  the untouched case the adoption itself would corrupt: writing through
   *  docDirFor would drop a duplicate half-project into This-phone while
   *  leaving the folder song untouched, and nothing pulls a folder song home
   *  the way this now does for Drive. The offer used to be confined by
   *  living in the phone-only long-press menu; now that a card renders it,
   *  the confinement has to be stated.
   *  Six stems means it already is split; a job in flight owns the engine; a
   *  build without the natives never offers. */
  const canSplit = useCallback(
    (p: ProjectEntry): boolean =>
      (mode === 'phone' || mode === 'gdrive') && splitAvailable() && Object.keys(p.stems).length === 0,
    [mode]
  )
  /** Whether a split is WORKING for anyone BUT this card: the running card
   *  shows no chip at all (see the card's `action`), so this is what dims
   *  the others with a reason. A FAILED job is not working — nothing runs,
   *  and both natives start a fresh job over a failed one. It used to count,
   *  and a song whose decode failed three times then locked every other
   *  song's Split behind a Resume/Discard card at the top of the list, which
   *  a singer on iPhone read as "the Split button does nothing" (field report,
   *  2026-09-23). The offer below says what starting another split costs the
   *  failed one. An iOS stall also leaves the button available; the offer
   *  explains the held engine before touching its job files. */
  const splitBusyElsewhere = useCallback(
    (dir: string): boolean =>
      splitUi !== null &&
      splitUi.project !== dir &&
      splitUi.phase !== 'failed',
    [splitUi]
  )

  // Resume must first ask the file what actually failed: a job that reached
  // DONE and then died during ADOPTION only needs the adoption re-run —
  // handing it back to the service would wipe six finished stems and split
  // from scratch.
  const resumeSplit = useCallback(
    async (project: string): Promise<void> => {
      const seq = splitStartSeq.current
      const status = await splitStatus()
      if (seq !== splitStartSeq.current) return
      if (status?.state === 'done') void adoptDone(status)
      else void startSplitFor(project, true)
    },
    [adoptDone, startSplitFor]
  )

  /** The one place the offer is worded. The card button and the long-press
   *  menu both come here, so they cannot drift apart. */
  const offerSplit = useCallback(
    (p: ProjectEntry) => {
      if (splitUi?.phase === 'failed') {
        // A stalled iOS worker still owns its files. Keep retry available,
        // but explain the restart before clearing or replacing its job.
        if (failedJobHoldsEngine(splitUi.error, Platform.OS, splitUi)) {
          Alert.alert(t('phone.library.couldNotStartSplitTitle'), t('phone.library.splitEngineHeldCopy'))
          return
        }
        if (splitUi.project === p.dir) {
          void resumeSplit(p.dir)
          return
        }
      }
      // One job slot on both platforms: starting this split replaces a failed
      // one elsewhere, and its resume point goes with it. Say so, and discard
      // it explicitly — a model download cancelled before the native start
      // would otherwise leave the old job on disk to reappear on next visit.
      const failed = splitUi?.phase === 'failed' && splitUi.project !== p.dir ? splitUi : null
      Alert.alert(
        t('phone.library.splitThisSongTitle'),
        t('phone.library.splitThisSongBody') +
          (failed ? t('phone.library.failedSplitDiscarded', { name: nameOf(failed.project) }) : ''),
        [
          { text: t('phone.library.cancel'), style: 'cancel' },
          {
            text: t('phone.library.splitButton'),
            onPress: () =>
              void (failed ? clearSplitJob().catch(() => {}) : Promise.resolve()).then(() =>
                startSplitFor(p.dir, false)
              )
          }
        ]
      )
    },
    [startSplitFor, resumeSplit, splitUi, nameOf]
  )

  const stopSplitPreparation = useCallback((discard: boolean) => {
    const seq = ++splitStartSeq.current
    // Serialize cleanup with the next start: an old discard must never clear
    // the new job or restore its card after that start has taken ownership.
    const previous = splitStopRef.current
    const stop = (async () => {
      await previous
      await cancelModelDownload(SPLIT_MODEL.file).catch(() => {})
      await cancelSplit()
      if (discard) await clearSplitJob()
    })().catch(() => {})
    splitStopRef.current = stop
    void stop.then(() => {
      if (splitStopRef.current === stop) splitStopRef.current = null
      if (seq === splitStartSeq.current) setSplitUi(null)
    })
  }, [])

  const discardSplit = useCallback(() => stopSplitPreparation(true), [stopSplitPreparation])

  /** Phone-library long-press: this phone owns these projects. */
  /** The delete confirm, shared by the ••• menu and the card's swipe —
   *  one dialog, two doors, so the swipe cannot drift a different wording
   *  or a different deletion path over time. */
  const confirmDelete = useCallback(
    (p: ProjectEntry) => {
      // Adoption moves the stems into this project and rewrites its
      // project.json, and nothing can stop it halfway: deleting under it
      // either fails the adopt into a card for a song that is gone or lets
      // the doc write land after the delete and bring back half a project.
      if (splitUiRef.current?.phase === 'adopting' && splitUiRef.current.project === p.dir) {
        Alert.alert(t('phone.library.almostDoneSplittingTitle'), t('phone.library.almostDoneSplittingBody'))
        return
      }
      // A song mid-pull from Drive has the SAME shape of danger: once
      // project.json exists locally, pullFromDrive is on its way to
      // retiring the Drive copy with nothing left to check it against but
      // the file this delete is about to remove. Refusing here is the
      // primary defence; pullFromDrive re-checks right before it trashes
      // Drive too, in case a delete ever reaches this song some other way.
      if (splitUiRef.current?.phase === 'pulling' && splitUiRef.current.project === p.dir) {
        Alert.alert(t('phone.library.almostHereTitle'), t('phone.library.almostHereBody'))
        return
      }
      if (movingRef.current === p.dir) {
        Alert.alert(t('phone.library.onItsWayTitle'), t('phone.library.onItsWayBody'))
        return
      }
      Alert.alert(
        t('phone.library.deleteThisSongTitle'),
        t('phone.library.deleteThisSongBody', { name: p.doc.name ?? p.dir }),
        /* cancel-first, like every other confirm in this file
           (confirmForgetAll, offerSplit, confirmBeatModels). iOS renders
           either order the same, but Android maps a two-button confirm by
           position, and mirroring just this one would put Cancel where the
           others put the action. */
        [
          { text: t('phone.library.cancel'), style: 'cancel' },
          {
            text: t('phone.library.delete'),
            style: 'destructive',
            onPress: () => {
              // re-asked at the press: a batch may have reached this song
              // while the confirm sat open
              if (movingRef.current === p.dir) {
                Alert.alert(t('phone.library.onItsWayTitle'), t('phone.library.onItsWayBody'))
                return
              }
              deletingDirRef.current = p.dir
              // A job left for this song goes with it: a failed card naming a
              // song that no longer exists offers a Resume nothing can honour,
              // and job.json would bring it back on every visit. In the model
              // phase no job exists yet — the download is what to stop, or
              // the job starts on the deleted song the moment it lands. A
              // running (or stalled) job is stopped the way Discard stops it.
              const job = splitUiRef.current
              if (job?.project === p.dir) splitStartSeq.current += 1
              const stopJob = (): Promise<unknown> =>
                job?.phase === 'model'
                  ? cancelModelDownload(SPLIT_MODEL.file)
                  : job?.phase === 'failed' && !failedJobHoldsEngine(job.error, Platform.OS, job)
                  ? clearSplitJob()
                  : cancelSplit().then(() => clearSplitJob())
              const dropJob =
                job?.project === p.dir
                  ? Promise.resolve()
                      .then(stopJob)
                      .catch(() => {})
                      .then(() => setSplitUi(c => (c?.project === p.dir ? null : c)))
                  : Promise.resolve()
              void dropJob
                // a half-finished move's upload goes with the song (never a
                // song already in the Drive library — see abandonMove)
                .then(() => abandonMove(p.dir).catch(() => {}))
                .then(() => deleteProject(p.dir))
                .then(() => refresh())
                .catch(e => setError(String(e instanceof Error ? e.message : e)))
                .finally(() => {
                  if (deletingDirRef.current === p.dir) deletingDirRef.current = null
                })
            }
          }
        ],
        { cancelable: true }
      )
    },
    [refresh]
  )

  /** How a batch ended, told once, in the singer's terms. Stop needs no
   *  dialog: the singer asked for it, and the offer below the list shows what
   *  is still here. */
  const announceMoveAll = useCallback(
    (res: BatchResult) => {
      const here = Platform.OS === 'ios' ? iosLibraryText('phone.library.hereIphone') : t('phone.library.herePhone')
      const songs = (n: number): string => tn('phone.library.songsCount', n)
      const moved = res.moved.length
      const showMe = { text: t('phone.library.showMe'), onPress: () => selectMode('gdrive') }
      if (res.stopped?.reason === 'cancelled') return
      if (res.stopped) {
        // a stable field, never the (translated) message text — see BatchResult.blockReason
        const signedOut = res.stopped.blockReason === 'signed-out'
        const why =
          res.stopped.reason === 'failed'
            ? t('phone.library.twoInARowFailed', { message: res.stopped.message.replace(/[.\s]+$/, '') })
            : res.stopped.message
        Alert.alert(
          moved > 0 ? t('phone.library.stoppedPartWay') : t('phone.library.notAddedYet'),
          why +
            (moved > 0
              ? t('phone.library.wentUpBeforeStopped', { songs: songs(moved), here })
              : t('phone.library.everythingStillOn', { here })),
          signedOut
            ? [
                { text: t('phone.library.cancel'), style: 'cancel' },
                { text: t('phone.library.openDrive'), onPress: () => selectMode('gdrive') }
              ]
            : moved > 0
            ? [{ text: t('phone.library.ok'), style: 'cancel' }, showMe]
            : [{ text: t('phone.library.ok'), style: 'cancel' }]
        )
        return
      }
      const skipped = res.skipped.length
      if (moved === 0 && skipped === 0) {
        // every song was gone by its turn: deleted, or finished moving by the
        // look at launch — nothing went wrong and nothing is left to say
        Alert.alert(t('phone.library.nothingLeftToAdd'), t('phone.library.thoseSongsGone', { here }), [
          { text: t('phone.library.ok') }
        ])
        return
      }
      // each reason once, two at most — the Log names every song's
      const why = [...new Set(res.skipped.map(k => k.reason.replace(/[.\s]+$/, '')))]
      Alert.alert(
        moved > 0 ? t('phone.library.addedToGoogleDrive') : t('phone.library.nothingWentUp'),
        ((moved === 0
          ? ''
          : moved === 1
          ? skipped > 0 ? t('phone.library.movedOneWithSkip') : t('phone.library.movedOneNoSkip')
          : skipped > 0
          ? tn('phone.library.movedManyWithSkip', moved)
          : moved === 2
          ? t('phone.library.movedTwoNoSkip')
          : tn('phone.library.movedAllNoSkip', moved)) +
          (moved > 0
            ? moved === 1
              ? t('phone.library.syncsNextTimeOne')
              : t('phone.library.syncsNextTimeMany')
            : '') +
          (skipped > 0
            ? t('phone.library.stayedOnPhone', { songs: songs(skipped), here, reasons: why.slice(0, 2).join('; ') }) +
              (why.length > 2 ? t('phone.library.moreInLog') : '.')
            : '')
        ).trim(),
        moved > 0 ? [{ text: t('phone.library.ok'), style: 'cancel' }, showMe] : [{ text: t('phone.library.ok'), style: 'cancel' }],
        { cancelable: true }
      )
    },
    [selectMode]
  )

  // back in focus, the player is gone — and leaving it unloaded the song. On
  // the edge only: openEntry sets the ref a moment before the player takes
  // focus.
  useEffect(() => {
    if (isFocused) openedPhoneDirRef.current = null
  }, [isFocused])

  /** A phone song a move must not take from under the singer: open in the
   *  player, loading, being analysed, split or deleted. Refs only, so the
   *  batch and the look at launch ask the live state, not a render's. */
  const moveBusy = useCallback(
    (d: string): boolean =>
      analysisPending(d) ||
      splitUiRef.current?.project === d ||
      loadingDirRef.current === d ||
      deletingDirRef.current === d ||
      (openedPhoneDirRef.current === d && !isFocusedRef.current),
    []
  )

  /** "Add all local songs to Google Drive" (Phase 6 — publish.ts holds the
   *  protocol): every song that can go, one after another, each leaving the
   *  list the moment it is safely in Drive. */
  const runMoveAll = useCallback(
    async (dirs: string[], announce = true): Promise<BatchResult> => {
      if (batchRunningRef.current) {
        return { moved: [], skipped: [], stopped: { reason: 'blocked', message: t('phone.library.alreadyAdding') } }
      }
      batchRunningRef.current = true
      moveStop.current = false
      setMoveBatch({ index: 0, count: dirs.length, dir: dirs[0] ?? '', pct: 0, stopping: false })
      let res: BatchResult
      try {
        res = await moveAllToDrive(dirs, {
          cancelled: () => moveStop.current,
          busy: moveBusy,
          onProgress: x => {
            movingRef.current = x.dir
            setMoveBatch(b => ({
              index: x.index,
              count: x.count,
              dir: x.dir,
              pct: Math.floor((x.done / Math.max(1, x.total)) * 100),
              stopping: b?.stopping ?? false
            }))
          },
          // The LATEST refresh — the singer may be on another tab by now, and
          // a refresh captured on this one would list the phone under Drive —
          // and a FORCED one: the Drive listing it would otherwise reuse was
          // made before this song arrived.
          onMoved: () => void refreshRef.current?.(true)
        })
      } finally {
        batchRunningRef.current = false
        movingRef.current = null
        setMoveBatch(null)
        // not forced: every song that moved marked the Drive listing stale
        // (and added itself to it), so the Drive tab asks Drive anyway, and a
        // batch that moved nothing has nothing to re-list
        void refreshRef.current?.()
      }
      log(
        'library',
        `moved ${res.moved.length} of ${dirs.length} song(s) to Google Drive` +
          (res.skipped.length ? `, ${res.skipped.length} passed over` : '') +
          (res.stopped ? ` — stopped: ${res.stopped.message}` : '')
      )
      if (announce) announceMoveAll(res)
      return res
    },
    [announceMoveAll, moveBusy]
  )

  /** The offer's door: the exact size (the song files go too), then go. */
  const confirmMoveAll = useCallback(() => {
    const offer = driveOffer
    if (!offer || batchRunningRef.current || confirmOpenRef.current) return
    confirmOpenRef.current = true
    const closed = (): void => {
      confirmOpenRef.current = false
    }
    const here = Platform.OS === 'ios' ? iosLibraryText('phone.library.hereIphone') : t('phone.library.herePhone')
    const n = offer.dirs.length
    void Promise.all(offer.dirs.map(d => moveSize(d).catch(() => 0))).then(sizes =>
      Alert.alert(
        n === 1
          ? t('phone.library.addConfirmTitleOne')
          : n === 2
          ? t('phone.library.addConfirmTitleTwo')
          : tn('phone.library.addConfirmTitleOther', n),
        t(n === 1 ? 'phone.library.addConfirmBodyOne' : 'phone.library.addConfirmBodyMany', {
          bytes: fmtBytes(sizes.reduce((a, b) => a + b, 0)),
          here
        }),
        /* cancel-first, like every confirm in this file (see confirmDelete) */
        [
          { text: t('phone.library.cancel'), style: 'cancel', onPress: closed },
          {
            text: n === 1 ? t('phone.library.add') : t('phone.library.addAll'),
            onPress: () => {
              closed()
              void runMoveAll(offer.dirs)
            }
          }
        ],
        { cancelable: true, onDismiss: closed }
      )
    )
  }, [driveOffer, runMoveAll])

  /** "Not now" is for THESE songs: a song added later brings the offer back. */
  const DRIVE_OFFER_DISMISSED = 'singz.driveOffer.dismissed'
  const dismissDriveOffer = useCallback(() => {
    if (driveOffer) void setStoredText(DRIVE_OFFER_DISMISSED, JSON.stringify(driveOffer.dirs))
    setDriveOffer(null)
  }, [driveOffer])

  /* The offer is made, not assumed: the phone library, signed in to Drive,
     every song not already a copy of one Drive holds, and not turned down for
     exactly these songs. A song with no stems goes too — it is played from
     its source track, and that is what travels. */
  useEffect(() => {
    if (!active || mode !== 'phone' || !driveAvailable()) {
      setDriveOffer(null)
      setDriveCopies(new Set())
      return
    }
    // The phone library's own rows only: switching from Drive or a picked
    // folder leaves that list on screen until the phone's lands with its root.
    if (root?.kind !== 'documents') return
    let alive = true
    void (async () => {
      const signedIn = await driveSignedIn().catch(() => false)
      const all = projects ?? []
      // a song mid-move is never a copy: its OWN folder in the library
      // matches it, and it is still here to be finished
      const midMove = await moveRecords().catch(() => ({}) as Record<string, unknown>)
      const readDismissed = async (): Promise<string[]> => {
        try {
          return JSON.parse((await getStoredText(DRIVE_OFFER_DISMISSED)) || '[]') as string[]
        } catch {
          return []
        }
      }
      let dismissed = await readDismissed()
      /* A copy of a song the Drive library already has (a folder copied in
         from a computer) is not offered — it would only go up as "(phone)" —
         and its card says why it is in both lists. */
      const decide = (listing: ProjectEntry[] | null): void => {
        if (!alive) return
        const inDrive = new Set((listing ?? []).map(e => audioSignature(e.doc)).filter(Boolean))
        const copy = (p: ProjectEntry): boolean =>
          inDrive.has(audioSignature(p.doc)) && !(p.dir in midMove)
        // Every song on this phone, split or not. A song with no stems is
        // played from its source track — a vocal exercise is meant to be sung
        // over whole — so it belongs in the library like any other.
        const movable = all.filter(p => !copy(p))
        const copies = all.filter(copy)
        setDriveCopies(new Set(copies.map(p => p.dir)))
        if (!signedIn || movable.length === 0 || movable.every(p => dismissed.includes(p.dir))) {
          setDriveOffer(null)
          return
        }
        setDriveOffer({
          dirs: movable.map(p => p.dir),
          // What the docs say the audio weighs — the stems, or the source
          // track for a song that has none, the same rule filesOfProject uses.
          bytes: movable.reduce((n, p) => {
            const stems = Object.values(p.doc.stemHashes ?? {}).reduce((m, h) => m + h.size, 0)
            return n + (stems > 0 ? stems : (p.doc.songHash?.size ?? 0))
          }, 0),
          copies: copies.length,
          total: all.length
        })
      }
      // What the phone already knows, at once and with no network — nothing
      // when signed out (a session that expired keeps its saved listing, and
      // there is no library to be "also in")...
      decide(signedIn ? await driveStoredProjects().catch(() => null) : null)
      // ...then what Drive says now. "Also in Google Drive" is a claim about
      // the library, and nothing else lists it from this tab: a song deleted
      // there must not keep a badge that invites deleting the last copy here.
      // Asked only when a song here could carry that badge; time-bound (a look
      // within minutes costs nothing); a running batch keeps its own; offline
      // the saved one stands.
      if (alive && signedIn && !batchRunningRef.current && all.length > 0) {
        const fresh = await driveListProjects().catch(() => null)
        dismissed = await readDismissed() // "Not now" may have come meanwhile
        if (fresh) decide(fresh)
      }
    })()
    return () => {
      alive = false
    }
  }, [active, mode, projects, root])

  /* A song is here OR in the Drive library, never both. A move cut off after
     its song reached the library but before the phone let go is finished on
     a look at this library — every time it comes into view, since offline or
     with the song open the look leaves it for the next one (no upload
     involved, and with no move pending a look is one pref read). */
  const finishingMoves = useRef(false)
  useEffect(() => {
    if (!active || !isFocused || mode !== 'phone' || finishingMoves.current || batchRunningRef.current) return
    finishingMoves.current = true
    void (async () => {
      // `mode` starts as 'phone' before the stored one is read, while a picked
      // folder can still be the root — and the song docs are read from the
      // root. Only the phone's own library can answer for its songs.
      if ((await getRoot()).kind === 'picked') return
      const dirs = await finishCompletedMoves(moveBusy)
      if (dirs.length === 0) return
      log('library', `finished moving ${dirs.join(', ')} to Google Drive (cut off last time)`)
      void refreshRef.current?.()
    })()
      .catch(() => {})
      .finally(() => {
        finishingMoves.current = false
      })
  }, [active, isFocused, mode, moveBusy])

  useEffect(() => {
    /* The catalog stays mounted behind Player now. Its background job events
       can still render it, but they must not tell device drivers that the
       visible route changed. useIsFocused flips on the navigation state, not
       on whether a native transition happened to finish painting. The root
       tab can hide the entire Songs navigator while this route remains
       focused, so `active` is the second half of visible ownership. */
    if (!TEST || !isFocused || !active) return
    TEST.openSettings = onOpenSettings
    // the song-download screen, the same way its catalog link opens it (a
    // store build has no such route; TEST is null there anyway)
    TEST.openTorrent = () => onOpenTorrent(file => presentAddRef.current(file))
    TEST.refresh = refresh
    TEST.openSample = openSample
    TEST.openProject = (dir: string) => {
      const entry = (projects ?? []).find(p => p.dir === dir)
      return entry ? openEntry(entry) : Promise.reject(new Error(`no project ${dir}`))
    }
    TEST.cancelLoad = cancelLoad
    TEST.loadSteps = () => stepLog.current.rows.slice()
    TEST.openDrive = openDrive
    TEST.selectMode = selectMode
    TEST.libMode = mode
    TEST.setPref = setStoredText
    TEST.getPref = getStoredText
    TEST.projects = sorted.map(p => p.dir)
    TEST.listError = error
    TEST.busy = loading?.msg ?? null
    TEST.loadingFrac = loading?.frac ?? null
    TEST.usage = usage
    TEST.offline = offline
    TEST.forget = forget
    // Both read the ref, never `addOpen`: this effect publishes nothing while
    // the sheet is up, so a value closed over here predates the sheet.
    TEST.addOpen = addOpenRef.current
    TEST.setAddOpen = (open: boolean) => {
      if (!open && addOpenRef.current) onCloseAddSong()
    }
    /** Open the real sheet on a seeded file — everything beginAdd does once
     *  the picker has answered (the picker itself needs a finger). Paired
     *  with addSheetShown, this is how a driver proves the sheet is ON SCREEN
     *  and not merely open in state. */
    TEST.openAddSheet = (path: string, name: string, size = 0) => {
      presentAdd({ path, name, size })
    }
    TEST.addSongFrom = (path: string, name: string) =>
      addSongHeadless(path, name, sampleRate).then(async r => {
        await refresh()
        return r
      })
    TEST.deletePhoneProject = (dir: string) => deleteProject(dir).then(() => refresh())
    TEST.findLyricsFor = (dir: string) => {
      const p = (projects ?? []).find(x => x.dir === dir)
      return p ? findLyricsFor(p) : Promise.reject(new Error(`no project ${dir}`))
    }
    // Split flow, headless: the same path the card drives. Poll splitUi for
    // phase (never await the whole split over CDP).
    TEST.splitProject = (dir: string, watchdogCapMs = 0) =>
      void startSplitFor(dir, false, watchdogCapMs)
    TEST.resumeSplit = (dir: string) => void resumeSplit(dir)
    TEST.discardSplit = discardSplit
    TEST.splitUi = splitUi
    TEST.analysisUi = analysisUi
    // Phase 4: run the detectors over a phone-library project by hand (the
    // stems as listed) — the on-open path without an open.
    TEST.analyzeProject = (dir: string) => {
      const p = (projects ?? []).find(x => x.dir === dir)
      if (!p) return false
      void kickAnalysis(dir, p.stems)
      return true
    }
    // Phase 4b: the "better beats" card and its two actions, for the driver
    // that proves the offer appears only when it should and that the
    // download actually wires the models in.
    TEST.beatModelsUi = beatModelsUi
    TEST.fetchBeatModels = () => void fetchBeatModels()
    TEST.dismissBeatModels = dismissBeatModels
    // the offer's own path (progress card, list refresh), minus the confirm
    // and the closing dialog; with no list, every song the offer names
    TEST.moveAllToDrive = (dirs?: string[]) => runMoveAll(dirs ?? driveOffer?.dirs ?? [], false)
    TEST.stopMove = () => {
      moveStop.current = true
    }
    TEST.driveOffer = driveOffer
    TEST.driveCopies = [...driveCopies]
    TEST.moveBatch = moveBatch
    // a clean Drive slate for drivers: tokens AND the stored listing, which
    // otherwise outlives the fake Drive a previous run talked to
    TEST.driveSignOut = () => driveSignOut()
  })

  /** Open-row handles by card key: a row that starts LOADING is snapped
   *  shut. `enabled={false}` alone froze an already-open row — a live
   *  Remove beside the cancel ✕ for the whole decode, reachable by
   *  swipe-open-then-tap-the-face. */
  const swipeRefs = useRef<Record<string, { close: () => void } | null>>({})
  useEffect(() => {
    if (loading?.dir != null) swipeRefs.current[loading.dir]?.close()
  }, [loading?.dir])
  useEffect(() => {
    if (moveBatch?.dir) swipeRefs.current[moveBatch.dir]?.close()
  }, [moveBatch?.dir])

  const card = (opts: {
    key: string
    dir: string
    hue: number
    title: string
    meta: React.ReactNode
    right: React.ReactNode
    /** A primary action for this song, shown under the status. Splitting used
     *  to live only in the long-press menu, which is not a place a singer
     *  finds a feature. */
    action?: React.ReactNode
    sample?: boolean
    onPress: () => void
    /** The artist half of an "Artist — Title" name, on its own line — the
     *  one-line title kept eating the song ("Cat Stevens — Fat…"). */
    artist?: string | null
    /** The card's key · tempo line, on the fixed right rail. */
    keyLine?: string | null
    /** All-neutral tile lanes — an unsplit song has no stem colours yet. */
    tileNeutral?: boolean
    /** Ready-tile halo hue (iOS; see StemTile). */
    tileGlow?: string
    /** The card's OPTIONAL actions, all of them, revealed by swipe-left —
     *  required actions are visible buttons on the card (Split), optional
     *  ones live here (delete, redetect, lyrics). The ••• and the long-press
     *  menu are gone: the ••• sat where the swipe's delete lives and read as
     *  one control wearing two meanings on the phone. Screen readers reach
     *  the same actions through accessibilityActions on the card. */
    swipeActions?: CardSwipeAction[] | null
  }): React.JSX.Element => {
    const isLoading = loading?.dir === opts.dir
    const failed = failedOpen?.dir === opts.dir && failedOpen.mode === mode ? failedOpen : null
    const acts = opts.swipeActions ?? []
    const body = (
      <Pressable
        ref={opts.sample ? sampleGuideRef : undefined}
        collapsable={false}
        key={opts.key}
        onPress={opts.onPress}
        accessibilityRole="button"
        /* Deliberately NO accessibilityLabel: a Pressable is already the
           accessibility element for the whole card, and an explicit label
           REPLACES the string RN composes from the children — title, meta and
           the ✓/☁ status would all vanish behind the title alone. */
        accessibilityHint={t('phone.library.opensTheSong')}
        /* The swipe's actions, spoken: a screen reader cannot discover a
           swipe-reveal, so every optional action is also a rotor action on
           the card itself. */
        accessibilityActions={acts.map(a => ({ name: a.key, label: a.label }))}
        onAccessibilityAction={e => {
          acts.find(a => a.key === e.nativeEvent.actionName)?.onPress()
        }}
        style={({ pressed }) => [
          s.card,
          opts.sample && s.cardSample,
          /* A swiped card slides over the action behind it, so its face must
             be OPAQUE — the usual white-alpha fill would show the red
             through. The literal is white(0.045) composited over C.bg. */
          { marginBottom: 0 },
          acts.length > 0 && { backgroundColor: '#1f1b17' },
          isLoading && s.cardLoading,
          pressed && { transform: [{ scale: 0.98 }] }
        ]}
      >
        <StemTile hue={opts.hue} size={56} neutral={opts.tileNeutral} glow={opts.tileGlow} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.cardTitle} numberOfLines={1}>
            {opts.title}
          </Text>
          {opts.artist != null && (
            <Text style={s.cardArtist} numberOfLines={1}>
              {opts.artist}
            </Text>
          )}
          {isLoading ? (
            <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
              <Text style={[s.cardMeta, { color: C.amber, flexShrink: 1 }]} numberOfLines={1}
                accessibilityLabel={loading.track ? `${loading.msg} · ${loading.track.index}/${loading.track.count}` : loading.msg}>
                {loading.msg}
              </Text>
              {loading.track && <Text accessible={false} style={[s.cardMeta, { color: C.amber }]}> · {loading.track.index}/{loading.track.count}</Text>}
            </View>
          ) : failed ? (
            <Text style={[s.cardMeta, { color: C.amber }]} numberOfLines={4}>
              {failed.message}
            </Text>
          ) : (
            <Text style={s.cardMeta} numberOfLines={1}>
              {opts.meta}
            </Text>
          )}
        </View>
        {isLoading && <ActivityIndicator size="small" color={C.amber} />}
        {isLoading ? (
          <Pressable
            hitSlop={10}
            onPress={cancelLoad}
            style={s.cancelBtn}
            accessibilityRole="button"
            accessibilityLabel={t('phone.library.stopOpeningSong')}
          >
            <Text style={{ color: white(0.75), fontSize: 13, fontWeight: '700' }}>✕</Text>
          </Pressable>
        ) : (
          <>
            {/* The right rail is FIXED width and the actions slot below is
                always reserved, so a state fills the card without reshaping
                it — statuses and ••• line up down the whole list. */}
            <View style={s.rail}>
              {failed ? <Pressable onPress={opts.onPress} accessibilityRole="button"
                accessibilityLabel={t('phone.library.downloadRetry')} hitSlop={10}>
                <Text style={{ color: C.amber, fontWeight: '700' }}>{t('phone.library.downloadRetry')}</Text>
              </Pressable> : opts.right}
              {opts.action}
              {opts.keyLine != null && opts.keyLine !== '' && (
                <Text style={s.keyLine} numberOfLines={1}>
                  {opts.keyLine}
                </Text>
              )}
            </View>
          </>
        )}
        {isLoading && (
          <View style={s.progressRail} accessibilityRole="progressbar"
            accessibilityValue={{ text: loading.msg }}>
            <View style={[s.progressFill, { width: `${Math.round(loading.frac * 100)}%` }]} />
          </View>
        )}
      </Pressable>
    )
    // The grid sizes the cell; swipe actions stay inside that cell's bounds.
    return (
      <View key={opts.key} collapsable={false} style={twoColumns && { width: cardWidth }}>
        <Swipeable
          ref={m => {
            swipeRefs.current[opts.key] = m
          }}
          /* A LOADING card must not swipe: the revealed actions landed under
             the cancel ✕ (photographed on the user's phone mid-decode), and
             deleting a song while its stems decode is not a state anyone
             meant. */
          enabled={!isLoading && acts.length > 0}
          /* Default activation is 10px — inside a real finger's tap jitter, so
             on the phone a plain TAP could fling the row open (the simulator's
             mouse taps are pixel-perfect, which is why it never showed there).
             24px demands a deliberate pull and costs an intentional swipe
             nothing. */
          dragOffsetFromRight={-24}
          overshootRight={false}
          containerStyle={[s.swipeRow, twoColumns && { marginBottom: 0 }]}
          renderRightActions={(progress, _translation, methods) => (
            <SwipeActions
              progress={progress}
              actions={acts.map(a => ({
                ...a,
                onPress: () => {
                  methods.close()
                  a.onPress()
                }
              }))}
            />
          )}
        >
          {body}
        </Swipeable>
      </View>
    )
  }

  if (!shelfReady) return (
    <View style={{ flex: 1, backgroundColor: 'transparent', alignItems: 'center', justifyContent: 'center' }}>
      <ActivityIndicator color={C.amber} />
    </View>
  )

  return (
    <View style={{ flex: 1, backgroundColor: 'transparent' }}>
      <View testID="library-workspace" style={[s.wrap, { paddingTop: layout.top, width: '100%', maxWidth: 1120, alignSelf: 'center' }]}>
        <GlassHeader
          testID="catalog-header"
          variant="plain"
          title="SingZ"
          align="start"
          leading={<StemTile hue={0} size={26} />}
          trailing={<>
            <GuideTarget id="catalog-settings"><HeaderIconButton label={t('phone.library.openSettings')} onPress={onOpenSettings}>
              <Icon name="settings" size={20} color={C.amber} />
            </HeaderIconButton></GuideTarget>
            <LogButton onPress={onOpenLog} />
          </>}
        />
        <GuideTarget id="catalog-library"><Seg
          segments={[
            ...(driveAvailable() ? [{ key: 'gdrive', label: t('phone.library.driveTab'), icon: GDRIVE_ICON }] : []),
            /* Drawn glyphs, not emoji — the app has already refused emoji
               icons twice (MicGlyph, the ••• gear) for the same reason: an
               emoji in a row of tabs is a colour sticker in a row of icons.
               The Drive mark stays an image: it is a logo, not an emoji. */
            {
              key: 'folder',
              label: t('phone.library.folderTab'),
              glyph: (c: string) => <FolderGlyph color={c} />
            },
            {
              key: 'phone',
              label: Platform.OS === 'ios' ? iosLibraryText('phone.library.thisIphone') : t('phone.library.thisPhone'),
              glyph: (c: string) => <PhoneGlyph color={c} />
            }
          ]}
          active={mode}
          // Every segment just switches segment. Drive used to sign in from
          // here, so tapping a TAB — next to two other tabs, to see what was
          // there — put a Google consent dialog on screen unasked, and the
          // choice was already persisted by the time it was refused. The
          // signed-out Drive view says "Sign in above" and carries its own
          // Sign in link; that is where signing in belongs.
          onSelect={k => selectMode(k as 'gdrive' | 'folder' | 'phone')}
        /></GuideTarget>
        {/* When a source is empty or signed out, the one-line context grows a
            title saying what this source IS — the moment the explanation
            earns its space. Any other time it stays the one-liner; the three
            tabs are three separate libraries, and this is where that is said. */}
        {((): React.JSX.Element => {
          const srcTitle =
            mode === 'gdrive' && !driveOn
              ? t('phone.library.driveSrcTitle')
              : mode === 'folder' && root?.kind !== 'picked'
              ? t('phone.library.folderSrcTitle')
              : mode === 'phone' && projects !== null && projects.length === 0
              ? Platform.OS === 'ios'
                ? iosLibraryText('phone.library.songsAddedIphone')
                : t('phone.library.songsAddedPhone')
              : null
          const inner = (
            <>
              {mode === 'gdrive' &&
                (driveOn ? (
                  <>
                    <Text style={s.ctxWho} numberOfLines={1}>
                      {offline
                        ? t('phone.library.noSignalLastSync')
                        : driveEmail ?? t('phone.library.signedInToDrive')}
                    </Text>
                    <Text style={s.ctxDot}>·</Text>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={8}
                      onPress={() => {
                        void driveSignOut().then(() => {
                          setDriveOn(false)
                          setDriveEmail(null)
                          void refresh()
                        })
                      }}
                    >
                      <Text style={s.ctxLink}>{t('phone.library.signOut')}</Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <Text style={s.ctxWho} numberOfLines={1}>
                      {/* The line renders under the srcCard title whenever Drive
                      is signed out, so it says the next step, not the title's
                      message again. */}
                      {t('phone.library.signInToSeeIt')}
                    </Text>
                    <Text style={s.ctxDot}>·</Text>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={8}
                      onPress={() => void driveSignInFlow()}
                    >
                      <Text style={s.ctxLink}>{t('phone.library.signIn')}</Text>
                    </Pressable>
                  </>
                ))}
              {mode === 'folder' && (
                <>
                  <Text style={s.ctxWho} numberOfLines={1}>
                    {root?.kind === 'picked' ? root.name : t('phone.library.noFolderPicked')}
                  </Text>
                  <Text style={s.ctxDot}>·</Text>
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => void changeFolder()}
                  >
                    <Text style={s.ctxLink}>{t('phone.library.change')}</Text>
                  </Pressable>
                </>
              )}
              {mode === 'phone' && (
                <>
                  <Text style={s.ctxWho} numberOfLines={1}>
                    {Platform.OS === 'ios'
                      ? iosLibraryText('phone.library.filesCopiedIphone')
                      : t('phone.library.filesCopiedPhone')}
                  </Text>
                  <Text style={s.ctxDot}>·</Text>
                  <GuideTarget id="catalog-add"><Pressable accessibilityRole="button" hitSlop={8} onPress={() => void beginAdd()}>
                    <Text style={s.ctxLink}>{t('phone.library.addASong')}</Text>
                  </Pressable></GuideTarget>
                  <TorrentEntry textStyle={s.ctxLink} separatorStyle={s.ctxDot}
                    onPress={() => onOpenTorrent(file => presentAddRef.current(file))} />
                </>
              )}
            </>
          )
          return srcTitle != null ? (
            <View style={s.srcCard}>
              <Text style={s.srcTitle}>{srcTitle}</Text>
              <View style={s.ctxIn}>{inner}</View>
            </View>
          ) : (
            <View style={s.ctx}>{inner}</View>
          )
        })()}
        {/* The crash notice, which is durable and actionable, and therefore
            not in the same slot as the transient errors below it. It is the
            most important sentence the app ever writes — it used to render as
            the last child of the ScrollView, below every song and below the
            sample card, and it used to end "please report this" with nowhere
            to report it. Reporting means the Log, so that is what the button
            opens. */}
        {crashNote && (
          <View style={[s.errBox, s.noteBox]}>
            <Text style={[s.err, { color: C.text }]}>{t('phone.library.lastOpenCrashed', { note: crashNote })}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('phone.library.openLogToReport')}
              hitSlop={8}
              onPress={() => {
                onOpenLog()
                setCrashNote(null)
              }}
            >
              <Text style={s.ctxLink}>{t('phone.library.report')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('phone.library.dismissCrashNotice')}
              hitSlop={4}
              onPress={() => setCrashNote(null)}
            >
              <Text style={[s.errX, { color: C.dim }]}>✕</Text>
            </Pressable>
          </View>
        )}
        {/* Transient errors sit ABOVE the list, next to the controls that
            cause them. They used to render as the last child of the
            ScrollView, so with a real library they were off-screen entirely.
            Tap to dismiss — nothing else clears them until the next action
            happens to. */}
        {error && (
          <Pressable
            style={s.errBox}
            onPress={() => setError(null)}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('phone.library.tapToDismiss', { error })}
          >
            <Text style={s.err}>{error}</Text>
            <Text style={s.errX}>✕</Text>
          </Pressable>
        )}
        <ScrollView
          style={{ flex: 1 }}
          /* The indicator drew ON the cards — the scroller sits inside the
             padded wrap, so its edge is the cards' edge, not the screen's
             (photographed on the user's phone). Hidden outright, per the
             user's call. */
          showsVerticalScrollIndicator={false}
          /* Belt and braces against RN's documented default. With a text
             field focused, `keyboardShouldPersistTaps` unset means 'never',
             and ScrollView.js:1487 says in as many words that the first tap
             "should be sent to the scroll view and dismiss the keyboard, then
             the second tap goes to the actual interior view" — i.e. the tap
             that opens the song you just searched for does nothing. It checks
             `TextInputState.currentlyFocusedInput()` GLOBALLY, so the field
             sitting ABOVE this list still arms it, and AddSongSheet.tsx:507
             already carries the same guard for the same reason.
             NOT reproduced here, and the A/B was a real one — API 36
             emulator, soft IME genuinely up, a visible marker in the same edit
             proving the bundle had landed: the first tap opened the song with
             the prop and without it. Kept anyway, because it is the correct
             default for a list under a field and costs nothing: `'handled'`
             only changes what happens to a tap a child DOES handle, so a tap
             on empty list area still dismisses the keyboard. The iOS half is
             simply unmeasured — the simulator boots with the Mac's hardware
             keyboard connected and shows no soft keyboard, and there is no
             `simctl` way to raise one (see docs/PROJECT-RULES.md for the ⌘K that is). */
          keyboardShouldPersistTaps="handled"
          /* The last card must clear the floating search dock as well as the
             home indicator, on both platforms. */
          contentContainerStyle={{ paddingBottom: 76 + insets.bottom }}
          refreshControl={
            <RefreshControl
              refreshing={pulling}
              tintColor={C.amber}
              colors={[C.amber]}
              onRefresh={() => {
                setPulling(true)
                void refresh(true).finally(() => setPulling(false))
              }}
            />
          }
        >
          {onQuickStart && <QuickStartWelcome onStart={onQuickStart} />}
          {splitUi && (
            <View style={s.splitCard}>
              <Text style={s.splitTitle} numberOfLines={1}>
                {nameOf(splitUi.project)}
              </Text>
              {splitUi.phase === 'pulling' && (
                <Text style={s.splitText}>{t('phone.library.bringingHome')}</Text>
              )}
              {splitUi.phase === 'model' && (
                <>
                  <Text style={s.splitText}>
                    {/* Downloads are single-flight (models.ts): the splitter
                        waits if the beat models are already coming down, and
                        a bar at 0 that never moves is how a wait reads as a
                        hang. Say which it is. */}
                    {splitUi.gotMB === 0 && beatModelsUi?.phase === 'downloading'
                      ? t('phone.library.waitingThenSplitter', { mb: splitUi.totalMB })
                      : t('phone.library.downloadingSplitter', {
                          got: splitUi.gotMB,
                          total: splitUi.totalMB
                        })}
                  </Text>
                  <View style={s.splitBarBed}>
                    <View
                      style={[
                        s.splitBar,
                        {
                          width: `${Math.min(
                            100,
                            (splitUi.gotMB / Math.max(1, splitUi.totalMB)) * 100
                          )}%`
                        }
                      ]}
                    />
                  </View>
                </>
              )}
              {splitUi.phase === 'run' && (
                <>
                  <Text style={s.splitText}>{splitUi.text}</Text>
                  <View style={s.splitBarBed}>
                    <View style={[s.splitBar, { width: `${Math.round(splitUi.frac * 100)}%` }]} />
                  </View>
                </>
              )}
              {splitUi.phase === 'adopting' && <Text style={s.splitText}>{t('phone.library.finishingUp')}</Text>}
              {splitUi.phase === 'failed' && (
                <Text style={s.splitText}>
                  {splitFailureCopy(splitUi.error, splitUi.attempts)}
                </Text>
              )}
              <View style={s.splitActions}>
                {(splitUi.phase === 'model' || splitUi.phase === 'run') && (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() =>
                      // No job exists yet in the model phase — the download
                      // is the thing to stop (its reject resets the card).
                      splitUi.phase === 'model'
                        ? stopSplitPreparation(false)
                        : (splitStartSeq.current += 1, setCancelPending(true), void cancelSplit())
                    }
                  >
                    <Text style={s.ctxLink}>{cancelPending ? t('phone.library.stopping') : t('phone.library.cancel')}</Text>
                  </Pressable>
                )}
                {splitUi.phase === 'failed' && (
                  <>
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={8}
                      onPress={() => void resumeSplit(splitUi.project)}
                    >
                      <Text style={s.ctxLink}>{t('phone.library.resume')}</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" hitSlop={8} onPress={discardSplit}>
                      <Text style={[s.ctxLink, { color: C.dim }]}>{t('phone.library.discard')}</Text>
                    </Pressable>
                  </>
                )}
              </View>
            </View>
          )}
          {analysisUi && (
            <View style={s.splitCard}>
              <Text style={s.splitTitle} numberOfLines={1}>
                {nameOf(analysisUi.dir)}
              </Text>
              <Text style={s.splitText}>{analysisUi.text}</Text>
              <View style={s.splitBarBed}>
                <View style={[s.splitBar, { width: `${Math.round(analysisUi.frac * 100)}%` }]} />
              </View>
            </View>
          )}
          {/* In-flight work stays at the top, next to the split and
              analysis cards — that is where progress belongs. The OFFER does
              not: see below the library. */}
          {moveBatch && (
            <View style={s.splitCard}>
              <Text style={s.splitTitle} numberOfLines={1}>
                {moveBatch.count === 1 ? t('phone.library.addingASongToDrive') : t('phone.library.addingSongsToDrive')}
              </Text>
              <Text style={s.splitText} numberOfLines={1}>
                {moveBatch.stopping
                  ? t('phone.library.stoppingAfterFile')
                  : moveBatch.count === 1
                  ? `${moveBatch.pct}%`
                  : t('phone.library.songOfCountPct', { index: moveBatch.index + 1, count: moveBatch.count, pct: moveBatch.pct })}
              </Text>
              <View style={s.splitBarBed}>
                <View style={[s.splitBar, { width: `${Math.min(100, moveBatch.pct)}%` }]} />
              </View>
              <View style={s.splitActions}>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={8}
                  disabled={moveBatch.stopping}
                  onPress={() => {
                    // checked between files: the one on the wire finishes
                    moveStop.current = true
                    setMoveBatch(b => (b ? { ...b, stopping: true } : b))
                  }}
                >
                  <Text style={[s.ctxLink, moveBatch.stopping && { color: C.dim }]}>{t('phone.library.stop')}</Text>
                </Pressable>
              </View>
            </View>
          )}
          {beatModelsUi?.phase === 'downloading' && (
            <View style={s.splitCard}>
              <Text style={s.splitTitle} numberOfLines={1}>
                {t('phone.library.betterBeats')}
              </Text>
              <Text style={s.splitText}>
                {t('phone.library.downloadingBeatModels', {
                  got: beatModelsUi.gotMB,
                  total: beatModelsUi.totalMB
                })}
              </Text>
              <View style={s.splitBarBed}>
                <View
                  style={[
                    s.splitBar,
                    {
                      width: `${Math.min(
                        100,
                        (beatModelsUi.gotMB / Math.max(1, beatModelsUi.totalMB)) * 100
                      )}%`
                    }
                  ]}
                />
              </View>
              <View style={s.splitActions}>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={8}
                  onPress={() => void cancelBeatModels()}
                >
                  <Text style={s.ctxLink}>{t('phone.library.cancel')}</Text>
                </Pressable>
              </View>
            </View>
          )}
          {((): React.ReactNode => {
            const splitGuideDir = shown.find(p => canSplit(p) && (splitUi?.project !== p.dir || splitUi.phase === 'failed'))?.dir
            const renderEntry = (p: ProjectEntry): React.JSX.Element => {
              const downloaded = isDownloaded(p, usage[p.dir])
              // a Drive song can share the moving phone song's name
              const movingHere = mode === 'phone' && moveBatch?.dir === p.dir
              const added = addedTracks(p.doc?.settings).length
              const split = isSplit(p)
              const hue = Math.abs(p.dir.length * 7 + p.dir.charCodeAt(0)) % 3
              return card({
                key: p.dir,
                dir: p.dir,
                hue,
                /* A ready song is lit; an unsplit one has no stem colours yet.
                 The tile carrying the state is a colour the meta line does
                 not have to spend words on. */
                tileNeutral: !split,
                tileGlow: split ? STEM_TILE_COLORS[hue][0] : undefined,
                keyLine: split ? keyTempoOf(p.doc) : null,
                title: splitSongName(p.doc.name ?? p.dir).title,
                artist: splitSongName(p.doc.name ?? p.dir).artist,
                meta: movingHere ? (
                  <Text style={{ color: C.amber }}>{t('phone.library.movingToDrive')}</Text>
                ) : (
                  <>
                    {/* first, so a narrow card cuts the stem count, not this */}
                    {mode === 'phone' && driveCopies.has(p.dir) ? t('phone.library.alsoInDriveSuffix') : ''}
                    {Object.keys(p.stems).length > 0
                      ? tn('phone.library.stemsCount', Object.keys(p.stems).length)
                      : t('phone.library.notSplitYet')}
                    {added > 0 ? t('phone.library.addedSuffix', { n: added }) : ''}
                    {p.hasLyrics ? t('phone.library.lyricsSuffix') : ''}
                    {/* The badge means "this is an old WAV project the desktop
                      can shrink". A song this phone split is also WAV — the
                      phone cannot write FLAC yet — and telling the singer to
                      redo it on a computer is the worst possible reward for a
                      five-minute split, so phone-made projects are exempt. */}
                    {mode !== 'phone' && Object.values(p.stems).some(f => f === 'wav') ? (
                      <Text style={{ color: C.amber }}>{t('phone.library.updateOnDesktop')}</Text>
                    ) : null}
                  </>
                ),
                right: (
                  <Text
                    style={[s.status, downloaded && s.statusHave]}
                    /* A bare glyph carrying the one fact the singer most needs
                     offline: is this song actually on the phone. */
                    accessibilityLabel={
                      downloaded
                        ? t('phone.library.onThisPhone')
                        : p.bytes > 0
                        ? t('phone.library.notDownloadedSize', { size: fmtSize(p.bytes) })
                        : t('phone.library.notDownloaded')
                    }
                  >
                    {downloaded ? '✓' : p.bytes > 0 ? `☁ ${fmtSize(p.bytes)}` : '☁'}
                  </Text>
                ),
                // The whole point of an added song is splitting it, so the offer
                // belongs on the card. hitSlop keeps the tap target honest at
                // this text size, and the press must not also open the song.
                /* Nothing at all on the card whose split is RUNNING — not a
                 disabled chip, no chip. `!splitUi` used to live inside
                 canSplit and was doing double duty as the busy guard;
                 splitting that out left this card's chip live, and tapping it
                 restarts the flow: the progress card repaints to "Downloading
                 the splitter — 0 of 136 MB", the liveness poll is torn down,
                 both natives refuse the second job without telling JS, and a
                 job at 70% ends up reading "Starting…" at zero. The progress
                 card above it is already saying everything there is to say. */
                action:
                  canSplit(p) && (splitUi?.project !== p.dir || splitUi.phase === 'failed') ? (
                    <Pressable
                      ref={p.dir === splitGuideDir ? splitGuideRef : undefined}
                      collapsable={false}
                      hitSlop={10}
                      disabled={splitBusyElsewhere(p.dir)}
                      onPress={e => {
                        e.stopPropagation()
                        offerSplit(p)
                      }}
                      style={[s.splitChip, splitBusyElsewhere(p.dir) && { opacity: 0.4 }]}
                      accessibilityRole="button"
                      accessibilityState={{
                        disabled: splitBusyElsewhere(p.dir)
                      }}
                      /* A failed split elsewhere no longer disables this —
                     only one still working does. A stalled iOS worker
                     explains the required restart when tapped. */
                      accessibilityLabel={
                        splitBusyElsewhere(p.dir)
                          ? t('phone.library.splitUnavailableBusy')
                          : t('phone.library.splitInto', { name: p.doc.name ?? p.dir })
                      }
                    >
                      <Text style={s.splitChipText}>{t('phone.library.splitButton')}</Text>
                    </Pressable>
                  ) : null,
                // mid-move the song is on its way out of this list: opening it
                // would start writers (analysis) under the upload
                onPress: () => (movingHere ? undefined : void openEntry(p)),
                /* Nothing to offer, nothing offered. A Drive or folder song with
                 nothing downloaded used to take a long-press and return at
                 `if (have <= 0) return` — a gesture with no feedback and no
                 result. Now there is no ••• and no long-press on that card. */
                /* Every OPTIONAL action, in the swipe; a card with none does
                 not swipe at all (a Drive song with nothing downloaded).
                 Order: least destructive nearest the card, the trash at the
                 far edge. The trash still opens the same confirms — the
                 icons are doors, never a second deletion path. */
                swipeActions: ((): CardSwipeAction[] | null => {
                  const title = p.doc.name ?? p.dir
                  const acts: CardSwipeAction[] = []
                  if (movingHere) return null // mid-upload: Stop is on the progress card
                  if (mode === 'phone') {
                    if (split) {
                      acts.push({
                        key: 'redetect',
                        label: t('phone.library.detectBeatAgainFor', { title }),
                        icon: <RedetectGlyph color={white(0.85)} />,
                        onPress: () => void kickAnalysis(p.dir, p.stems, true)
                      })
                    }
                    if (!p.hasLyrics) {
                      acts.push({
                        key: 'lyrics',
                        label: t('phone.library.findLyricsFor', { title }),
                        icon: <LyricsGlyph color={white(0.85)} />,
                        onPress: () => void findLyricsFor(p)
                      })
                    }
                    acts.push({
                      key: 'delete',
                      label: t('phone.library.deleteFromPhone', { title }),
                      danger: true,
                      icon: <TrashGlyph color="#1d0f0d" />,
                      onPress: () => confirmDelete(p)
                    })
                  } else if ((usage[p.dir]?.bytes ?? 0) > 0) {
                    acts.push({
                      key: 'forget',
                      label: t('phone.library.removeDownloadedFiles', { title }),
                      danger: true,
                      icon: <TrashGlyph color="#1d0f0d" />,
                      onPress: () => confirmForget(p)
                    })
                  }
                  return acts.length > 0 ? acts : null
                })()
              })
            }
            /* Headers only when both groups exist — a library that is all
               one thing stays the flat list it always was. The sample joins
               READY: it is bundled, split, and always singable. */
            const grouped = pendingShown.length > 0 && (readyShown.length > 0 || sampleShown)
            return (
              <>
                {grouped && <Text style={s.grp}>{t('phone.library.ready')}</Text>}
                <View testID="library-ready-songs" style={twoColumns && s.songGrid}>
                {readyShown.map(renderEntry)}
                {sampleShown &&
                  card({
                    key: SAMPLE_DIR,
                    dir: SAMPLE_DIR,
                    hue: 0,
                    tileGlow: STEM_TILE_COLORS[0][0],
                    /* NOT split: "Sample — Sing with me" would grow a fake
                       artist called Sample. */
                    title: sampleTitle,
                    meta: t('phone.library.bundledAlwaysAvailable'),
                    right: <Text style={s.status}>✓</Text>,
                    sample: true,
                    onPress: () => void openSample()
                  })}
                </View>
                {grouped && <Text style={s.grp}>{t('phone.library.notReadyYet')}</Text>}
                <View style={twoColumns && s.songGrid}>{pendingShown.map(renderEntry)}</View>
              </>
            )
          })()}
          {projects === null && (
            <View style={{ alignItems: 'center', paddingVertical: 36 }}>
              <ActivityIndicator color={C.amber} />
              <Text style={[s.empty, { marginTop: 12 }]}>
                {mode === 'gdrive' ? t('phone.library.loadingFromDrive') : t('phone.library.loadingEllipsis')}
              </Text>
            </View>
          )}
          {projects !== null && shown.length === 0 && !sampleShown && (
            <Text style={s.empty}>{t('phone.library.noSongCalled', { query: query.trim() })}</Text>
          )}
          {projects !== null && projects.length === 0 && q === '' && (
            // Whichever library is open has its OWN next step — and phone mode
            // is where the app starts, so the folder advice was the first
            // thing every new singer read, one line under the Add link that
            // was the actual answer.
            <Text style={s.empty}>
              {mode === 'phone'
                ? Platform.OS === 'ios'
                  ? iosLibraryText('phone.library.noSongsIphone')
                  : t('phone.library.noSongsPhone')
                : mode === 'gdrive'
                ? driveOn
                  ? t('phone.library.driveEmptySignedIn')
                  : t('phone.library.driveEmptySignedOut')
                : Platform.OS === 'ios'
                ? t('phone.library.folderEmptyIos')
                : t('phone.library.folderEmptyAndroid')}
            </Text>
          )}
          {(() => {
            const dirs = Object.keys(usage).filter(d => usage[d].bytes > 0)
            const total = dirs.reduce((n, d) => n + usage[d].bytes, 0)
            if (total <= 0) return null
            return (
              <View style={s.storage}>
                <Text style={s.storageText}>
                  {tn('phone.library.storage', dirs.length, { size: fmtSize(total) })}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  hitSlop={8}
                  onPress={() => confirmForgetAll(total)}
                >
                  <Text style={s.ctxLink}>{t('phone.library.freeUpSpace')}</Text>
                </Pressable>
              </View>
            )
          })()}
          {/* The offer sits BELOW the library. It used to open the screen:
              a heading, six lines of prose and two actions taking the top
              third, above every song the singer owns — on a library of one or
              two songs it WAS the screen. It is a suggestion about a future
              song, so it ranks under the songs that already exist. Copy cut to
              the two facts that decide it; the long version lives in the Song
              sheet, where someone is already asking about the beat. */}
          {/* The one door into Drive for songs made here — a whole-library
              move, not a per-song gesture: a song lives on this phone OR in
              the Drive library, and this is where it changes sides. Below the
              library, like every offer (see the next one's note). */}
          {driveOffer && !moveBatch && ((): React.ReactNode => {
            // "All" only when it IS all: copies of songs Drive already has
            // are the one thing that stays behind
            const device = Platform.OS === 'ios' ? iosLibraryText('phone.library.deviceIphone') : t('phone.library.devicePhone')
            const bytes = fmtBytes(driveOffer.bytes)
            const lead =
              driveOffer.dirs.length < driveOffer.total
                ? driveOffer.dirs.length === 1
                  ? t('phone.library.offerLeadPartialOne', { device, bytes })
                  : t('phone.library.offerLeadPartialOther', { n: driveOffer.dirs.length, device, bytes })
                : driveOffer.dirs.length === 1
                ? t('phone.library.offerLeadAllOne', { device, bytes })
                : driveOffer.dirs.length === 2
                ? t('phone.library.offerLeadAllTwo', { device, bytes })
                : t('phone.library.offerLeadAllOther', { n: driveOffer.dirs.length, device, bytes })
            const copies = driveOffer.copies > 0 ? tn('phone.library.offerCopies', driveOffer.copies) : ''
            return (
              <View style={[s.splitCard, { marginTop: 14 }]}>
                <Text style={s.splitTitle} numberOfLines={1}>
                  {t('phone.library.driveOfferTitle')}
                </Text>
                <Text style={s.splitText}>
                  {lead}
                  {copies}
                </Text>
                <View style={s.splitActions}>
                  <Pressable accessibilityRole="button" hitSlop={8} onPress={confirmMoveAll}>
                    <Text style={s.ctxLink}>{t('phone.library.addAllLocalSongs')}</Text>
                  </Pressable>
                </View>
                <View style={s.splitActions}>
                  <Pressable accessibilityRole="button" hitSlop={8} onPress={dismissDriveOffer}>
                    <Text style={[s.ctxLink, { color: C.dim }]}>{t('phone.library.notNow')}</Text>
                  </Pressable>
                </View>
              </View>
            )
          })()}
          {beatModelsUi?.phase === 'offer' && (
            <View style={[s.splitCard, { marginTop: 14 }]}>
              <Text style={s.splitTitle} numberOfLines={1}>
                {t('phone.library.betterBeats')}
              </Text>
              <Text style={s.splitText}>
                {t('phone.library.betterBeatsOfferBody', { mb: BEAT_MODELS_MB })}
              </Text>
              <View style={s.splitActions}>
                <Pressable accessibilityRole="button" hitSlop={8} onPress={confirmBeatModels}>
                  <Text style={s.ctxLink}>{t('phone.library.download')}</Text>
                </Pressable>
                <Pressable accessibilityRole="button" hitSlop={8} onPress={dismissBeatModels}>
                  <Text style={[s.ctxLink, { color: C.dim }]}>{t('phone.library.notNow')}</Text>
                </Pressable>
              </View>
            </View>
          )}
        </ScrollView>
        {/* The search dock: bottom-anchored, floating over the list — the
            modern place for search, and the thumb's shortest reach. Shown
            past SEARCH_FROM songs, but ALWAYS while a query is live:
            deleting a song below the threshold must not take the box away
            with the filter still applied. Real
            glass wants a native blur the app does not carry; a translucent
            raised surface over this wash reads as the material. Rises with
            the keyboard on iOS; Android's adjustResize lifts it for free. */}
        {(sorted.length >= SEARCH_FROM || q !== '') && (
          <View style={[s.searchDock, { bottom: Math.max(insets.bottom, 12) + kbInset }]}>
            <SearchGlyph color={C.dim} />
            <TextInput
              style={s.searchInput}
              value={query}
              onChangeText={setQuery}
              placeholder={t('phone.library.findASong')}
              placeholderTextColor={C.dim}
              autoCorrect={false}
              autoCapitalize="none"
              returnKeyType="search"
              clearButtonMode="while-editing"
              accessibilityLabel={t('phone.library.findASongLabel')}
            />
            {/* iOS draws its own clear button inside the field; Android has
                none, and a query with no way out strands the library. */}
            {Platform.OS === 'android' && query.length > 0 && (
              <Pressable
                hitSlop={10}
                onPress={() => setQuery('')}
                accessibilityRole="button"
                accessibilityLabel={t('phone.library.clearSearch')}
              >
                <Text style={s.searchX}>✕</Text>
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  )
}

const s = StyleSheet.create({
  wrap: { flex: 1, paddingHorizontal: 20 },
  splitCard: {
    backgroundColor: C.sheet,
    borderRadius: 14,
    padding: 14,
    marginBottom: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.hairline
  },
  splitTitle: {
    color: C.text,
    fontSize: 15,
    fontWeight: '700',
    marginBottom: 4
  },
  splitText: { color: C.dim, fontSize: 13, marginBottom: 8 },
  splitBarBed: {
    height: 4,
    borderRadius: 2,
    backgroundColor: white(0.12),
    overflow: 'hidden',
    marginBottom: 8
  },
  splitBar: { height: 4, borderRadius: 2, backgroundColor: C.amber },
  splitChip: {
    marginTop: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: C.amber
  },
  splitChipText: { color: C.amberInk, fontSize: 12, fontWeight: '700' },
  splitActions: { flexDirection: 'row', gap: 18 },
  logSheet: {
    flex: 1,
    backgroundColor: C.bg,
    paddingHorizontal: 20,
    paddingTop: 60
  },
  logHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12
  },
  logTitle: { color: C.text, fontSize: 20, fontWeight: '700' },
  logRow: {
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: C.hairline
  },
  logWhen: { color: C.dim, fontSize: 11, marginBottom: 2 },
  logMsg: { color: C.text, fontSize: 13 },
  ctx: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 30,
    marginTop: 9,
    marginBottom: 12,
    paddingHorizontal: 2
  },
  ctxWho: { color: white(0.6), fontSize: 12.5, flexShrink: 1 },
  ctxDot: { color: white(0.3), fontSize: 12.5 },
  ctxLink: { color: C.amber, fontSize: 12.5, fontWeight: '800' },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    padding: 12,
    backgroundColor: white(0.045),
    borderWidth: 1,
    borderColor: white(0.05),
    borderRadius: 17,
    marginBottom: 11,
    overflow: 'hidden'
  },
  cardSample: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    borderStyle: 'dashed',
    borderColor: white(0.14)
  },
  cardLoading: {
    backgroundColor: 'rgba(242,193,78,0.07)',
    borderColor: 'rgba(242,193,78,0.25)'
  },
  cardTitle: {
    color: C.bright,
    fontSize: 16.5,
    fontWeight: '800',
    letterSpacing: -0.2
  },
  cardArtist: {
    color: white(0.68),
    fontSize: 13,
    fontWeight: '600',
    marginTop: 1
  },
  cardMeta: { color: white(0.5), fontSize: 12.5, marginTop: 3 },
  status: { color: C.dim, fontSize: 12, fontWeight: '600' },
  /* The fixed right rail: a state fills the card, it never reshapes it, so
     ✓/☁/Split and the key line line up down the whole list. (The ••• slot
     this once shared the edge with is gone — its width went back to the
     title.) */
  rail: { width: 86, alignItems: 'flex-end', gap: 3 },
  keyLine: {
    color: C.dim,
    fontSize: 10.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums']
  },
  /* Ready / Not ready yet group headers — same voice as the sheets' section
     labels. */
  grp: {
    color: C.dim,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginTop: 3,
    marginBottom: 10,
    paddingHorizontal: 2
  },
  /* The swipe row: the action paints BEHIND the card and the card slides
     over it — one block, native-style, not a detached button. The container
     carries the card's bottom margin so the revealed red is exactly card
     height. */
  swipeRow: { marginBottom: 11 },
  songGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 16, marginBottom: 16 },
  swipeActionsRow: { flexDirection: 'row', alignItems: 'stretch' },
  swipeAction: {
    width: 64,
    backgroundColor: white(0.14),
    alignItems: 'center',
    justifyContent: 'center'
  },
  swipeActionDanger: { backgroundColor: C.red },
  swipeActionLast: { borderTopRightRadius: 17, borderBottomRightRadius: 17 },
  /* The source descriptor — the one-line context grown a title, on the
     raised surface the sheets use. */
  srcCard: {
    backgroundColor: C.sheet,
    borderRadius: 14,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: C.hairline,
    marginTop: 9,
    marginBottom: 12
  },
  srcTitle: {
    color: C.text,
    fontSize: 13.5,
    fontWeight: '700',
    marginBottom: 6
  },
  ctxIn: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  searchDock: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 52,
    borderRadius: 26,
    paddingHorizontal: 18,
    backgroundColor: 'rgba(30,26,21,0.93)',
    borderWidth: 1,
    borderColor: white(0.12),
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8
  },
  searchInput: { flex: 1, color: C.text, fontSize: 15, height: '100%' },
  searchX: { color: C.dim, fontSize: 15, fontWeight: '700' },
  statusHave: { color: white(0.62) },
  storage: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
    marginTop: 6,
    paddingHorizontal: 2
  },
  storageText: { color: C.dim, fontSize: 12, flexShrink: 1 },
  cancelBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: C.btnBg,
    alignItems: 'center',
    justifyContent: 'center'
  },
  progressRail: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 3,
    backgroundColor: white(0.08)
  },
  progressFill: {
    height: 3,
    backgroundColor: C.amber,
    borderTopRightRadius: 2,
    borderBottomRightRadius: 2
  },
  empty: { color: C.dim, fontSize: 14, lineHeight: 20, marginVertical: 12 },
  /* The crash notice reads as information rather than alarm — it is about a
     previous session, and the singer has already lived through it. */
  /* gap 18 against Report's hitSlop 8 and the ✕'s 4: without the extra room
     their touch areas overlapped and the ✕, being the later sibling, took a
     near-miss on Report — dismissing the notice instead of opening the Log,
     with the crumb already cleared so it never came back. */
  noteBox: {
    borderColor: C.hairline,
    backgroundColor: white(0.05),
    alignItems: 'center',
    gap: 18
  },
  errBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginBottom: 10,
    paddingVertical: 9,
    paddingHorizontal: 11,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'rgba(255,122,92,0.35)',
    backgroundColor: 'rgba(255,122,92,0.10)'
  },
  err: { color: C.red, fontSize: 13, flex: 1, lineHeight: 18 },
  errX: { color: C.red, fontSize: 13, fontWeight: '700' }
})
