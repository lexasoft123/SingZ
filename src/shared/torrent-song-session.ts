import type { TorrentFormat, TorrentRequest, TorrentResult, TorrentTransport } from './torrent'
import {
  TorrentSongFinder,
  type TorrentSongMatch,
  type TorrentSongProgress,
  type TorrentSongResults
} from './torrent-song-search'

export interface TorrentSongSessionState {
  artist: string
  title: string
  format: TorrentFormat
  matches: TorrentSongMatch[]
  progress: TorrentSongProgress | null
  searching: boolean
  error: string | null
}

const initial = (): TorrentSongSessionState => ({
  artist: '',
  title: '',
  format: 'mp3',
  matches: [],
  progress: null,
  searching: false,
  error: null
})

/** A Songs search that owns its finder, so a batch never holds TorrentFlow's busy lock. */
export class TorrentSongSession {
  state: TorrentSongSessionState = initial()
  private finder: TorrentSongFinder | null = null
  private listeners = new Set<() => void>()
  private token = 0
  private disposed = false
  constructor(private transport: TorrentTransport) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private update(next: Partial<TorrentSongSessionState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...next }
    this.listeners.forEach((f) => f())
  }
  /** Start over with a new artist/title/format. Cancels a running batch. */
  async search(artist: string, title: string, format: TorrentFormat): Promise<void> {
    this.finder?.cancel()
    this.finder = null
    const token = ++this.token
    artist = artist.trim()
    title = title.trim()
    this.update({
      artist,
      title,
      format,
      matches: [],
      progress: null,
      searching: true,
      error: null
    })
    try {
      this.finder = new TorrentSongFinder(this.transport, artist, title, format)
    } catch (error) {
      this.update({ searching: false, error: message(error) })
      return
    }
    await this.run(this.finder, token)
  }
  /** Next batch of the same search. No-op while searching or before a first search. */
  async more(): Promise<void> {
    if (this.state.searching || !this.finder || this.disposed) return
    const token = ++this.token
    this.update({ searching: true, error: null })
    await this.run(this.finder, token)
  }
  /** Ask the running batch to stop after its current request. */
  stop(): void {
    this.finder?.cancel()
  }
  /** Cancel and forget everything (format change, sign-out). */
  reset(): void {
    this.finder?.cancel()
    ++this.token
    this.finder = null
    this.update(initial())
  }
  clearError(): void {
    this.update({ error: null })
  }
  dispose(): void {
    this.finder?.cancel()
    ++this.token
    this.disposed = true
    this.listeners.clear()
  }
  private async run(finder: TorrentSongFinder, token: number): Promise<void> {
    const publish = (next: Partial<TorrentSongSessionState>): void => {
      if (token === this.token) this.update(next)
    }
    const report = (r: TorrentSongResults): void =>
      publish({ matches: r.matches, progress: r.progress })
    try {
      const done = await finder.next(report)
      publish({ matches: done.matches, progress: done.progress, searching: false })
    } catch (error) {
      const r = finder.results
      publish({ matches: r.matches, progress: r.progress, searching: false, error: message(error) })
    }
  }
}

const message = (error: unknown): string => String(error instanceof Error ? error.message : error)

/** FIFO for the site's single request slot: files, filesMany, searches, connect, logout, verify unless quiet,
 *  and search unless mode is 'filename'. A batch (searches, filesMany) holds the slot once, however many fetches it carries.
 *  Everything else (status, queue, start, pause, resume, cancel, remove, consume, account, a quiet verify) passes straight through. */
export function serializeSiteRequests(transport: TorrentTransport): TorrentTransport {
  let tail: Promise<unknown> = Promise.resolve()
  const queued = (r: TorrentRequest): boolean =>
    r.op === 'files' ||
    r.op === 'filesMany' ||
    r.op === 'searches' ||
    r.op === 'connect' ||
    r.op === 'logout' ||
    (r.op === 'verify' && !r.quiet) ||
    (r.op === 'search' && r.mode !== 'filename')
  return (request) => {
    if (!queued(request)) return transport(request)
    const run = tail.then(
      () => transport(request),
      () => transport(request)
    )
    tail = run.catch(() => undefined)
    return run as Promise<TorrentResult>
  }
}
