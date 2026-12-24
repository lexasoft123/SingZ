import * as fs from 'fs'
import * as path from 'path'
import { TorrentFlow, type TorrentJob, type TorrentRequest } from '../../src/shared/torrent'
import { TorrentFindSession } from '../../src/shared/torrent-find-session'
import {
  createFixtureTransport,
  fixtureScript,
  type TorrentFixtureApi,
  type TorrentFixtureScenario
} from '../src/ui/TorrentFixture'

const SCENARIOS: TorrentFixtureScenario[] = [
  'signed-out',
  'expired',
  'challenge',
  'challenge-unfinished',
  'challenge-signed-out',
  'verify-signed-out',
  'unconfirmed',
  'idle',
  'find-searching',
  'find-results',
  'find-empty',
  'find-album',
  'find-artist',
  'find-versions',
  'picker',
  'queue',
  'failed',
  'ready',
  'importing'
]
const QUEUE_SIZE: Record<TorrentFixtureScenario, number> = {
  'signed-out': 0,
  expired: 2,
  challenge: 2,
  'challenge-unfinished': 2,
  'challenge-signed-out': 2,
  'verify-signed-out': 0,
  unconfirmed: 0,
  idle: 0,
  'find-searching': 1,
  'find-results': 3,
  'find-empty': 1,
  'find-album': 1,
  'find-artist': 1,
  'find-versions': 1,
  picker: 0,
  queue: 3,
  failed: 2,
  ready: 3,
  importing: 3
}
const EXPIRED = 'Your RuTracker session has expired. Sign in again.'
const CHALLENGE = 'RuTracker is checking the browser. Open the check to continue.'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function drive(scenario: TorrentFixtureScenario) {
  const transport = createFixtureTransport(scenario)
  const flow = new TorrentFlow(transport, 'mp3')
  const find = new TorrentFindSession(transport)
  const api = {
    flow,
    find,
    setTab: jest.fn(),
    setQuery: jest.fn(),
    importSong: jest.fn()
  }
  return { transport, flow, find, api: api as typeof api & TorrentFixtureApi }
}

type Searches = { data: { results: Array<{ ok: true; data: { releases: { id: string; title: string; seeders: number }[]; hasMore: boolean } }> } }
type FilesMany = {
  data: { results: Array<{ release: string; ok: boolean; error?: string; data?: { name: string; total: number; files: { index: number; name: string; path: string; size: number }[] } }> }
}
const titles = async (t: ReturnType<typeof createFixtureTransport>, query: string): Promise<Searches['data']['results'][0]['data']> =>
  ((await t({ op: 'searches', queries: [{ query }] })) as unknown as Searches).data.results[0].data

describe('torrent fixture transport', () => {
  it.each(SCENARIOS)('%s answers status, queue and account', async (scenario) => {
    const t = createFixtureTransport(scenario)
    const account = await t({ op: 'account' })
    expect(account).toEqual({ ok: true, data: { connected: scenario !== 'signed-out' } })
    const queue = await t({ op: 'queue' })
    expect(queue.ok && (queue.data as { downloads: unknown[] }).downloads).toHaveLength(
      QUEUE_SIZE[scenario]
    )
    const status = await t({ op: 'status' })
    expect(status.ok).toBe(true)
    expect(t.asked.map((r) => r.op)).toEqual(['account', 'queue', 'status'])
  })

  it('answers verify in every scenario, as the scenario says the site would', async () => {
    const answer = async (scenario: TorrentFixtureScenario) => createFixtureTransport(scenario)({ op: 'verify' })
    for (const scenario of SCENARIOS.filter((s) => !['signed-out', 'verify-signed-out', 'unconfirmed', 'challenge', 'challenge-unfinished', 'challenge-signed-out'].includes(s)))
      expect(await answer(scenario)).toEqual({ ok: true, data: { connected: true, state: 'signed-in' } })
    expect(await answer('signed-out')).toEqual({ ok: true, data: { connected: false, state: 'signed-out' } })
    // the cookie says connected, the site says no
    expect(await createFixtureTransport('verify-signed-out')({ op: 'account' })).toEqual({ ok: true, data: { connected: true } })
    expect(await answer('verify-signed-out')).toEqual({ ok: true, data: { connected: false, state: 'signed-out' } })
    expect(await answer('unconfirmed')).toEqual({ ok: true, data: { connected: false, state: 'unknown' } })
    expect(await answer('challenge')).toEqual({ ok: false, error: CHALLENGE })
    expect(await answer('challenge-unfinished')).toEqual({ ok: false, error: CHALLENGE })
    expect(await answer('challenge-signed-out')).toEqual({ ok: false, error: CHALLENGE })
  })

  it('expired fails every site request until connect, then succeeds', async () => {
    const t = createFixtureTransport('expired')
    const ask = (): Promise<unknown>[] => [
      t({ op: 'search', query: 'x' }),
      t({ op: 'searches', queries: [{ query: 'bad moon rising' }] }),
      t({ op: 'files', release: '6100100' }),
      t({ op: 'filesMany', releases: ['6100100'] })
    ]
    for (const r of await Promise.all(ask())) expect(r).toEqual({ ok: false, error: EXPIRED })
    expect(await t({ op: 'connect' })).toEqual({ ok: true, data: { connected: true, state: 'signed-in', blocked: [] } })
    for (const r of await Promise.all(ask())) expect((r as { ok: boolean }).ok).toBe(true)
  })

  it('challenge fails verify, searches and file lists with the check message until connect', async () => {
    const t = createFixtureTransport('challenge')
    const ask = (): Promise<unknown>[] => [
      t({ op: 'verify' }),
      t({ op: 'searches', queries: [{ query: 'Joe Cocker' }] }),
      t({ op: 'filesMany', releases: ['6100100'] })
    ]
    for (const r of await Promise.all(ask())) expect(r).toEqual({ ok: false, error: CHALLENGE })
    await t({ op: 'connect', purpose: 'check', title: 'RuTracker check' })
    for (const r of await Promise.all(ask())) expect((r as { ok: boolean }).ok).toBe(true)
  })

  it('challenge-unfinished: the check ends on a page that proves nothing, so the site stays in the way', async () => {
    const t = createFixtureTransport('challenge-unfinished')
    const ask = (): Promise<unknown>[] => [
      t({ op: 'verify' }),
      t({ op: 'searches', queries: [{ query: 'Joe Cocker' }] }),
      t({ op: 'filesMany', releases: ['6100100'] })
    ]
    for (const r of await Promise.all(ask())) expect(r).toEqual({ ok: false, error: CHALLENGE })
    // a check answers unconfirmed, as often as it is opened, and clears nothing
    for (let i = 0; i < 2; i++) {
      expect(await t({ op: 'connect', purpose: 'check', title: 'RuTracker check' })).toEqual({
        ok: true,
        data: { connected: true, state: 'unknown', blocked: [] }
      })
      for (const r of await Promise.all(ask())) expect(r).toEqual({ ok: false, error: CHALLENGE })
    }
    // signing in is a different sheet and does clear it
    expect(await t({ op: 'connect', purpose: 'signIn' })).toEqual({
      ok: true,
      data: { connected: true, state: 'signed-in', blocked: [] }
    })
    for (const r of await Promise.all(ask())) expect((r as { ok: boolean }).ok).toBe(true)
  })

  it('challenge-signed-out: the check finishes but the cookie lapsed, so it ends signed out until a sign-in', async () => {
    const t = createFixtureTransport('challenge-signed-out')
    const ask = (): Promise<unknown>[] => [
      t({ op: 'searches', queries: [{ query: 'Joe Cocker' }] }),
      t({ op: 'filesMany', releases: ['6100100'] })
    ]
    for (const r of await Promise.all(ask())) expect(r).toEqual({ ok: false, error: CHALLENGE })
    expect(await t({ op: 'account' })).toEqual({ ok: true, data: { connected: true } })
    expect(await t({ op: 'connect', purpose: 'check', title: 'RuTracker check' })).toEqual({
      ok: true,
      data: { connected: false, state: 'signed-out', blocked: [] }
    })
    // the cookie is gone: the account says so, and a check says signed out too
    expect(await t({ op: 'account' })).toEqual({ ok: true, data: { connected: false } })
    expect(await t({ op: 'verify' })).toEqual({ ok: true, data: { connected: false, state: 'signed-out' } })
    expect(await t({ op: 'connect', purpose: 'signIn' })).toEqual({
      ok: true,
      data: { connected: true, state: 'signed-in', blocked: [] }
    })
    for (const r of await Promise.all(ask())) expect((r as { ok: boolean }).ok).toBe(true)
  })

  describe('title search behaves like the site: every query word, less mp3, is in the title', () => {
    const count = async (query: string): Promise<number> =>
      (await titles(createFixtureTransport('idle'), query)).releases.length
    it.each([
      // words the live site answered (from the live sample)
      ['Joe Cocker First We Take Manhattan', 0],
      ['Joe Cocker', 23],
      ['Joe Cocker mp3', 23],
      ['Joe Cocker Unchain My Heart', 1],
      ['bad moon rising', 2],
      ['bad moon rising mp3', 2],
      ['creedence bad moon rising', 1],
      ['creedence', 4],
      ['Mad Dogs & Englishmen', 1],
      ['Mad Dogs Englishmen', 1],
      ['Кино группа крови', 1],
      ['кино mp3', 2],
      ['', 0],
      ['mp3', 0]
    ])('%s returns %i releases', async (query, expected) => {
      expect(await count(query)).toBe(expected)
    })

    it('lists releases by seeders, and pages by 50', async () => {
      const page = await titles(createFixtureTransport('idle'), 'Joe Cocker')
      expect(page.releases.map((r) => r.seeders)).toEqual([...page.releases.map((r) => r.seeders)].sort((a, b) => b - a))
      expect(page.hasMore).toBe(false)
      expect(page.releases.every((r) => /^[1-9][0-9]{0,11}$/.test(r.id))).toBe(true)
    })

    it('answers several queries at once, in order, and the old single search the same way', async () => {
      const t = createFixtureTransport('idle')
      const many = (await t({
        op: 'searches',
        queries: [{ query: 'Joe Cocker First We Take Manhattan' }, { query: 'Joe Cocker' }, { query: 'Joe' }]
      })) as unknown as Searches
      expect(many.data.results.map((r) => r.data.releases.length)).toEqual([0, 23, 23])
      const one = await t({ op: 'search', query: 'Joe Cocker', offset: 0, mode: 'release' })
      expect((one as { data: { releases: unknown[] } }).data.releases).toHaveLength(23)
    })
  })

  describe('file lists carry real folder trees', () => {
    const listOf = async (t: ReturnType<typeof createFixtureTransport>, ids: string[]) =>
      ((await t({ op: 'filesMany', releases: ids })) as unknown as FilesMany).data.results

    it('every path starts with the release root and ends in the file name', async () => {
      const t = createFixtureTransport('idle')
      const releases = (await titles(t, 'Joe Cocker')).releases
      const results = await listOf(t, releases.slice(0, 6).map((r) => r.id))
      for (const r of results.filter((x) => x.ok)) {
        const listing = r.data!
        expect(listing.files.length).toBeGreaterThan(0)
        for (const f of listing.files) {
          expect(f.path.startsWith(listing.name + '/')).toBe(true)
          expect(f.path.endsWith('/' + f.name)).toBe(true)
        }
        expect(listing.total).toBe(listing.files.reduce((sum, f) => sum + f.size, 0))
        expect(listing.files.map((f) => f.index)).toEqual(listing.files.map((_, i) => i))
      }
    })

    it('the discography holds the paths the finder rules are tested on', async () => {
      const t = createFixtureTransport('idle')
      const [cocker] = await listOf(t, ['6100100'])
      const paths = cocker.data!.files.map((f) => f.path)
      expect(paths).toEqual(
        expect.arrayContaining([
          'JOE COCKER - DISCOGRAPHY/SINGLES/1999 - First We Take Manhattan/01. First We Take Manhattan.mp3',
          'JOE COCKER - DISCOGRAPHY/SINGLES/1999 - First We Take Manhattan/02. Love Made a Promise.mp3',
          'JOE COCKER - DISCOGRAPHY/COMPILATIONS/2006 - Gold, 2CD/CD 2/16. First We Take Manhattan.mp3',
          'JOE COCKER - DISCOGRAPHY/ORIGINAL CD/1987 - Unchain My Heart/05. Isolation.mp3',
          'JOE COCKER - DISCOGRAPHY/ORIGINAL CD/1987 - Unchain My Heart/11. With a Little Help from My Friends.mp3',
          'JOE COCKER - DISCOGRAPHY/LIVE/1971 - Mad Dogs & Englishmen (4 versions)/1970 - Mad Dogs & Englishmen. The Complete Fillmore East Concerts (LE, 2006), 6CD/March 27, 1970/CD 1 - Set 1/01. Honky Tonk Women.mp3'
        ])
      )
      const [creedence] = await listOf(t, ['6100107'])
      const green = creedence.data!.files.filter((f) => f.name === '05 - Bad Moon Rising.mp3' || f.name === '05. Bad Moon Rising.mp3')
      // four editions of one album share its name and differ only in the folders above it
      expect(green.filter((f) => /\/1969 - Green River\//.test(f.path)).length).toBeGreaterThanOrEqual(5)
      expect(creedence.data!.files.map((f) => f.name)).toEqual(
        expect.arrayContaining(['10 Lodi.mp3', '11 Hey Tonight.mp3', "12 Lookin' Out My Back Door.mp3"])
      )
    })

    it('a release with no audio answers the engine\'s own error, and the others still succeed', async () => {
      const t = createFixtureTransport('idle')
      const results = await listOf(t, ['6100128', '6100100'])
      expect(results[0]).toEqual({ release: '6100128', ok: false, error: 'This release has no supported audio files' })
      expect(results[1].ok).toBe(true)
      expect(results.map((r) => r.release)).toEqual(['6100128', '6100100'])
    })

    it('a Cyrillic release lists its Cyrillic folders', async () => {
      const t = createFixtureTransport('idle')
      const album = (await titles(t, 'Кино группа крови')).releases[0]
      const [listing] = await listOf(t, [album.id])
      expect(listing.data!.files[0].path).toBe('Кино - Группа крови (1988) MP3/1988 - Группа крови/Диск 1/01 - Группа крови.mp3')
    })

    it('invented queue releases still list generic files', async () => {
      const t = createFixtureTransport('queue')
      const r = (await t({ op: 'files', release: '6300001' })) as { ok: true; data: { files: unknown[] } }
      expect(r.ok).toBe(true)
      expect(r.data.files.length).toBeGreaterThan(5)
    })
  })

  it('find-searching holds the title request and the file lists until release()', async () => {
    for (const request of [
      { op: 'searches', queries: [{ query: 'Joe Cocker' }] },
      { op: 'filesMany', releases: ['6100100'] }
    ] as TorrentRequest[]) {
      // release() lets go of everything for good, so each request gets its own transport
      const t = createFixtureTransport('find-searching')
      let settled = false
      const pending = t(request).then((r) => {
        settled = true
        return r
      })
      await tick()
      expect(settled).toBe(false)
      t.release()
      expect((await pending).ok).toBe(true)
      expect(settled).toBe(true)
    }
  })

  it('importing holds consume until release()', async () => {
    const t = createFixtureTransport('importing')
    const queue = await t({ op: 'queue' })
    const complete = (queue as { data: { downloads: TorrentJob[] } }).data.downloads.find(
      (j) => j.state === 'complete'
    )!
    let settled = false
    const pending = t({ op: 'consume', release: complete.release, index: complete.index }).then(
      (r) => {
        settled = true
        return r
      }
    )
    await tick()
    expect(settled).toBe(false)
    t.release()
    const result = await pending
    expect(result).toEqual({
      ok: true,
      data: { path: expect.any(String), name: complete.name, size: complete.size }
    })
  })

  it('records every request in asked', async () => {
    const t = createFixtureTransport('idle')
    const requests: TorrentRequest[] = [
      { op: 'account' },
      { op: 'verify', quiet: true },
      { op: 'searches', queries: [{ query: 'a' }, { query: 'b', offset: 0 }] },
      { op: 'filesMany', releases: ['6100100'] },
      { op: 'search', query: 'a', offset: 0, mode: 'release' },
      { op: 'files', release: '6100100' }
    ]
    for (const r of requests) await t(r)
    expect(t.asked).toEqual(requests)
  })

  it('the downloading job advances 2% per status call', async () => {
    const t = createFixtureTransport('queue')
    const a = (await t({ op: 'status' })) as { data: TorrentJob }
    const b = (await t({ op: 'status' })) as { data: TorrentJob }
    expect(a.data.state).toBe('downloading')
    expect(a.data.speed).toBeGreaterThan(0)
    expect(b.data.done - a.data.done).toBeCloseTo(a.data.size * 0.02, -1)
  })

  it('keeps the queue consistent across start, pause, resume and remove', async () => {
    const t = createFixtureTransport('idle')
    const names = async () =>
      ((await t({ op: 'queue' })) as { data: { downloads: TorrentJob[] } }).data.downloads
    const first = (await t({ op: 'start', release: '6100100', index: 3 })) as { data: TorrentJob }
    expect(first.data.state).toBe('downloading')
    const second = (await t({ op: 'start', release: '6100107', index: 4 })) as { data: TorrentJob }
    expect(second.data.state).toBe('queued')
    expect((await names()).map((j) => j.state)).toEqual(['downloading', 'queued'])
    await t({ op: 'pause' })
    expect((await names()).map((j) => j.state)).toEqual(['paused', 'downloading'])
    await t({ op: 'resume' })
    expect((await names()).map((j) => j.state)).toEqual(['queued', 'downloading'])
    await t({ op: 'remove', release: '6100107', index: 4 })
    expect((await names()).map((j) => j.state)).toEqual(['downloading'])
  })

  it('start answers with the file the file list showed, so a remembered index is checkable', async () => {
    const t = createFixtureTransport('idle')
    const listing = ((await t({ op: 'files', release: '6100107' })) as { data: { files: { index: number; name: string; size: number }[] } }).data
    const file = listing.files[4]
    const started = (await t({ op: 'start', release: '6100107', index: file.index })) as { data: TorrentJob }
    expect(started.data).toMatchObject({ name: file.name, size: file.size, release: '6100107', index: file.index })
  })

  it('failed carries the engine error text; find-results already queues the first match', async () => {
    const failed = createFixtureTransport('failed')
    const q = ((await failed({ op: 'queue' })) as { data: { downloads: TorrentJob[] } }).data
    expect(q.downloads[0]).toMatchObject({
      state: 'error',
      error: 'Torrent download failed. Check your connection or free space, then resume'
    })
    const results = createFixtureTransport('find-results')
    const rq = ((await results({ op: 'queue' })) as { data: { downloads: TorrentJob[] } }).data
    const matchJob = rq.downloads.find((j) => j.release === '6100100' && /First We Take Manhattan/.test(j.name))
    expect(matchJob).toBeDefined()
    // the job is the file the list holds at that index
    const listing = ((await results({ op: 'files', release: '6100100' })) as { data: { files: { index: number; name: string; size: number; path: string }[] } }).data
    expect(listing.files[matchJob!.index]).toMatchObject({ name: matchJob!.name, size: matchJob!.size })
    expect(listing.files[matchJob!.index].path).toMatch(/\/SINGLES\/1999 - First We Take Manhattan\//)
  })
})

describe('fixtureScript', () => {
  async function run(scenario: TorrentFixtureScenario) {
    const d = drive(scenario)
    await d.flow.initialize()
    await fixtureScript(scenario)(d.api)
    return d
  }
  const end = (d: ReturnType<typeof drive>): void => {
    d.flow.dispose()
    d.find.dispose()
  }

  it('has no script effects for scenarios without one', async () => {
    for (const scenario of ['signed-out', 'idle', 'verify-signed-out', 'unconfirmed'] as const) {
      const d = drive(scenario)
      await fixtureScript(scenario)(d.api)
      expect(d.api.setTab).not.toHaveBeenCalled()
      expect(d.api.setQuery).not.toHaveBeenCalled()
      expect(d.find.state.progress).toBeNull()
      end(d)
    }
  })

  it('challenge-signed-out: the search meets the check like challenge does', async () => {
    const d = await run('challenge-signed-out')
    expect(d.api.setQuery).toHaveBeenCalledWith('Joe Cocker')
    expect(d.find.state.error).toBe(CHALLENGE)
    end(d)
  })

  it('challenge-unfinished: the search meets the check like challenge does', async () => {
    const d = await run('challenge-unfinished')
    expect(d.api.setQuery).toHaveBeenCalledWith('Joe Cocker')
    expect(d.find.state.error).toBe(CHALLENGE)
    end(d)
  })

  it('expired: the search fails with the session error', async () => {
    const d = await run('expired')
    expect(d.api.setQuery).toHaveBeenCalledWith('bad moon rising')
    expect(d.find.state.error).toBe(EXPIRED)
    end(d)
  })

  it('challenge: the search fails with the check message', async () => {
    const d = await run('challenge')
    expect(d.api.setQuery).toHaveBeenCalledWith('Joe Cocker')
    expect(d.find.state.error).toBe(CHALLENGE)
    end(d)
  })

  it('find-results: the discography answers and the first match is already queued', async () => {
    const d = await run('find-results')
    expect(d.api.setQuery).toHaveBeenCalledWith('Joe Cocker First We Take Manhattan')
    expect(d.find.state.searching).toBe(false)
    expect(d.find.state.error).toBeNull()
    expect(d.find.state.matches.length).toBeGreaterThanOrEqual(5)
    expect(d.find.state.matches.some((m) => m.exact)).toBe(true)
    expect(d.find.state.progress).toMatchObject({ checked: 10, known: 23, hasMore: true })
    const queuedMatch = d.find.state.matches.find((m) =>
      d.flow.state.queue.downloads.some((j) => j.release === m.release.id && j.index === m.file.index)
    )
    expect(queuedMatch?.file.path).toMatch(/SINGLES\/1999 - First We Take Manhattan\/01\./)
    end(d)
  })

  it('find-empty: a finished batch with no matches and more to check', async () => {
    const d = await run('find-empty')
    expect(d.find.state.matches).toEqual([])
    expect(d.find.state.searching).toBe(false)
    expect(d.find.state.progress?.checked).toBeGreaterThan(0)
    expect(d.find.state.progress?.hasMore).toBe(true)
    end(d)
  })

  it('find-searching: stays searching until release()', async () => {
    const d = drive('find-searching')
    await d.flow.initialize()
    const script = fixtureScript('find-searching')(d.api)
    await tick()
    await tick()
    expect(d.find.state.searching).toBe(true)
    d.transport.release()
    await script
    expect(d.find.state.searching).toBe(false)
    expect(d.find.state.matches.length).toBeGreaterThan(0)
    end(d)
  })

  it('find-album: the titled album release answers first', async () => {
    const d = await run('find-album')
    expect(d.api.setQuery).toHaveBeenCalledWith('Joe Cocker - Unchain My Heart')
    expect(d.find.state.matches.length).toBeGreaterThan(0)
    expect(d.find.state.matches.every((m) => m.release.id === '6100114')).toBe(true)
    end(d)
  })

  it('find-artist: every file of each release answers, ten releases at a time', async () => {
    const d = await run('find-artist')
    expect(d.find.state.progress).toMatchObject({ checked: 10, known: 23, hasMore: true })
    expect(d.find.state.matches.length).toBeGreaterThan(20)
    expect(d.find.state.matches.some((m) => m.exact)).toBe(false)
    end(d)
  })

  it('find-versions: the discography adds the other editions of the song', async () => {
    const d = await run('find-versions')
    const green = d.find.state.matches.filter((m) => m.album === '1969 - Green River' && m.track === 'Bad Moon Rising')
    expect(green.length).toBeGreaterThanOrEqual(5)
    expect(new Set(green.map((m) => m.context.join(' › '))).size).toBe(green.length)
    end(d)
  })

  it('picker: a release is opened with a file selected, and no site request', async () => {
    const d = drive('picker')
    await d.flow.initialize()
    await fixtureScript('picker')(d.api)
    expect(d.flow.state.view).toBe('files')
    expect(d.flow.state.listing?.files.length).toBeGreaterThan(10)
    expect(d.flow.state.selected).toBe(d.find.state.matches[0].file.index)
    expect(d.transport.asked.filter((r) => r.op === 'files')).toHaveLength(0)
    end(d)
  })

  it.each(['queue', 'failed', 'ready'] as const)('%s opens the downloads tab', async (scenario) => {
    const d = await run(scenario)
    expect(d.api.setTab).toHaveBeenCalledWith('downloads')
    end(d)
  })

  it('importing: imports the first complete job', async () => {
    const d = await run('importing')
    expect(d.api.setTab).toHaveBeenCalledWith('downloads')
    expect(d.api.importSong).toHaveBeenCalledTimes(1)
    const job = d.api.importSong.mock.calls[0][0] as TorrentJob
    expect(job.state).toBe('complete')
    expect(job).toEqual(d.flow.state.queue.downloads.find((j) => j.state === 'complete'))
    end(d)
  })
})

describe('fixture source', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/ui/TorrentFixture.ts'), 'utf8')
  it('has neither the catalog entry text nor a URL', () => {
    expect(source).not.toContain('Search RuTracker')
    expect(source).not.toMatch(/https?:\/\//i)
    expect(source).not.toMatch(/rutracker\.org/i)
  })
  it('imports the flow and session as types only', () => {
    expect(source).not.toMatch(/^import \{[^}]*\} from '\.\.\/\.\.\/\.\.\/src\/shared\/torrent-find-session'/m)
    expect(source).toMatch(/import type \{[\s\S]*TorrentFlow[\s\S]*\} from/)
    expect(source).toMatch(/import type \{ TorrentFindSession \}/)
  })
})
