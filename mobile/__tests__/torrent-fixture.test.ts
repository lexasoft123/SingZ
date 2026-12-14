import * as fs from 'fs'
import * as path from 'path'
import { TorrentFlow, type TorrentJob, type TorrentRequest } from '../../src/shared/torrent'
import { TorrentSongSession } from '../../src/shared/torrent-song-session'
import {
  createFixtureTransport,
  fixtureScript,
  type TorrentFixtureApi,
  type TorrentFixtureScenario
} from '../src/ui/TorrentFixture'

const SCENARIOS: TorrentFixtureScenario[] = [
  'signed-out',
  'expired',
  'idle',
  'songs-searching',
  'songs-results',
  'songs-empty',
  'releases',
  'picker',
  'queue',
  'failed',
  'ready',
  'importing'
]
const QUEUE_SIZE: Record<TorrentFixtureScenario, number> = {
  'signed-out': 0,
  expired: 2,
  idle: 0,
  'songs-searching': 1,
  'songs-results': 3,
  'songs-empty': 1,
  releases: 0,
  picker: 0,
  queue: 3,
  failed: 2,
  ready: 3,
  importing: 3
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function drive(scenario: TorrentFixtureScenario) {
  const transport = createFixtureTransport(scenario)
  const flow = new TorrentFlow(transport, 'mp3')
  const songs = new TorrentSongSession(transport)
  const api = {
    flow,
    songs,
    setTab: jest.fn(),
    setKind: jest.fn(),
    setArtist: jest.fn(),
    setTitle: jest.fn(),
    setQuery: jest.fn(),
    importSong: jest.fn()
  }
  return { transport, flow, songs, api: api as typeof api & TorrentFixtureApi }
}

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

  it('expired fails search and files until connect, then succeeds', async () => {
    const t = createFixtureTransport('expired')
    const message = 'Your RuTracker session has expired. Sign in again.'
    expect(await t({ op: 'search', query: 'x' })).toEqual({ ok: false, error: message })
    expect(await t({ op: 'files', release: '6100100' })).toEqual({ ok: false, error: message })
    expect(await t({ op: 'connect' })).toEqual({ ok: true, data: { connected: true } })
    expect((await t({ op: 'search', query: 'x' })).ok).toBe(true)
    expect((await t({ op: 'files', release: '6100100' })).ok).toBe(true)
  })

  it('releases and picker return 50 seeder-sorted releases and 20 mp3 files', async () => {
    for (const scenario of ['releases', 'picker'] as const) {
      const t = createFixtureTransport(scenario)
      const search = await t({ op: 'search', query: 'creedence' })
      const data = (search as { data: { releases: { id: string; seeders: number }[]; hasMore: boolean } })
        .data
      expect(data.releases).toHaveLength(50)
      expect(data.hasMore).toBe(true)
      expect(data.releases.every((r) => /^[1-9][0-9]{0,11}$/.test(r.id))).toBe(true)
      expect(data.releases.map((r) => r.seeders)).toEqual(
        [...data.releases.map((r) => r.seeders)].sort((a, b) => b - a)
      )
      const files = await t({ op: 'files', release: data.releases[0].id })
      const listing = (files as { data: { files: { name: string }[] } }).data
      expect(listing.files).toHaveLength(20)
      expect(listing.files.every((f) => f.name.endsWith('.mp3'))).toBe(true)
      expect(listing.files.some((f) => /[Ѐ-ӿ]/.test(f.name))).toBe(true)
    }
  })

  it('songs scenarios return 23 releases; matches only where scripted', async () => {
    const results = createFixtureTransport('songs-results')
    const search = await results({ op: 'search', query: 'Joe Cocker mp3' })
    const releases = (search as { data: { releases: { id: string }[] } }).data.releases
    expect(releases).toHaveLength(23)
    const hit = (t: ReturnType<typeof createFixtureTransport>, id: string) =>
      t({ op: 'files', release: id }).then((r) =>
        (r as { data: { files: { name: string }[] } }).data.files.some((f) =>
          /First We Take Manhattan/.test(f.name)
        )
      )
    const flags = await Promise.all(releases.slice(0, 5).map((r) => hit(results, r.id)))
    expect(flags).toEqual([true, false, true, false, false])
    const empty = createFixtureTransport('songs-empty')
    for (const r of releases.slice(0, 5)) expect(await hit(empty, r.id)).toBe(false)
  })

  it('songs-searching holds files until release()', async () => {
    const t = createFixtureTransport('songs-searching')
    let settled = false
    const pending = t({ op: 'files', release: '6100100' }).then((r) => {
      settled = true
      return r
    })
    await tick()
    expect(settled).toBe(false)
    expect(t.asked).toEqual([{ op: 'files', release: '6100100' }])
    t.release()
    expect((await pending).ok).toBe(true)
    expect(settled).toBe(true)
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

  it('failed carries the engine error text; songs-results already queues the first match', async () => {
    const failed = createFixtureTransport('failed')
    const q = ((await failed({ op: 'queue' })) as { data: { downloads: TorrentJob[] } }).data
    expect(q.downloads[0]).toMatchObject({
      state: 'error',
      error: 'Torrent download failed. Check your connection or free space, then resume'
    })
    const results = createFixtureTransport('songs-results')
    const rq = ((await results({ op: 'queue' })) as { data: { downloads: TorrentJob[] } }).data
    expect(rq.downloads.some((j) => j.release === '6100100' && /First We Take Manhattan/.test(j.name))).toBe(true)
  })
})

describe('fixtureScript', () => {
  it('has no script effects for scenarios without one', async () => {
    for (const scenario of ['signed-out', 'idle'] as const) {
      const d = drive(scenario)
      await fixtureScript(scenario)(d.api)
      expect(d.api.setTab).not.toHaveBeenCalled()
      expect(d.api.setKind).not.toHaveBeenCalled()
      d.flow.dispose()
      d.songs.dispose()
    }
  })

  it('expired: the release search fails with the session error', async () => {
    const d = drive('expired')
    await d.flow.initialize()
    await fixtureScript('expired')(d.api)
    expect(d.api.setKind).toHaveBeenCalledWith('release')
    expect(d.api.setQuery).toHaveBeenCalledWith('bad moon rising')
    expect(d.flow.state.error).toBe('Your RuTracker session has expired. Sign in again.')
    d.flow.dispose()
    d.songs.dispose()
  })

  it('songs-results: finds matches and the first is already queued', async () => {
    const d = drive('songs-results')
    await d.flow.initialize()
    await fixtureScript('songs-results')(d.api)
    expect(d.api.setKind).toHaveBeenCalledWith('song')
    expect(d.api.setArtist).toHaveBeenCalledWith('Joe Cocker')
    expect(d.api.setTitle).toHaveBeenCalledWith('First We Take Manhattan')
    expect(d.songs.state.searching).toBe(false)
    expect(d.songs.state.error).toBeNull()
    expect(d.songs.state.matches.length).toBeGreaterThanOrEqual(2)
    const first = d.songs.state.matches[0]
    expect(
      d.flow.state.queue.downloads.some(
        (j) => j.release === first.release.id && j.index === first.file.index
      )
    ).toBe(true)
    d.flow.dispose()
    d.songs.dispose()
  })

  it('songs-empty: a finished search with no matches', async () => {
    const d = drive('songs-empty')
    await d.flow.initialize()
    await fixtureScript('songs-empty')(d.api)
    expect(d.songs.state.matches).toEqual([])
    expect(d.songs.state.searching).toBe(false)
    expect(d.songs.state.progress?.checked).toBeGreaterThan(0)
    d.flow.dispose()
    d.songs.dispose()
  })

  it('songs-searching: stays searching until release()', async () => {
    const d = drive('songs-searching')
    await d.flow.initialize()
    const script = fixtureScript('songs-searching')(d.api)
    await tick()
    await tick()
    expect(d.songs.state.searching).toBe(true)
    d.transport.release()
    await script
    expect(d.songs.state.searching).toBe(false)
    expect(d.songs.state.matches.length).toBeGreaterThan(0)
    d.flow.dispose()
    d.songs.dispose()
  })

  it('releases: 50 results with more available', async () => {
    const d = drive('releases')
    await d.flow.initialize()
    await fixtureScript('releases')(d.api)
    expect(d.flow.state.releases).toHaveLength(50)
    expect(d.flow.state.hasMore).toBe(true)
    d.flow.dispose()
    d.songs.dispose()
  })

  it('picker: a release is chosen with file 3 selected', async () => {
    const d = drive('picker')
    await d.flow.initialize()
    await fixtureScript('picker')(d.api)
    expect(d.flow.state.view).toBe('files')
    expect(d.flow.state.listing?.files).toHaveLength(20)
    expect(d.flow.state.selected).toBe(3)
    d.flow.dispose()
    d.songs.dispose()
  })

  it.each(['queue', 'failed', 'ready'] as const)('%s opens the downloads tab', async (scenario) => {
    const d = drive(scenario)
    await d.flow.initialize()
    await fixtureScript(scenario)(d.api)
    expect(d.api.setTab).toHaveBeenCalledWith('downloads')
    d.flow.dispose()
    d.songs.dispose()
  })

  it('importing: imports the first complete job', async () => {
    const d = drive('importing')
    await d.flow.initialize()
    await fixtureScript('importing')(d.api)
    expect(d.api.setTab).toHaveBeenCalledWith('downloads')
    expect(d.api.importSong).toHaveBeenCalledTimes(1)
    const job = d.api.importSong.mock.calls[0][0] as TorrentJob
    expect(job.state).toBe('complete')
    expect(job).toEqual(d.flow.state.queue.downloads.find((j) => j.state === 'complete'))
    d.flow.dispose()
    d.songs.dispose()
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
    expect(source).not.toMatch(/^import \{[^}]*\} from '\.\.\/\.\.\/\.\.\/src\/shared\/torrent-song-session'/m)
    expect(source).toMatch(/import type \{[\s\S]*TorrentFlow[\s\S]*\} from/)
    expect(source).toMatch(/import type \{ TorrentSongSession \}/)
  })
})
