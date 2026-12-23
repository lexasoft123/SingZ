import { expect, it } from 'vitest'
import { TorrentFlow, type TorrentJob, type TorrentTransport } from '../../src/shared/torrent'
import { TorrentSongFinder, torrentSongMatches } from '../../src/shared/torrent-song-search'
import cases from '../shared/torrent/flow-cases.json'

const ok = (data: unknown) => ({ ok: true as const, data })

it('pins Unicode artist-song matching across Rust and TypeScript', () => {
  for (const test of cases.songNames)
    expect(torrentSongMatches({ ...test, index: 0, size: 2 }, test.title)).toBe(test.matches)
})

it('pins format, deduplication, cursor, batching and seeder order across both flows', async () => {
  const test = cases.batches
  const offsets: number[] = []
  const inspections: string[] = []
  const finder = new TorrentSongFinder(async (request) => {
    if (request.op === 'search') {
      expect(request.query).toBe(test.query)
      offsets.push(request.offset ?? 0)
      const page = test.pages[offsets.length - 1]
      return ok({ ...page, releases: page.ids.map(id => ({ id: `${id}`, title: 'Release', seeders: id, size: 0 })) })
    }
    if (request.op === 'files') {
      inspections.push(request.release)
      return ok({ files: test.files })
    }
    throw new Error('Search must not transfer a song')
  }, test.artist, test.title, 'mp3')
  for (const checked of test.expectedChecked)
    expect((await finder.next(() => {})).progress.checked).toBe(checked)
  expect(finder.results.progress.hasMore).toBe(false)
  expect(offsets).toEqual(test.offsets)
  expect(inspections).toEqual(test.expectedInspections)
  expect(finder.results.matches.map(match => match.release.id)).toEqual(test.expectedMatchOrder)
  expect(finder.results.matches.every(match => match.file.index === 1)).toBe(true)
})

it('agrees on the initial page, sign-in and logout transitions', async () => {
  for (const test of cases.flow) {
    let connected = test.connected
    const job: TorrentJob | null = test.queued
      ? { release: '7', name: 'Song.wav', index: 0, size: 12, done: 0, speed: 0, state: 'paused' }
      : null
    const transport: TorrentTransport = async ({ op }) => {
      if (op === 'status') return ok(job)
      if (op === 'queue') return ok({ paused: true, downloads: job ? [job] : [] })
      if (op === 'connect') connected = true
      if (op === 'logout') connected = false
      return ok({ connected })
    }
    const flow = new TorrentFlow(transport)
    try {
      await flow.initialize()
      expect(flow.state.view).toBe(test.initial)
      expect(flow.state.searchKind).toBe('song')
      expect(flow.state.format).toBe('all')
      await flow.connect()
      expect(flow.state.view).toBe(test.connectedView)
      await flow.logout()
      expect(flow.state.view).toBe(test.loggedOutView)
      expect(flow.state.connected).toBe(false)
    } finally { flow.dispose() }
  }
})
