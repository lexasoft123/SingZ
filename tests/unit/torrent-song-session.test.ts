import { describe, expect, it, vi } from 'vitest'
import { TorrentSongSession, serializeSiteRequests } from '../../src/shared/torrent-song-session'
import {
  TorrentFlow,
  type TorrentFile,
  type TorrentRequest,
  type TorrentResult,
  type TorrentTransport
} from '../../src/shared/torrent'

const ok = (data: unknown): TorrentResult => ({ ok: true, data })
const release = (id: number) => ({ id: String(id), title: `Release ${id}`, size: 1e9, seeders: 100 - id })
const song = (index: number): TorrentFile => ({
  index,
  name: 'Hello.mp3',
  path: `d/${index}/Hello.mp3`,
  size: 5
})
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))
const deferred = <T = void>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

/** A site where release N holds one matching song; `files` can be held per release or made to fail. */
function site(opts: { releases?: number; hold?: Set<string>; fail?: Set<string> } = {}) {
  const calls: TorrentRequest[] = []
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const failing = new Set(opts.fail ?? [])
  const transport: TorrentTransport = async (request) => {
    calls.push(request)
    if (request.op === 'search')
      return ok({
        releases: Array.from({ length: opts.releases ?? 3 }, (_, i) => release(i + 1)),
        nextOffset: 50,
        hasMore: false
      })
    if (request.op === 'files') {
      if (opts.hold?.has(request.release)) {
        const gate = deferred()
        gates.set(request.release, gate)
        await gate.promise
      }
      if (failing.has(request.release)) return { ok: false, error: 'Could not reach RuTracker. Check your connection and try again.' }
      return ok({ files: [song(Number(request.release))] })
    }
    return ok(null)
  }
  return { transport, calls, gates, failing }
}
const filesCalls = (calls: TorrentRequest[]): string[] =>
  calls.filter((c) => c.op === 'files').map((c) => (c as { release: string }).release)

describe('TorrentSongSession', () => {
  it('publishes progress and matches while running and ends with searching false', async () => {
    const s = site()
    const session = new TorrentSongSession(s.transport)
    expect(session.state).toMatchObject({ artist: '', title: '', format: 'mp3', matches: [], progress: null, searching: false, error: null })
    const seen: Array<{ searching: boolean; matches: number; stage?: string }> = []
    session.subscribe(() =>
      seen.push({ searching: session.state.searching, matches: session.state.matches.length, stage: session.state.progress?.stage })
    )
    await session.search(' Artist ', ' Hello ', 'mp3')
    expect(seen[0]).toMatchObject({ searching: true, matches: 0 })
    expect(seen.some((e) => e.searching && e.matches > 0 && e.stage === 'files')).toBe(true)
    expect(session.state).toMatchObject({ artist: 'Artist', title: 'Hello', searching: false, error: null })
    expect(session.state.matches).toHaveLength(3)
    expect(session.state.progress).toMatchObject({ checked: 3, stage: 'idle', stopped: false })
  })

  it('stop ends the batch after the current request with stopped progress and keeps matches', async () => {
    const s = site({ hold: new Set(['2']) })
    const session = new TorrentSongSession(s.transport)
    const run = session.search('Artist', 'Hello', 'mp3')
    await tick()
    await tick()
    expect(session.state.matches).toHaveLength(1)
    session.stop()
    s.gates.get('2')!.resolve()
    await run
    expect(session.state.searching).toBe(false)
    expect(session.state.progress?.stopped).toBe(true)
    expect(session.state.matches.length).toBeGreaterThanOrEqual(1)
    expect(filesCalls(s.calls)).toEqual(['1', '2'])
  })

  it('more continues at the cursor and keeps earlier matches', async () => {
    const s = site({ releases: 12 })
    const session = new TorrentSongSession(s.transport)
    await session.search('Artist', 'Hello', 'mp3')
    expect(session.state.matches).toHaveLength(10)
    expect(session.state.progress?.hasMore).toBe(true)
    await session.more()
    expect(session.state.matches).toHaveLength(12)
    expect(filesCalls(s.calls)).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 1)))
    expect(session.state.progress?.hasMore).toBe(false)
  })

  it('more does nothing before a first search or while searching', async () => {
    const s = site({ hold: new Set(['1']) })
    const session = new TorrentSongSession(s.transport)
    await session.more()
    expect(s.calls).toEqual([])
    const run = session.search('Artist', 'Hello', 'mp3')
    await tick()
    await session.more()
    s.gates.get('1')!.resolve()
    await run
    expect(s.calls.filter((c) => c.op === 'search')).toHaveLength(1)
  })

  it('a transport failure sets error, clears searching and keeps matches; more retries the same release', async () => {
    const s = site({ fail: new Set(['2']) })
    const session = new TorrentSongSession(s.transport)
    await session.search('Artist', 'Hello', 'mp3')
    expect(session.state.searching).toBe(false)
    expect(session.state.error).toBe('Could not reach RuTracker. Check your connection and try again.')
    expect(session.state.matches).toHaveLength(1)
    s.failing.clear()
    await session.more()
    expect(session.state.error).toBeNull()
    expect(session.state.matches).toHaveLength(3)
    expect(filesCalls(s.calls)).toEqual(['1', '2', '2', '3'])
    session.clearError()
    expect(session.state.error).toBeNull()
  })

  it('a second search while one runs: the first run\'s late reports never reach state', async () => {
    const s = site({ releases: 1, hold: new Set(['1']) })
    const session = new TorrentSongSession(s.transport)
    const first = session.search('Old', 'Hello', 'mp3')
    await tick()
    const gate = s.gates.get('1')!
    const second = session.search('New', 'Hello', 'mp3')
    await tick()
    // The first run is still parked on its request; the second is parked behind nothing (hold applies by id).
    const mid = session.state
    gate.resolve()
    await first
    expect(session.state.artist).toBe('New')
    expect(session.state.matches).toEqual(mid.matches)
    s.gates.get('1')?.resolve()
    await second
    expect(session.state.artist).toBe('New')
    expect(session.state.searching).toBe(false)
  })

  it('reset and dispose drop late reports', async () => {
    const s = site({ hold: new Set(['1']) })
    const session = new TorrentSongSession(s.transport)
    const run = session.search('Artist', 'Hello', 'mp3')
    await tick()
    session.reset()
    expect(session.state).toMatchObject({ artist: '', matches: [], progress: null, searching: false, error: null })
    s.gates.get('1')!.resolve()
    await run
    expect(session.state).toMatchObject({ artist: '', matches: [], progress: null, searching: false })
    await session.more()
    expect(session.state.searching).toBe(false)

    const s2 = site({ hold: new Set(['1']) })
    const session2 = new TorrentSongSession(s2.transport)
    const listener = vi.fn()
    session2.subscribe(listener)
    const run2 = session2.search('Artist', 'Hello', 'mp3')
    await tick()
    const before = session2.state
    listener.mockClear()
    session2.dispose()
    s2.gates.get('1')!.resolve()
    await run2
    expect(listener).not.toHaveBeenCalled()
    expect(session2.state).toBe(before)
  })

  it('bad input sets error without throwing', async () => {
    const s = site()
    const session = new TorrentSongSession(s.transport)
    await expect(session.search('Artist', '!!!', 'mp3')).resolves.toBeUndefined()
    expect(session.state.searching).toBe(false)
    expect(session.state.error).toMatch(/Enter an artist and song title/)
    expect(s.calls).toEqual([])
    await session.search('Artist', 'Hello', 'mp3')
    expect(session.state.error).toBeNull()
  })
})

describe('serializeSiteRequests', () => {
  /** Inner transport that records arrival order and holds `files` until released. */
  function held() {
    const arrived: string[] = []
    const gates: Array<ReturnType<typeof deferred>> = []
    const inner: TorrentTransport = async (r) => {
      arrived.push(r.op === 'files' ? `files:${r.release}` : r.op === 'search' ? `search:${r.mode ?? 'release'}` : r.op)
      if (r.op === 'files' || r.op === 'search' || r.op === 'connect') {
        const gate = deferred()
        gates.push(gate)
        await gate.promise
        if ('release' in r && r.release === 'bad') return { ok: false, error: 'boom' }
        if ('release' in r && r.release === 'throw') throw new Error('thrown')
      }
      return ok(r.op)
    }
    return { arrived, gates, inner }
  }

  it('runs overlapping files calls one after the other in call order, and does not delay queue', async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    const a = t({ op: 'files', release: '1' })
    const b = t({ op: 'files', release: '2' })
    const c = t({ op: 'files', release: '3' })
    await tick()
    expect(h.arrived).toEqual(['files:1'])
    const q = await t({ op: 'queue' })
    expect(q).toEqual(ok('queue'))
    expect(await t({ op: 'status' })).toEqual(ok('status'))
    expect(h.arrived).toEqual(['files:1', 'queue', 'status'])
    h.gates[0].resolve()
    await a
    await tick()
    expect(h.arrived.slice(3)).toEqual(['files:2'])
    h.gates[1].resolve()
    await b
    await tick()
    expect(h.arrived.slice(4)).toEqual(['files:3'])
    h.gates[2].resolve()
    expect(await c).toEqual(ok('files'))
  })

  it('a rejected or failed request does not block the next, and results pass through unchanged', async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    const a = t({ op: 'files', release: 'bad' })
    const b = t({ op: 'files', release: 'throw' })
    const c = t({ op: 'files', release: '3' })
    await tick()
    h.gates[0].resolve()
    expect(await a).toEqual({ ok: false, error: 'boom' })
    await tick()
    h.gates[1].resolve()
    await expect(b).rejects.toThrow('thrown')
    await tick()
    expect(h.arrived).toEqual(['files:bad', 'files:throw', 'files:3'])
    h.gates[2].resolve()
    expect(await c).toEqual(ok('files'))
  })

  it("queues release search, connect and logout, but not search with mode 'filename'", async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    void t({ op: 'search', query: 'x' })
    void t({ op: 'connect' })
    void t({ op: 'logout' })
    void t({ op: 'search', query: 'y', mode: 'filename' })
    await tick()
    expect([...h.arrived].sort()).toEqual(['search:filename', 'search:release'])
    for (const op of ['account', 'pause', 'resume', 'cancel', 'start', 'remove', 'consume'] as const) {
      const request = (op === 'start' || op === 'remove' ? { op, release: '1', index: 0 } : { op }) as TorrentRequest
      void t(request)
    }
    await tick()
    expect(h.arrived.slice(2)).toEqual(['account', 'pause', 'resume', 'cancel', 'start', 'remove', 'consume'])
  })
})

describe('serializeSiteRequests: batches and verify (C6)', () => {
  /** Inner transport that holds every request but `queue` until its label is released. */
  function held() {
    const arrived: string[] = []
    const gates = new Map<string, () => void>()
    const inner: TorrentTransport = async (r) => {
      const label = r.op === 'verify' && r.quiet ? 'verify:quiet' : r.op
      arrived.push(label)
      await new Promise<void>((resolve) => gates.set(label, resolve))
      return ok(label)
    }
    const release = async (label: string): Promise<void> => {
      gates.get(label)!()
      await tick()
    }
    return { arrived, release, inner }
  }

  it('lets a batch of title queries and a batch of file lists each hold the slot once, however many fetches they carry', async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    const searches = t({ op: 'searches', queries: [{ query: 'a' }, { query: 'b' }, { query: 'c' }] })
    void t({ op: 'filesMany', releases: ['1', '2', '3', '4', '5'] })
    void t({ op: 'files', release: '9' })
    await tick()
    expect(h.arrived).toEqual(['searches'])
    await h.release('searches')
    expect(await searches).toEqual(ok('searches'))
    expect(h.arrived).toEqual(['searches', 'filesMany'])
    await h.release('filesMany')
    expect(h.arrived).toEqual(['searches', 'filesMany', 'files'])
  })

  it('queues a plain verify behind the request in flight, and lets a quiet one pass beside it', async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    void t({ op: 'filesMany', releases: ['1'] })
    void t({ op: 'verify' })
    const quiet = t({ op: 'verify', quiet: true })
    await tick()
    expect(h.arrived).toEqual(['verify:quiet', 'filesMany'])
    await h.release('verify:quiet')
    expect(await quiet).toEqual(ok('verify:quiet'))
    await h.release('filesMany')
    expect(h.arrived).toEqual(['verify:quiet', 'filesMany', 'verify'])
  })

  it('keeps the sheet in the same line: a check sheet waits for a batch that is out', async () => {
    const h = held()
    const t = serializeSiteRequests(h.inner)
    void t({ op: 'searches', queries: [{ query: 'a' }] })
    void t({ op: 'connect', purpose: 'check' })
    await tick()
    expect(h.arrived).toEqual(['searches'])
    await h.release('searches')
    expect(h.arrived).toEqual(['searches', 'connect'])
  })
})

describe('Songs session beside a real TorrentFlow on one serialized transport', () => {
  it('keeps the flow idle, polling and able to queue a song while a batch is held open', async () => {
    vi.useFakeTimers()
    try {
      const arrived: string[] = []
      const gates = new Map<string, ReturnType<typeof deferred>>()
      const inner: TorrentTransport = async (r) => {
        arrived.push(r.op === 'files' ? `files:${r.release}` : r.op)
        switch (r.op) {
          case 'status':
            return ok(null)
          case 'queue':
            return ok({ paused: false, downloads: [] })
          case 'account':
            return ok({ connected: true })
          case 'search':
            return ok({ releases: [release(1)], nextOffset: 50, hasMore: false })
          case 'files': {
            const gate = deferred()
            gates.set(r.release, gate)
            await gate.promise
            return ok({ files: [song(Number(r.release))] })
          }
          case 'start':
            return ok({ release: r.release, index: r.index, name: 'Hello.mp3', size: 5, done: 0, speed: 0, state: 'queued' })
          default:
            return ok(null)
        }
      }
      const transport = serializeSiteRequests(inner)
      const flow = new TorrentFlow(transport, 'mp3')
      await flow.initialize()
      expect(flow.state.busy).toBe(false)
      const session = new TorrentSongSession(transport)
      const batch = session.search('Artist', 'Hello', 'mp3')
      await vi.advanceTimersByTimeAsync(0)
      expect(session.state.searching).toBe(true)
      expect(arrived.at(-1)).toBe('files:1')
      expect(flow.state.busy).toBe(false)

      const before = arrived.length
      await vi.advanceTimersByTimeAsync(1000)
      expect(arrived.slice(before)).toEqual(['status', 'queue'])
      expect(session.state.searching).toBe(true)

      const match = { release: release(1), file: song(1) }
      const queued = flow.queueSong(match)
      await vi.advanceTimersByTimeAsync(0)
      expect(arrived.filter((a) => a === 'files:1')).toHaveLength(1)
      expect(arrived).not.toContain('start')
      gates.get('1')!.resolve()
      await vi.advanceTimersByTimeAsync(0)
      // The session's request ends first; the flow's re-inspection then runs and is held.
      expect(arrived.filter((a) => a === 'files:1')).toHaveLength(2)
      gates.get('1')!.resolve()
      await queued
      await batch
      expect(arrived).toContain('start')
      expect(flow.state.error).toBeNull()
      expect(session.state.searching).toBe(false)
      flow.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
