// Development-only engine stand-in for the phone torrent screens. It is loaded
// with require() inside __DEV__ from TorrentScreen and never imported statically.
//
// The corpus below is public release metadata: real release titles, folder
// trees and file sizes from a live RuTracker sample (no account data), cut down
// to the files the scenarios need, plus a few synthetic siblings marked as such.
// Title search behaves like the site: a release is returned only when every
// query word (less "mp3") is in its title.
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
import type { TorrentFindSession } from '../../../src/shared/torrent-find-session'

export type TorrentFixtureScenario =
  | 'signed-out'
  | 'expired'
  | 'challenge'
  | 'challenge-unfinished'
  | 'challenge-signed-out'
  | 'verify-signed-out'
  | 'unconfirmed'
  | 'idle'
  | 'find-searching'
  | 'find-results'
  | 'find-empty'
  | 'find-album'
  | 'find-artist'
  | 'find-versions'
  | 'picker'
  | 'queue'
  | 'failed'
  | 'ready'
  | 'importing'

export interface TorrentFixtureApi {
  flow: TorrentFlow
  find: TorrentFindSession
  setTab(tab: 'search' | 'downloads'): void
  setQuery(v: string): void
  importSong(job: TorrentJob): void
}

export type TorrentFixtureTransport = TorrentTransport & {
  release(): void
  asked: TorrentRequest[]
}

const EXPIRED = 'Your RuTracker session has expired. Sign in again.'
const CHALLENGE = 'RuTracker is checking the browser. Open the check to continue.'
const NO_AUDIO = 'This release has no supported audio files'
const FAILED = 'Torrent download failed. Check your connection or free space, then resume'

// ---------------------------------------------------------------- corpus

/** A file's path under the release's root folder, and its size in bytes. */
type Tree = ReadonlyArray<readonly [path: string, size: number]>
interface Item {
  id: string
  title: string
  seeders: number
  size: number
  root: string
  /** `null`: a release the engine cannot list (video, image + cue). */
  tree: Tree | null
}

const COCKER = 'JOE COCKER - DISCOGRAPHY'
const MAD_DOGS_LE = '1970 - Mad Dogs & Englishmen. The Complete Fillmore East Concerts (LE, 2006), 6CD'
const MAD_DOGS_DX = '1970 - Mad Dogs & Englishmen (35th Anniversary Deluxe Edition), 2CD'
const MAD_DOGS = 'LIVE/1971 - Mad Dogs & Englishmen (4 versions)'
const UNCHAIN = 'ORIGINAL CD/1987 - Unchain My Heart'
const SINGLE = 'SINGLES/1999 - First We Take Manhattan'

const cockerDiscography: Tree = [
  [`COMPILATIONS/2001 - HTV Music History, 2CD/CD 1/02. First We Take Manhattan.mp3`, 8899416],
  [`COMPILATIONS/2003 - The Ultimate Collection 1968-2003, 2CD/CD 2/03. First We Take Manhattan.mp3`, 9019936],
  [`COMPILATIONS/2006 - Gold, 2CD/CD 2/16. First We Take Manhattan.mp3`, 8974628],
  [`COMPILATIONS/1995 - Best Blues Ballads/03. Unchain My Heart.mp3`, 12404946],
  [`COMPILATIONS/1995 - The Long Voyage Home, 4CD/CD 4/07. Unchain My Heart.mp3`, 12982932],
  [`${MAD_DOGS}/${MAD_DOGS_LE}/March 27, 1970/CD 1 - Set 1/01. Honky Tonk Women.mp3`, 9130448], // synthetic size
  [`${MAD_DOGS}/${MAD_DOGS_DX}/CD 1/01. Honky Tonk Women.mp3`, 11931718],
  [`${MAD_DOGS}/${MAD_DOGS_DX}/CD 1/02. She Came In Thru The Bathroom Window.mp3`, 7961146],
  [`${MAD_DOGS}/${MAD_DOGS_DX}/CD 1/03. The Weight.mp3`, 14328702],
  [`${MAD_DOGS}/${MAD_DOGS_DX}/CD 2/14. The Ballad Of Mad Dogs & Englishmen.mp3`, 7503228], // synthetic size
  [`ORIGINAL CD/1999 - No Ordinary World/01. First We Take Manhattan.mp3`, 8957887],
  [`${UNCHAIN}/01. Unchain My Heart.mp3`, 12218852],
  [`${UNCHAIN}/02. Two Wrongs.mp3`, 9770645],
  [`${UNCHAIN}/03. I Stand In Wonder.mp3`, 10581500],
  [`${UNCHAIN}/04. The River's Rising.mp3`, 9899184],
  [`${UNCHAIN}/05. Isolation.mp3`, 9361043],
  // synthetic: a sibling that shares only stopwords with the album name
  [`${UNCHAIN}/11. With a Little Help from My Friends.mp3`, 11204517],
  [`${SINGLE}/01. First We Take Manhattan.mp3`, 9022725],
  [`${SINGLE}/02. Love Made a Promise.mp3`, 12140693],
  [`${SINGLE}/03. Lie to Me.mp3`, 9713375]
]

const CCR = 'CREEDENCE - DISCOGRAPHY'
const BOX = 'BOX SETS/2001 - C.C R. BOX, 20Bit K2 Super Coding Rem., 6CD'
const GREEN_RIVER = '1969 - Green River'
const BAD_MOON_2013 = 'COMPILATIONS/2013 - Bad Moon Rising'
const creedenceDiscography: Tree = [
  [`${BOX}/CD 3/05 - Bad Moon Rising.mp3`, 5628242],
  [`${BOX}/CD 5/21 - Bad Moon Rising.mp3`, 5541574],
  [`${BOX}/CD 6/13 - Bad Moon Rising.mp3`, 5045196],
  [`BOX SETS/2009 - 40th Anniversary Edition, 7CD/${GREEN_RIVER}/05. Bad Moon Rising.mp3`, 5734228],
  [`COMPILATIONS/1972 - Creedence Gold/03 - Bad Moon Rising.mp3`, 5703407],
  [`COMPILATIONS/1976 - Chronicle Vol. I - The 20 Greatest Hits (Rem., 1995)/04 - Bad Moon Rising.mp3`, 5627338],
  [`${BAD_MOON_2013}/01. Born On The Bayou.mp3`, 12679390],
  [`${BAD_MOON_2013}/02. Bad Moon Rising - Album Version.mp3`, 5685915],
  [`${BAD_MOON_2013}/03. Green River - Album Version.mp3`, 6255377],
  // the bare-number style: a number, a space, the title (the last three are synthetic)
  [`COMPILATIONS/2014 - Greatest Hits/06 Bad Moon Rising.mp3`, 5656678],
  [`COMPILATIONS/2014 - Greatest Hits/10 Lodi.mp3`, 5321044],
  [`COMPILATIONS/2014 - Greatest Hits/11 Hey Tonight.mp3`, 5198370],
  [`COMPILATIONS/2014 - Greatest Hits/12 Lookin' Out My Back Door.mp3`, 4977216],
  [`LIVE/1973 - Live In Europe/09 - Bad Moon Rising.mp3`, 5031256],
  [`ORIGINAL STUDIO ALBUMS/${GREEN_RIVER}/05 - Bad Moon Rising.mp3`, 5735654],
  [`REMASTERED STUDIO ALBUMS/20-Bit K2, JAPAN/${GREEN_RIVER}/05. Bad Moon Rising.mp3`, 5703800],
  [`REMASTERED STUDIO ALBUMS/DCC, 24Kt GOLD DISC/${GREEN_RIVER}/05 - Bad Moon Rising.mp3`, 5589120],
  [`REMASTERED STUDIO ALBUMS/HYBRID SACD, S. HOFFMAN & K. GRAY/${GREEN_RIVER}/05 - Bad Moon Rising.mp3`, 5664352]
]

const SHADOWS = 'Creedence Clearwater Revival - Bad Moon Rising Shadows on the Bayou (2025)'
const shadows: Tree = [
  ['01 - Bad Moon Rising.mp3', 5669012],
  ['02 - Tombstone Shadow.mp3', 8748329],
  ['03 - I Put A Spell On You.mp3', 10876794],
  ['04 - Graveyard Train.mp3', 20658074],
  ['05 - Pagan Baby.mp3', 15361476]
]

const BM_1991 = 'Bad Moon Rising-1991 Bad Moon Rising'
const bandBadMoonRising: Tree = [
  [`${BM_1991}/01.Hands On Heaven.mp3`, 8876451],
  [`${BM_1991}/02.If It Ain't Dirty....mp3`, 10227504],
  [`${BM_1991}/03.Without Your Love.mp3`, 10431259],
  [`${BM_1991}/04.Full Moon Fever.mp3`, 9156484]
]

const unchainAlbum: Tree = [
  ['01. Unchain My Heart.mp3', 12218852],
  ['02. Two Wrongs.mp3', 9770645],
  ['03. I Stand In Wonder.mp3', 10581500],
  ['04. The River\'s Rising.mp3', 9899184],
  ['05. Isolation.mp3', 9361043],
  ['06. All Our Tomorrows.mp3', 10632699]
]

const madDogsTracks = [
  'Honky Tonk Women',
  'She Came In Thru The Bathroom Window',
  'The Weight',
  'Sticks And Stones',
  'Bird On A Wire',
  'Cry Me A River',
  'Superstar',
  "Feelin' Alright",
  'Something',
  'Darling Be Home Soon',
  'Let It Be',
  'Further On Up The Road',
  'Space Captain',
  'Delta Lady',
  'Blue Medley',
  'Give Peace A Chance'
]
const madDogsAlbum: Tree = madDogsTracks.map((name, i) => [
  `${String(i + 1).padStart(2, '0')} - ${name}.mp3`,
  6_400_000 + ((i * 937_113) % 8_000_000)
])

// Synthetic: the sample holds no Кино discography tree.
const kinoAlbum: Tree = [
  ['1988 - Группа крови/Диск 1/01 - Группа крови.mp3', 55705921],
  ['1988 - Группа крови/Диск 1/02 - Закрой за мной дверь, я ухожу.mp3', 50851416],
  ['1988 - Группа крови/Диск 1/03 - Война.mp3', 49782558]
]
const kinoDiscography: Tree = [
  ['1982 - 45/01 - Время есть, а денег нет.mp3', 9910794],
  ['1982 - 45/02 - Просто хочешь ты знать.mp3', 8346579],
  ['1988 - Группа крови/01 - Группа крови.mp3', 55705921],
  ['1988 - Группа крови/02 - Закрой за мной дверь, я ухожу.mp3', 50851416]
]

const genericTracks = [
  'Unchain My Heart',
  'You Are So Beautiful',
  'Up Where We Belong',
  'Have a Little Faith in Me',
  'Summer in the City',
  'Feelin\' Alright',
  'Cry Me A River',
  'The Weight',
  'Delta Lady',
  'Marjorine',
  'Bird On A Wire',
  'Sorry Seems To Be The Hardest Word'
]
const genericTree = (offset: number): Tree =>
  genericTracks.map((name, i) => [
    `${String(i + 1).padStart(2, '0')}. ${name}.mp3`,
    4_200_000 + (((i + offset) * 937_113) % 8_000_000)
  ])

const treeBytes = (tree: Tree): number => tree.reduce((sum, [, size]) => sum + size, 0)

const BASE_ID = 6100100
const idAt = (i: number): string => String(BASE_ID + i * 7)
function item(
  i: number,
  title: string,
  seeders: number,
  root: string,
  tree: Tree | null
): Item {
  return { id: idAt(i), title, seeders, size: tree ? treeBytes(tree) : 1_400_000_000, root, tree }
}

const paddingAlbums = [
  'Cocker Happy',
  'Luxury You Can Afford',
  'Stingray',
  'Civilized Man',
  'One Night of Sin',
  'Night Calls',
  'Have a Little Faith',
  'The Legend',
  'Organic',
  'No Ordinary World',
  'Across from Midnight',
  'Respect Yourself',
  'Heart & Soul',
  'Hymn for My Soul',
  'Fire It Up',
  'Mad Dogs Live',
  'Greatest Hits',
  'The Essential',
  'Classic Cocker'
]

const CORPUS: Item[] = [
  item(0, 'Joe Cocker - Discography 1969-2017 (60 Albums, 9 Singles), MP3, 320 kbps', 480, COCKER, cockerDiscography),
  item(
    1,
    'Creedence Clearwater Revival (The Golliwogs) - Дискография/Discography (35 Albums, 1 Single), 1968-2014, MP3, 320 kbps',
    410,
    CCR,
    creedenceDiscography
  ),
  item(2, 'Joe Cocker - Unchain My Heart - 1987 (Rock, Blues), MP3, 320 kbps', 212, 'Joe Cocker - Unchain My Heart (1987)', unchainAlbum),
  item(3, 'Joe Cocker - Mad Dogs & Englishmen (1970) MP3', 158, 'Joe Cocker - Mad Dogs & Englishmen (1970)', madDogsAlbum),
  item(4, 'Joe Cocker - Live at Montreux 1987 (DVD5)', 140, 'Joe Cocker - Live at Montreux 1987', null),
  item(5, 'Bad Moon Rising - Дискография - 1991-1995 - (3 Альбома), MP3, 320 kbps', 95, 'Bad Moon Rising', bandBadMoonRising),
  item(6, 'Creedence Clearwater Revival - Bad Moon Rising: Shadows on the Bayou - 2025, MP3, 320 kbps', 88, SHADOWS, shadows),
  item(7, 'Creedence Clearwater Revival - Summer Classics - 2024, MP3 (tracks), 320 kbps', 61, 'Creedence Clearwater Revival - Summer Classics (2024)', genericTree(3)),
  item(8, 'Creedence Clearwater Revival - Forever - 36 Greatest Hits - 1995, MP3 (tracks), 192 kbps', 47, 'Creedence Clearwater Revaival', genericTree(5)),
  item(9, 'Кино - Группа крови (1988) MP3', 130, 'Кино - Группа крови (1988) MP3', kinoAlbum),
  item(10, 'Кино - Дискография (1982-1990) MP3', 144, 'Кино - Дискография', kinoDiscography),
  ...paddingAlbums.map((album, n) =>
    item(
      11 + n,
      `Joe Cocker - ${album} (${1969 + n * 2}) MP3`,
      Math.max(1, 120 - n * 6),
      `Joe Cocker - ${album}`,
      genericTree(n)
    )
  )
]

const wordsOf = (value: string): string[] =>
  value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .match(/[\p{L}\p{N}]+/gu) ?? []

/** What the site does with a title query: every word, "mp3" aside, must be in the title. */
function titleSearch(query: string, offset: number): { releases: TorrentRelease[]; nextOffset: number; hasMore: boolean } {
  const want = wordsOf(query).filter((w) => w !== 'mp3')
  const found = CORPUS.filter((r) => {
    const have = new Set(wordsOf(r.title))
    return want.length > 0 && want.every((w) => have.has(w))
  }).sort((a, b) => b.seeders - a.seeders)
  const page = found.slice(offset, offset + 50)
  return {
    releases: page.map(({ id, title, size, seeders }) => ({ id, title, size, seeders })),
    nextOffset: offset + 50,
    hasMore: offset + 50 < found.length
  }
}

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

function listingOf(entry: Item): TorrentFiles {
  const tree = entry.tree ?? []
  const files: TorrentFile[] = tree.map(([path, size], index) => ({
    index,
    name: basename(path),
    path: `${entry.root}/${path}`,
    size
  }))
  return { name: entry.root, total: treeBytes(tree), files }
}

/** A listing for any release id: the corpus, or a generic one for ids the queue scenarios invent. */
function listingFor(releaseId: string): TorrentFiles | null {
  const known = CORPUS.find((r) => r.id === releaseId)
  if (known) return known.tree ? listingOf(known) : null
  const n = (Number(releaseId) - BASE_ID) / 7
  const folder = `Release ${releaseId}`
  const files: TorrentFile[] = genericTree(Number.isInteger(n) ? n : 0).map(([path, size], index) => ({
    index,
    name: path,
    path: `${folder}/${path}`,
    size
  }))
  return { name: folder, total: treeBytes(genericTree(0)), files }
}

const FIND_QUERY = 'Joe Cocker First We Take Manhattan'
const FIRST_MATCH = `${SINGLE}/01. First We Take Manhattan.mp3`

// ---------------------------------------------------------------- queue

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
const queuedJob = (): TorrentJob => job('6200102', 0, 'Любэ - Комбат.mp3', 5_900_000, 'queued')
const pausedJob = (): TorrentJob =>
  job('6200103', 11, 'Creedence Clearwater Revival - Bad Moon Rising.mp3', 4_810_240, 'paused', 0.12)
const completeJobs = (): TorrentJob[] => [
  job('6200104', 2, 'Джо Кокер - Ты мне нужен.mp3', 6_120_000, 'complete'),
  job('6200105', 8, 'Creedence Clearwater Revival - Have You Ever Seen the Rain.mp3', 5_240_320, 'complete')
]

function firstMatchJob(): TorrentJob {
  const listing = listingOf(CORPUS[0])
  const file = listing.files.find((f) => f.path.endsWith(FIRST_MATCH))!
  return job(CORPUS[0].id, file.index, file.name, file.size, 'queued')
}

function initialQueue(scenario: TorrentFixtureScenario): TorrentJob[] {
  switch (scenario) {
    case 'expired':
    case 'challenge':
    case 'challenge-unfinished':
    case 'challenge-signed-out':
      return [downloadingJob(), queuedJob()]
    case 'find-searching':
    case 'find-empty':
    case 'find-album':
    case 'find-artist':
    case 'find-versions':
      return [downloadingJob()]
    case 'find-results':
      return [downloadingJob(), queuedJob(), firstMatchJob()]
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

// ---------------------------------------------------------------- transport

export function createFixtureTransport(scenario: TorrentFixtureScenario): TorrentFixtureTransport {
  const asked: TorrentRequest[] = []
  const holds: Array<() => void> = []
  let released = false
  let connected = scenario !== 'signed-out'
  // `expired` and the two challenge scenarios fail every site request until the person signs in or
  // finishes the check. In `challenge-unfinished` the check sheet closes on a page that proves nothing
  // (the Done button on a signed-in index page), so it never finishes and the site stays in the way.
  // In `challenge-signed-out` the check finishes, but the cookie lapsed meanwhile: the page it ends on
  // says signed out, and only a sign-in clears the way.
  const challenged =
    scenario === 'challenge' || scenario === 'challenge-unfinished' || scenario === 'challenge-signed-out'
  let cleared = scenario !== 'expired' && !challenged
  const blocker = challenged ? CHALLENGE : EXPIRED
  const queue = initialQueue(scenario)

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

  const ok = <T>(data: T): TorrentResult => ({ ok: true, data })
  const fail = (error: string): TorrentResult => ({ ok: false, error })
  const blocked = (): boolean => !connected || !cleared

  const transport = (async (request: TorrentRequest): Promise<TorrentResult> => {
    asked.push({ ...request })
    switch (request.op) {
      case 'account':
        return ok({ connected })
      case 'connect':
        if (scenario === 'challenge-unfinished' && request.purpose === 'check')
          return ok({ connected: true, state: 'unknown', blocked: [] })
        if (scenario === 'challenge-signed-out' && request.purpose === 'check') {
          connected = false
          return ok({ connected: false, state: 'signed-out', blocked: [] })
        }
        connected = true
        cleared = true
        return ok({ connected, state: 'signed-in', blocked: [] })
      case 'logout':
        connected = false
        return ok({ connected })
      case 'verify':
        if (!connected) return ok({ connected: false, state: 'signed-out' })
        if (challenged && !cleared) return fail(CHALLENGE)
        if (scenario === 'verify-signed-out') return ok({ connected: false, state: 'signed-out' })
        if (scenario === 'unconfirmed') return ok({ connected: false, state: 'unknown' })
        return ok({ connected: true, state: 'signed-in' })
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
        if (blocked()) return fail(blocker)
        if (request.mode === 'filename')
          return ok({ releases: [], nextOffset: 0, hasMore: false })
        return ok(titleSearch(request.query, request.offset ?? 0))
      }
      case 'searches': {
        if (blocked()) return fail(blocker)
        if (scenario === 'find-searching') await hold(1500)
        return ok({
          results: request.queries.map((q) => ok(titleSearch(q.query, q.offset ?? 0)))
        })
      }
      case 'files': {
        if (blocked()) return fail(blocker)
        const listing = listingFor(request.release)
        return listing ? ok(listing) : fail(NO_AUDIO)
      }
      case 'filesMany': {
        if (blocked()) return fail(blocker)
        if (scenario === 'find-searching') await hold(1500)
        return ok({
          results: request.releases.map((release) => {
            const listing = listingFor(release)
            return listing ? { release, ...ok(listing) } : { release, ...fail(NO_AUDIO) }
          })
        })
      }
      case 'start': {
        const existing = findJob(request.release, request.index)
        if (existing) return ok(clone(existing))
        const file = listingFor(request.release)?.files.find((f) => f.index === request.index)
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
    const find = async (query: string): Promise<void> => {
      api.setQuery(query)
      await api.find.search(query, 'mp3')
    }
    switch (scenario) {
      case 'expired':
        return find('bad moon rising')
      case 'challenge':
      case 'challenge-unfinished':
      case 'challenge-signed-out':
        return find('Joe Cocker')
      case 'find-searching':
      case 'find-results':
        return find(FIND_QUERY)
      case 'find-empty':
        return find('Joe Cocker Unchain My Hart')
      case 'find-album':
        return find('Joe Cocker - Unchain My Heart')
      case 'find-artist':
        return find('Joe Cocker')
      case 'find-versions':
        await find('creedence bad moon rising')
        // The titled release holds one version; the discography opens on the next scope.
        if (api.find.state.progress?.nextScope) await api.find.more()
        return
      case 'picker': {
        await find(FIND_QUERY)
        const first = api.find.state.matches[0]
        const listing = first ? api.find.listing(first.release.id) : null
        if (first && listing) {
          api.flow.openListing(first.release, listing)
          api.flow.select(first.file.index)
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
