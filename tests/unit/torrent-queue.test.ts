/*
 * The download queue as the titlebar sees it: boiled down to one state, read
 * once at launch, polled only while something transfers, and silent when the
 * build has no torrent engine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TorrentQueueStore,
  summarizeTorrentQueue,
  torrentJobPercent,
  torrentQueueIsActive
} from '../../src/renderer/src/torrent-queue'
import type { TorrentJob, TorrentQueue, TorrentResult } from '../../src/shared/torrent'

const job = (patch: Partial<TorrentJob> = {}): TorrentJob => ({
  release: '1001',
  index: 0,
  name: 'First We Take Manhattan.mp3',
  size: 1000,
  done: 0,
  speed: 0,
  state: 'queued',
  ...patch
})
const queue = (downloads: TorrentJob[], paused = false): TorrentQueue => ({ paused, downloads })

describe('summarizing the queue', () => {
  it('is idle when nothing was ever added', () => {
    expect(summarizeTorrentQueue(null).kind).toBe('idle')
    expect(summarizeTorrentQueue(queue([])).kind).toBe('idle')
  })
  it('reports the song being downloaded and its whole-number progress', () => {
    const s = summarizeTorrentQueue(
      queue([job({ state: 'downloading', done: 425, name: 'a.mp3' }), job({ release: '2', name: 'b.mp3' })])
    )
    expect(s).toMatchObject({ kind: 'downloading', name: 'a.mp3', percent: 42, total: 2, ready: 0 })
  })
  it('never shows NaN or more than 100% for an odd size', () => {
    expect(torrentJobPercent({ done: 5, size: 0 })).toBe(0)
    expect(torrentJobPercent({ done: 5000, size: 1000 })).toBe(100)
    expect(summarizeTorrentQueue(queue([job({ state: 'downloading', size: 0 })])).percent).toBe(0)
  })
  it('says paused when the whole queue is paused, even with a half-done song', () => {
    expect(summarizeTorrentQueue(queue([job({ state: 'downloading', done: 500 })], true)).kind).toBe('paused')
    expect(summarizeTorrentQueue(queue([job({ state: 'paused' })])).kind).toBe('paused')
  })
  it('counts finished songs as ready and puts a failed one ahead of them', () => {
    const done = job({ state: 'complete', done: 1000 })
    expect(summarizeTorrentQueue(queue([done, { ...done, release: '2' }]))).toMatchObject({ kind: 'ready', ready: 2 })
    expect(summarizeTorrentQueue(queue([done, job({ release: '3', state: 'error' })])).kind).toBe('attention')
  })
  it('keeps downloading ahead of finished songs: the transfer is the live news', () => {
    const s = summarizeTorrentQueue(queue([job({ state: 'complete' }), job({ release: '2', state: 'downloading', done: 100 })]))
    expect(s).toMatchObject({ kind: 'downloading', ready: 1, percent: 10 })
  })
  it('polls only while the engine is transferring or about to', () => {
    expect(torrentQueueIsActive(queue([job({ state: 'downloading' })]))).toBe(true)
    expect(torrentQueueIsActive(queue([job({ state: 'queued' })]))).toBe(true)
    expect(torrentQueueIsActive(queue([job({ state: 'downloading' })], true))).toBe(false)
    expect(torrentQueueIsActive(queue([job({ state: 'complete' }), job({ release: '2', state: 'error' })]))).toBe(false)
    expect(torrentQueueIsActive(null)).toBe(false)
  })
  // A Resume that fails (saved torrent data unreadable) used to leave the engine
  // reporting the queue as running with a paused song in front of a waiting one.
  const stuck = queue([job({ state: 'paused', done: 390, name: 'a.mp3' }), job({ release: '2', name: 'b.mp3' })])
  it('reads a paused song with another waiting behind it as paused, not as a download at its percent', () => {
    expect(summarizeTorrentQueue(stuck)).toMatchObject({ kind: 'paused', name: 'a.mp3', percent: 0, total: 2 })
    // ...but a song that really is moving still wins over a paused one
    expect(
      summarizeTorrentQueue(queue([job({ state: 'paused' }), job({ release: '2', state: 'downloading', done: 250 })]))
    ).toMatchObject({ kind: 'downloading', percent: 25 })
  })
  it('does not poll for a queued song that is stuck behind a paused or failed one', () => {
    expect(torrentQueueIsActive(stuck)).toBe(false)
    expect(torrentQueueIsActive(queue([job({ state: 'error' }), job({ release: '2', state: 'queued' })]))).toBe(false)
    // behind a finished song the next one is about to start: keep looking
    expect(torrentQueueIsActive(queue([job({ state: 'complete' }), job({ release: '2', state: 'queued' })]))).toBe(true)
    // a finished song whose file went missing is listed AFTER the queue and holds nothing up
    expect(
      torrentQueueIsActive(queue([job({ state: 'queued' }), job({ release: '2', state: 'complete' }), job({ release: '3', state: 'error' })]))
    ).toBe(true)
    // and a song that is moving always counts, whatever is waiting
    expect(torrentQueueIsActive(queue([job({ state: 'verifying' }), job({ release: '2', state: 'paused' })]))).toBe(true)
  })
})

describe('the shared queue store', () => {
  const timing = { probeMs: 100, pollMs: 50 }
  let reply: () => TorrentResult
  let asked: Array<{ op: string }>
  const make = (): TorrentQueueStore =>
    new TorrentQueueStore(async (r) => {
      asked.push(r)
      return reply()
    }, timing)
  const ok = (q: TorrentQueue | null): TorrentResult => ({ ok: true, data: q })
  beforeEach(() => {
    vi.useFakeTimers()
    asked = []
    reply = () => ok(queue([]))
  })
  afterEach(() => vi.useRealTimers())

  it('asks nothing until someone listens, then looks once shortly after launch', async () => {
    const store = make()
    await vi.advanceTimersByTimeAsync(1000)
    expect(asked).toEqual([])
    const off = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(99)
    expect(asked).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(asked).toEqual([{ op: 'queue' }])
    // an idle queue is not polled
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked).toHaveLength(1)
    off()
  })
  it('still looks once when its first listener leaves and another arrives before the launch look (a remount)', async () => {
    const store = make()
    const first = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(50)
    first()
    await vi.advanceTimersByTimeAsync(200)
    expect(asked).toEqual([])
    const second = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(100)
    expect(asked).toEqual([{ op: 'queue' }])
    second()
  })
  it('follows a download with polls and stops once it is done', async () => {
    let done = 100
    reply = () => ok(queue([job({ state: done >= 1000 ? 'complete' : 'downloading', done })]))
    const store = make()
    const seen: string[] = []
    const off = store.subscribe(() => seen.push(store.getSummary().kind + ':' + store.getSummary().percent))
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getSummary()).toMatchObject({ kind: 'downloading', percent: 10 })
    done = 600
    await vi.advanceTimersByTimeAsync(50)
    expect(store.getSummary().percent).toBe(60)
    done = 1000
    await vi.advanceTimersByTimeAsync(50)
    expect(store.getSummary().kind).toBe('ready')
    const calls = asked.length
    await vi.advanceTimersByTimeAsync(2000)
    expect(asked).toHaveLength(calls)
    off()
  })
  it('announces a song finishing once, but not songs that were already finished at launch', async () => {
    let state: TorrentJob['state'] = 'downloading'
    reply = () => ok(queue([job({ state: 'complete', release: 'old', name: 'old.mp3' }), job({ state, done: 900 })]))
    const store = make()
    const finished: string[] = []
    store.onFinished((j) => finished.push(j.name))
    const off = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(100)
    expect(finished).toEqual([])
    state = 'complete'
    await vi.advanceTimersByTimeAsync(50)
    await vi.advanceTimersByTimeAsync(50)
    expect(finished).toEqual(['First We Take Manhattan.mp3'])
    off()
  })
  it('stays quiet and stops asking when the build has no engine', async () => {
    reply = () => ({ ok: false, error: 'Torrent engine is not installed. Build it with scripts/vendor-torrent.py.' })
    const store = make()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getSummary().kind).toBe('idle')
    expect(store.getQueue()).toBeNull()
    expect(listener).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked).toHaveLength(1)
    off()
  })
  it('shows Paused and stops polling when a failed resume leaves a song paused with another waiting', async () => {
    reply = () => ok(queue([job({ state: 'paused', done: 390 }), job({ release: '2', name: 'b.mp3' })]))
    const store = make()
    const off = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getSummary().kind).toBe('paused')
    const looks = asked.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(asked).toHaveLength(looks)
    off()
  })
  it('a rejected request is treated the same as a refusal', async () => {
    const store = new TorrentQueueStore(async () => { throw new Error('ipc gone') }, timing)
    const off = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(100)
    expect(store.getSummary().kind).toBe('idle')
    off()
  })
  it('keeps the dialog\'s fresher copy when an older reply lands afterwards', async () => {
    let release!: (r: TorrentResult) => void
    const store = new TorrentQueueStore(
      () => new Promise<TorrentResult>((resolve) => { release = resolve }),
      timing
    )
    const off = store.subscribe(() => {})
    await vi.advanceTimersByTimeAsync(100) // the probe is now in flight
    store.publish(queue([job({ state: 'downloading', done: 800 })]))
    release(ok(queue([job({ state: 'downloading', done: 100 })]))) // the stale answer
    await vi.advanceTimersByTimeAsync(0)
    expect(store.getSummary().percent).toBe(80)
    off()
  })
  it('does not re-notify when a look finds the very same queue', async () => {
    reply = () => ok(queue([job({ state: 'complete' })]))
    const store = make()
    const listener = vi.fn()
    const off = store.subscribe(listener)
    await vi.advanceTimersByTimeAsync(100)
    await store.refresh()
    await store.refresh()
    expect(listener).toHaveBeenCalledTimes(1)
    off()
  })
})
