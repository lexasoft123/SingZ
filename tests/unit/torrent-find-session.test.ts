import { TorrentFlow } from '../../src/shared/torrent'
import { serializeSiteRequests } from '../../src/shared/torrent-song-session'
import { describe, expect, it, vi } from 'vitest'
import { TorrentFindSession } from '../../src/shared/torrent-find-session'
import type { TorrentTransport } from '../../src/shared/torrent'

type Request = { op: 'searches'; queries: { query: string }[] } | { op: 'filesMany'; releases: string[] }
const ok = (data: unknown) => ({ ok: true as const, data })
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise<unknown>(r => { resolve = r }); return { promise, resolve } }
function site(count = 12) {
  const calls: Request[] = [], gates: ReturnType<typeof deferred>[] = []
  let hold = false, fail = false
  const transport = (async (request: Request) => {
    calls.push(request)
    if (request.op === 'searches') return ok({ results: request.queries.map((q, i) => ok({ releases: i ? [] : Array.from({ length: count }, (_, n) => ({ id: String(n), title: q.query, seeders: count - n, size: 1 })), hasMore: false, nextOffset: 50 })) })
    if (hold) { const g = deferred(); gates.push(g); await g.promise }
    if (fail) return { ok: false, error: 'network' }
    return ok({ results: request.releases.map(id => ({ release: id, ...ok({ name: 'Root', total: 1, files: [{ index: 0, name: '01 - Song.mp3', path: 'Root/01 - Song.mp3', size: 1 }] }) })) })
  }) as unknown as TorrentTransport
  return { transport, calls, gates, setHold: (v: boolean) => { hold = v }, setFail: (v: boolean) => { fail = v } }
}

describe('TorrentFindSession', () => {
  it('publishes progress, preserves matches for more and caches listings', async () => {
    const s = site(); const session = new TorrentFindSession(s.transport); const seen: string[] = []
    session.subscribe(() => seen.push(session.state.progress?.stage ?? 'new'))
    await session.search('  Artist  ', 'mp3')
    expect(session.state).toMatchObject({ query: 'Artist', searching: false, error: null, progress: { checked: 10, stage: 'idle' } })
    expect(seen).toContain('releases'); expect(seen).toContain('files')
    expect(session.state.matches).toHaveLength(10)
    expect(session.listing('0')?.files).toHaveLength(1)
    await session.more()
    expect(session.state.matches).toHaveLength(12)
  })
  it('stops after the in-flight wave and more resumes without duplicating', async () => {
    const s = site(); s.setHold(true); const session = new TorrentFindSession(s.transport)
    const pending = session.search('Artist', 'all'); await tick()
    expect(session.state.progress).toMatchObject({ stage: 'files', reading: 5 })
    await session.more(); session.stop(); s.setHold(false); s.gates[0].resolve(null); await pending
    expect(session.state.progress).toMatchObject({ checked: 5, stopped: true, stage: 'idle' })
    await session.more(); expect(session.state.matches).toHaveLength(12)
  })
  it('preserves completed waves when a whole request fails and retries on more', async () => {
    const s = site(); s.setHold(true); const session = new TorrentFindSession(s.transport)
    const pending = session.search('Artist', 'all'); await tick(); s.gates[0].resolve(null); await tick()
    s.setFail(true); s.gates[1].resolve(null); await pending
    expect(session.state).toMatchObject({ searching: false, error: 'network', progress: { checked: 5 } })
    expect(session.state.matches).toHaveLength(5)
    s.setHold(false); s.setFail(false); await session.more()
    expect(session.state).toMatchObject({ searching: false, error: null, progress: { checked: 12 } })
    session.clearError(); expect(session.state.error).toBeNull()
  })
  it('replacing a search discards late results; reset and dispose suppress late reports', async () => {
    const s = site(1); s.setHold(true); const session = new TorrentFindSession(s.transport)
    const old = session.search('Old', 'all'); await tick()
    const next = session.search('New', 'mp3'); await tick()
    s.gates[0].resolve(null); await old
    expect(session.state).toMatchObject({ query: 'New', searching: true, matches: [] })
    session.reset(); s.gates[1].resolve(null); await next
    expect(session.state).toMatchObject({ query: '', searching: false, matches: [] })
    const notify = vi.fn(); session.subscribe(notify); const last = session.search('Last', 'mp3'); await tick()
    session.dispose(); notify.mockClear(); s.gates[2].resolve(null); await last
    expect(notify).not.toHaveBeenCalled()
  })
  it('reports invalid input without calling the transport', async () => {
    const s = site(); const session = new TorrentFindSession(s.transport)
    await session.search('!!!', 'mp3')
    expect(session.state.error).toBe('Enter an artist, track or album (up to 195 characters).')
    expect(s.calls).toEqual([])
  })
})

describe('real flow with a serialized finder', () => {
  it('can add, poll and pause while a file-list wave holds the site slot', async () => {
    vi.useFakeTimers()
    const gate = deferred()
    let wave = 0
    const calls: string[] = []
    const releases = Array.from({ length: 6 }, (_, i) => ({ id: String(i), title: 'Artist', size: 1, seeders: 10 - i }))
    const track = { index: 0, name: '01 - Song.mp3', path: 'Root/01 - Song.mp3', size: 5 }
    let downloads: import('../../src/shared/torrent').TorrentJob[] = []
    let paused = false
    const engine: TorrentTransport = async request => {
      calls.push(request.op)
      switch (request.op) {
        case 'searches': return ok({ results: request.queries.map(() => ok({ releases, nextOffset: 50, hasMore: false })) })
        case 'filesMany':
          if (++wave === 2) await gate.promise
          return ok({ results: request.releases.map(release => ({ release, ...ok({ name: 'Root', total: 1, files: [track] }) })) })
        case 'account': return ok({ connected: true })
        case 'status': return ok(downloads[0] ?? null)
        case 'queue': return ok({ paused, downloads: [...downloads] })
        case 'start': {
          const job: import('../../src/shared/torrent').TorrentJob = { release: request.release, index: request.index, name: track.name, size: track.size, done: 0, speed: 0, state: 'queued', error: null }
          downloads = [job]; return ok(job)
        }
        case 'pause': paused = true; return ok(downloads[0] ?? null)
        default: throw new Error(`Unexpected operation: ${request.op}`)
      }
    }
    const transport = serializeSiteRequests(engine)
    const flow = new TorrentFlow(transport)
    const session = new TorrentFindSession(transport)
    try {
      await flow.initialize()
      const search = session.search('Artist', 'all')
      for (let i = 0; i < 50 && wave < 2; i++) await Promise.resolve()
      expect(wave).toBe(2)
      expect(session.state.matches).toHaveLength(5)
      const match = session.state.matches[0]
      const busy: boolean[] = []
      const unsubscribe = flow.subscribe(() => busy.push(flow.state.busy))
      const added = flow.addMatch(match)
      expect(flow.state.busy).toBe(false)
      expect(await added).toBe(true)
      expect(busy).not.toContain(true)
      expect(flow.state.queue.downloads).toHaveLength(1)
      const queuesBefore = calls.filter(op => op === 'queue').length
      await vi.advanceTimersByTimeAsync(1000)
      expect(calls.filter(op => op === 'queue').length).toBeGreaterThan(queuesBefore)
      await flow.control('pause')
      expect(paused).toBe(true)
      expect(flow.state.queue.paused).toBe(true)
      expect(session.state.searching).toBe(true)
      expect(calls).not.toContain('files')
      unsubscribe()
      gate.resolve(null)
      await search
      expect(session.state.matches).toHaveLength(6)
    } finally {
      gate.resolve(null)
      flow.dispose()
      session.dispose()
      vi.useRealTimers()
    }
  })
})
