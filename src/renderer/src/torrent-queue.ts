/*
 * What the song-download queue is doing, readable from anywhere in the app —
 * the titlebar's Downloads button and the dialog's own strip — without the
 * download dialog being open.
 *
 * Eager (it rides in the renderer entry, which has a size budget), so it
 * imports TYPES only from shared/torrent: a value import would drag the whole
 * flow, the cp1251 table and the site scripts into the entry.
 *
 * It asks for nothing but `{ op: 'queue' }`, once shortly after launch (the
 * queue is persisted, so a restart can find paused or finished songs waiting)
 * and then only while something is actually downloading. A refused request —
 * a build without the torrent engine — leaves it quiet: no badge, no toast,
 * no polling.
 */
import { useSyncExternalStore } from 'react'
import type { TorrentJob, TorrentQueue, TorrentResult } from '../../shared/torrent'

export type TorrentQueueKind = 'idle' | 'downloading' | 'paused' | 'ready' | 'attention'

export interface TorrentQueueSummary {
  kind: TorrentQueueKind
  /** The song being worked on (downloading), else the first one that is not done. */
  name: string
  /** 0-100, whole number, for the song being downloaded; 0 otherwise. */
  percent: number
  /** Finished songs waiting to be opened. */
  ready: number
  /** Everything in the queue, finished or not. */
  total: number
}

const IDLE: TorrentQueueSummary = { kind: 'idle', name: '', percent: 0, ready: 0, total: 0 }

/** Whole-number progress of one job; a job of unknown size is never NaN. */
export function torrentJobPercent(job: Pick<TorrentJob, 'done' | 'size'>): number {
  if (!(job.size > 0) || !(job.done > 0)) return 0
  return Math.min(100, Math.floor((job.done / job.size) * 100))
}

const isTransferring = (j: TorrentJob): boolean => j.state === 'downloading' || j.state === 'verifying'

/**
 * Anything the engine is (or is about to be) transferring: the reason to keep polling.
 * A queued song behind a paused or failed one is not about to start: the engine
 * waits for the person, so polling it would only spin. Only a paused or failed
 * song in FRONT of the first queued one holds it up: a finished song whose file
 * went missing is listed after the queue and blocks nothing.
 */
export function torrentQueueIsActive(queue: TorrentQueue | null | undefined): boolean {
  if (!queue || queue.paused) return false
  const jobs = queue.downloads
  if (jobs.some(isTransferring)) return true
  const firstQueued = jobs.findIndex((j) => j.state === 'queued')
  if (firstQueued < 0) return false
  return !jobs.slice(0, firstQueued).some((j) => j.state === 'paused' || j.state === 'error')
}

/** The queue boiled down to what one button can say. */
export function summarizeTorrentQueue(queue: TorrentQueue | null | undefined): TorrentQueueSummary {
  const jobs = queue?.downloads ?? []
  if (!queue || jobs.length === 0) return IDLE
  const ready = jobs.filter((j) => j.state === 'complete').length
  const unfinished = jobs.filter((j) => j.state !== 'complete' && j.state !== 'error')
  const active = jobs.find(isTransferring)
  const base = { ready, total: jobs.length }
  // Paused when the queue says so, and also when a song is paused and nothing is
  // moving behind it, whatever the queue flag says: a queued song waiting behind
  // a paused one must not read as "downloading" at the paused one's percent.
  if (
    unfinished.length > 0 &&
    (queue.paused || (!active && unfinished.some((j) => j.state === 'paused')))
  )
    return { ...base, kind: 'paused', name: unfinished[0].name, percent: 0 }
  if (unfinished.length > 0) {
    const job = active ?? unfinished[0]
    return { ...base, kind: 'downloading', name: job.name, percent: torrentJobPercent(job) }
  }
  if (jobs.some((j) => j.state === 'error')) return { ...base, kind: 'attention', name: '', percent: 0 }
  return { ...base, kind: 'ready', name: '', percent: 0 }
}

const sameSummary = (a: TorrentQueueSummary, b: TorrentQueueSummary): boolean =>
  a.kind === b.kind &&
  a.name === b.name &&
  a.percent === b.percent &&
  a.ready === b.ready &&
  a.total === b.total

const key = (job: TorrentJob): string => `${job.release}#${job.index}`

type QueueRequest = (request: { op: 'queue' }) => Promise<TorrentResult>

export interface TorrentQueueTiming {
  /** Delay before the one launch-time look at the persisted queue. */
  probeMs: number
  /** Gap between looks while a download is running. */
  pollMs: number
}

export class TorrentQueueStore {
  private queue: TorrentQueue | null = null
  private summary: TorrentQueueSummary = IDLE
  private listeners = new Set<() => void>()
  private finished = new Set<(job: TorrentJob) => void>()
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Bumped by publish(): an older in-flight reply must not undo a fresher one. */
  private epoch = 0
  private probed = false
  /** The last look was refused (no engine in this build): poll no more until asked. */
  private failed = false
  private refreshing: Promise<void> | null = null

  constructor(
    private request: QueueRequest,
    private timing: TorrentQueueTiming = { probeMs: 2500, pollMs: 1500 }
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    // The launch-time look is armed until a look has actually happened, so a
    // listener that leaves and returns before it fires (a remount) does not
    // cancel it for good.
    if (!this.probed) this.later(this.timing.probeMs)
    else this.schedule()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.stop()
    }
  }
  getQueue = (): TorrentQueue | null => this.queue
  getSummary = (): TorrentQueueSummary => this.summary

  /** A song finished since the last look (never fired for what was already finished). */
  onFinished(listener: (job: TorrentJob) => void): () => void {
    this.finished.add(listener)
    return () => {
      this.finished.delete(listener)
    }
  }

  /** Look now. Never rejects. */
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    this.probed = true
    const epoch = this.epoch
    const run = async (): Promise<void> => {
      let next: TorrentQueue | null | undefined
      try {
        const result = await this.request({ op: 'queue' })
        if (result.ok) next = (result.data as TorrentQueue | null) ?? { paused: false, downloads: [] }
      } catch {
        next = undefined
      }
      if (epoch !== this.epoch) return
      this.failed = !next // engine absent or unreadable: stay quiet until someone asks again
      if (next) this.set(next)
    }
    this.refreshing = run().finally(() => {
      this.refreshing = null
      this.schedule()
    })
    return this.refreshing
  }

  /** The dialog's own, fresher copy: adopt it and start/stop polling to match. */
  publish(queue: TorrentQueue): void {
    this.probed = true
    this.epoch++
    this.set(queue)
    this.schedule()
  }

  private set(next: TorrentQueue): void {
    this.failed = false
    const before = new Map((this.queue?.downloads ?? []).map((j) => [key(j), j.state]))
    const unchanged = JSON.stringify(next) === JSON.stringify(this.queue)
    if (unchanged) return
    this.queue = next
    const summary = summarizeTorrentQueue(next)
    if (!sameSummary(summary, this.summary)) this.summary = summary
    this.listeners.forEach((f) => f())
    for (const job of next.downloads) {
      const was = before.get(key(job))
      if (job.state === 'complete' && was !== undefined && was !== 'complete')
        this.finished.forEach((f) => f(job))
    }
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.failed && this.listeners.size > 0 && torrentQueueIsActive(this.queue))
      this.later(this.timing.pollMs)
  }
  private later(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      void this.refresh()
    }, ms)
  }
  private stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

/** The app's one queue, asking main through the preload bridge at call time. */
export const torrentQueue = new TorrentQueueStore((request) => window.singz.torrentRequest(request))

/** The button's view of the queue — re-renders only when the summary changes. */
export function useTorrentQueueSummary(store: TorrentQueueStore = torrentQueue): TorrentQueueSummary {
  return useSyncExternalStore(store.subscribe, store.getSummary, store.getSummary)
}
