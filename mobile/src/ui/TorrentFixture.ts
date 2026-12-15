// Development-only engine stand-in for the phone torrent screens. It is loaded
// with require() inside __DEV__ from TorrentScreen and never imported statically.
import type {
  TorrentFile,
  TorrentFiles,
  TorrentFlow,
  TorrentJob,
  TorrentRelease,
  TorrentRequest,
  TorrentResult,
  TorrentTransport
} from '../../../src/shared/torrent'
import type { TorrentSongSession } from '../../../src/shared/torrent-song-session'

export type TorrentFixtureScenario =
  | 'signed-out'
  | 'expired'
  | 'idle'
  | 'songs-searching'
  | 'songs-results'
  | 'songs-empty'
  | 'releases'
  | 'picker'
  | 'queue'
  | 'failed'
  | 'ready'
  | 'importing'

export interface TorrentFixtureApi {
  flow: TorrentFlow
  songs: TorrentSongSession
  setTab(tab: 'search' | 'downloads'): void
  setKind(kind: 'song' | 'release'): void
  setArtist(v: string): void
  setTitle(v: string): void
  setQuery(v: string): void
  importSong(job: TorrentJob): void
}

export type TorrentFixtureTransport = TorrentTransport & {
  release(): void
  asked: TorrentRequest[]
}

const EXPIRED = 'Your RuTracker session has expired. Sign in again.'
const FAILED = 'Torrent download failed. Check your connection or free space, then resume'
const SONG_ARTIST = 'Joe Cocker'
const SONG_TITLE = 'First We Take Manhattan'
const MATCH_FILE = 'Joe Cocker - First We Take Manhattan.mp3'

const SONG_SCENARIOS: ReadonlyArray<TorrentFixtureScenario> = [
  'songs-searching',
  'songs-results',
  'songs-empty'
]

const releaseTitles = [
  'Joe Cocker - Discography (1969-2012) [MP3, 320 kbps]',
  'Джо Кокер - Лучшие песни (2004) MP3',
  'Creedence Clearwater Revival - Studio Albums (1968-1972) MP3',
  'Круиз - Легенды русского рока (1984-2005) MP3',
  'Various - Classic Rock Hits, Vol. 2 [MP3, 256 kbps]',
  'Наутилус Помпилиус - Лучшее (1989-1997) MP3'
]

function releaseAt(i: number): TorrentRelease {
  const base = releaseTitles[i % releaseTitles.length]
  return {
    id: String(6100100 + i * 7),
    title: i < releaseTitles.length ? base : `${base} #${i + 1}`,
    size: 180_000_000 + i * 11_000_000,
    seeders: Math.max(1, 480 - i * 9)
  }
}

const releaseList = (count: number): TorrentRelease[] =>
  Array.from({ length: count }, (_, i) => releaseAt(i))

const fileSize = (i: number): number => 4_200_000 + ((i * 937_113) % 8_000_000)

function makeFiles(releaseId: string, names: string[]): TorrentFiles {
  // Named and sized like a real listing: the release's own title, and a total
  // in bytes that is the whole release (the picker prints both).
  const n = (Number(releaseId) - 6100100) / 7
  const release = Number.isInteger(n) && n >= 0 ? releaseAt(n) : null
  const folder = release?.title ?? `Release ${releaseId}`
  const files: TorrentFile[] = names.map((name, index) => ({
    index,
    name,
    path: `${folder}/${name}`,
    size: fileSize(index)
  }))
  const total = release?.size ?? files.reduce((sum, f) => sum + f.size, 0)
  return { name: folder, total, files }
}

const trackNames = [
  'Unchain My Heart',
  'With a Little Help from My Friends',
  'You Are So Beautiful',
  'Up Where We Belong',
  'Have a Little Faith in Me',
  'Summer in the City'
]
const cyrillicTracks = ['Ты мне нужен', 'Берега', 'Не забывай', 'Атас', 'Конь', 'Дорога']

/** Twenty MP3 files with Latin and Cyrillic names. */
function genericFiles(releaseId: string): TorrentFiles {
  const names = Array.from({ length: 20 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0')
    return i % 3 === 2
      ? `${n}. ${cyrillicTracks[i % cyrillicTracks.length]}.mp3`
      : `${n}. ${trackNames[i % trackNames.length]}.mp3`
  })
  return makeFiles(releaseId, names)
}

function songFiles(releaseId: string, withMatch: boolean): TorrentFiles {
  const names = [
    'Joe Cocker - Unchain My Heart.mp3',
    'Joe Cocker - You Are So Beautiful.mp3',
    'Джо Кокер - Ты мне нужен.mp3',
    'Joe Cocker - Up Where We Belong.mp3',
    'Joe Cocker - Summer in the City.mp3',
    'Joe Cocker - Cry Me a River.flac'
  ]
  if (withMatch) names.splice(2, 0, MATCH_FILE)
  return makeFiles(releaseId, names)
}

const done = (size: number, fraction: number): number => Math.round(size * fraction)

function job(
  release: string,
  index: number,
  name: string,
  size: number,
  state: TorrentJob['state'],
  fraction = 0,
  speed = 0,
  error?: string
): TorrentJob {
  return {
    release,
    index,
    name,
    size,
    done: done(size, state === 'complete' ? 1 : fraction),
    speed,
    state,
    ...(error ? { error } : {})
  }
}

const downloadingJob = (): TorrentJob =>
  job('6200101', 3, 'Joe Cocker - Unchain My Heart.mp3', 7_340_032, 'downloading', 0.34, 1_250_000)
const queuedJob = (): TorrentJob =>
  job('6200102', 0, 'Любэ - Комбат.mp3', 5_900_000, 'queued')
const pausedJob = (): TorrentJob =>
  job('6200103', 11, 'Creedence Clearwater Revival - Bad Moon Rising.mp3', 4_810_240, 'paused', 0.12)
const completeJobs = (): TorrentJob[] => [
  job('6200104', 2, 'Джо Кокер - Ты мне нужен.mp3', 6_120_000, 'complete'),
  job('6200105', 8, 'Creedence Clearwater Revival - Have You Ever Seen the Rain.mp3', 5_240_320, 'complete')
]

function initialQueue(scenario: TorrentFixtureScenario): TorrentJob[] {
  switch (scenario) {
    case 'expired':
      return [downloadingJob(), queuedJob()]
    case 'songs-searching':
    case 'songs-empty':
      return [downloadingJob()]
    case 'songs-results': {
      const first = releaseAt(0)
      const files = songFiles(first.id, true).files
      const match = files.find((f) => f.name === MATCH_FILE)!
      return [
        downloadingJob(),
        queuedJob(),
        job(first.id, match.index, match.name, match.size, 'queued')
      ]
    }
    case 'queue':
      return [downloadingJob(), queuedJob(), pausedJob()]
    case 'failed':
      return [
        job('6200106', 5, 'Наутилус Помпилиус - Скованные одной цепью.mp3', 5_530_000, 'error', 0.41, 0, FAILED),
        queuedJob()
      ]
    case 'ready':
    case 'importing':
      return [downloadingJob(), ...completeJobs()]
    default:
      return []
  }
}

const isJest = (): boolean =>
  Boolean(
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      ?.JEST_WORKER_ID
  )

export function createFixtureTransport(scenario: TorrentFixtureScenario): TorrentFixtureTransport {
  const asked: TorrentRequest[] = []
  const holds: Array<() => void> = []
  let released = false
  let connected = scenario !== 'signed-out'
  let reconnected = scenario !== 'expired'
  const queue = initialQueue(scenario)
  const songs = SONG_SCENARIOS.includes(scenario)
  const withMatches = scenario === 'songs-searching' || scenario === 'songs-results'

  /** Held until release(); outside Jest a timer also lets it go after `ms`. */
  const hold = (ms: number | null): Promise<void> => {
    if (released) return Promise.resolve()
    return new Promise<void>((resolve) => {
      holds.push(resolve)
      if (ms !== null && !isJest()) setTimeout(resolve, ms)
    })
  }

  const clone = (j: TorrentJob): TorrentJob => ({ ...j })
  const current = (): TorrentJob | null => queue.find((j) => j.state === 'downloading') ?? null
  const promote = (): void => {
    if (current()) return
    const next = queue.find((j) => j.state === 'queued')
    if (next) {
      next.state = 'downloading'
      next.speed = 1_250_000
    }
  }
  const findJob = (release: string, index: number): TorrentJob | undefined =>
    queue.find((j) => j.release === release && j.index === index)

  const filesFor = (release: string): TorrentFiles => {
    if (!songs) return genericFiles(release)
    const position = releaseList(23).findIndex((r) => r.id === release)
    return songFiles(release, withMatches && (position === 0 || position === 2))
  }

  const ok = <T>(data: T): TorrentResult => ({ ok: true, data })
  const fail = (error: string): TorrentResult => ({ ok: false, error })

  const transport = (async (request: TorrentRequest): Promise<TorrentResult> => {
    asked.push({ ...request })
    switch (request.op) {
      case 'account':
        return ok({ connected })
      case 'connect':
        connected = true
        reconnected = true
        return ok({ connected })
      case 'logout':
        connected = false
        return ok({ connected })
      case 'status': {
        const active = current()
        if (active)
          active.done = Math.min(
            Math.round(active.size * 0.99),
            active.done + Math.round(active.size * 0.02)
          )
        return ok(active ? clone(active) : null)
      }
      case 'queue':
        return ok({ paused: false, downloads: queue.map(clone) })
      case 'search': {
        if (!connected || !reconnected) return fail(EXPIRED)
        if (request.mode === 'filename')
          return ok({ releases: [], nextOffset: 0, hasMore: false })
        if (songs) return ok({ releases: releaseList(23), nextOffset: 50, hasMore: false })
        return ok({ releases: releaseList(50), nextOffset: 50, hasMore: true })
      }
      case 'files': {
        if (!connected || !reconnected) return fail(EXPIRED)
        if (scenario === 'songs-searching') await hold(1500)
        return ok(filesFor(request.release))
      }
      case 'start': {
        const existing = findJob(request.release, request.index)
        if (existing) return ok(clone(existing))
        const file = filesFor(request.release).files.find((f) => f.index === request.index)
        if (!file) return fail('That file is not in this release.')
        const added = job(request.release, file.index, file.name, file.size, current() ? 'queued' : 'downloading')
        if (added.state === 'downloading') added.speed = 1_250_000
        queue.push(added)
        return ok(clone(added))
      }
      case 'pause': {
        const active = current()
        if (active) {
          active.state = 'paused'
          active.speed = 0
        }
        promote()
        return ok(active ? clone(active) : null)
      }
      case 'resume': {
        const target = queue.find((j) => j.state === 'paused' || j.state === 'error')
        if (target) {
          target.state = current() ? 'queued' : 'downloading'
          target.speed = target.state === 'downloading' ? 1_250_000 : 0
          delete target.error
        }
        const active = current()
        return ok(active ? clone(active) : null)
      }
      case 'cancel': {
        const active = current()
        if (active) queue.splice(queue.indexOf(active), 1)
        promote()
        const next = current()
        return ok(next ? clone(next) : null)
      }
      case 'remove': {
        const target = findJob(request.release, request.index)
        if (target) queue.splice(queue.indexOf(target), 1)
        promote()
        const active = current()
        return ok(active ? clone(active) : null)
      }
      case 'consume': {
        const target =
          request.release !== undefined
            ? findJob(request.release, request.index ?? 0)
            : queue.find((j) => j.state === 'complete')
        if (!target || target.state !== 'complete') return fail('There is no finished download to add.')
        if (scenario === 'importing') await hold(null)
        return ok({
          path: `/var/mobile/fixture/${target.release}-${target.index}.mp3`,
          name: target.name,
          size: target.size
        })
      }
    }
  }) as TorrentFixtureTransport

  transport.asked = asked
  transport.release = () => {
    released = true
    holds.splice(0).forEach((resolve) => resolve())
  }
  return transport
}

export function fixtureScript(
  scenario: TorrentFixtureScenario
): (api: TorrentFixtureApi) => Promise<void> {
  return async (api) => {
    const releaseSearch = async (query: string): Promise<void> => {
      api.setKind('release')
      api.setQuery(query)
      await api.flow.search(query)
    }
    switch (scenario) {
      case 'expired':
        return releaseSearch('bad moon rising')
      case 'songs-searching':
      case 'songs-results':
        api.setKind('song')
        api.setArtist(SONG_ARTIST)
        api.setTitle(SONG_TITLE)
        return api.songs.search(SONG_ARTIST, SONG_TITLE, 'mp3')
      case 'songs-empty':
        api.setKind('song')
        api.setArtist(SONG_ARTIST)
        api.setTitle('Unchain My Hart')
        return api.songs.search(SONG_ARTIST, 'Unchain My Hart', 'mp3')
      case 'releases':
        return releaseSearch('creedence clearwater revival')
      case 'picker': {
        await releaseSearch('creedence clearwater revival')
        const first = api.flow.state.releases[0]
        if (first) {
          await api.flow.choose(first)
          api.flow.select(3)
        }
        return
      }
      case 'queue':
      case 'failed':
      case 'ready':
        api.setTab('downloads')
        return
      case 'importing': {
        api.setTab('downloads')
        const first = api.flow.state.queue.downloads.find((j) => j.state === 'complete')
        if (first) api.importSong(first)
        return
      }
      default:
        return
    }
  }
}
