import type { TorrentFiles, TorrentFormat, TorrentTransport } from './torrent'
import { TorrentFinder, type TorrentFindMatch, type TorrentFindProgress, type TorrentFindResults } from './torrent-find'

export interface TorrentFindSessionState {
  query: string
  format: TorrentFormat
  matches: TorrentFindMatch[]
  progress: TorrentFindProgress | null
  searching: boolean
  error: string | null
}
const initial = (): TorrentFindSessionState => ({ query: '', format: 'mp3', matches: [], progress: null, searching: false, error: null })
const message = (error: unknown): string => String(error instanceof Error ? error.message : error)

export class TorrentFindSession {
  state: TorrentFindSessionState = initial()
  private finder: TorrentFinder | null = null
  private listeners = new Set<() => void>()
  private token = 0
  private disposed = false
  constructor(private transport: TorrentTransport) {}
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  private update(next: Partial<TorrentFindSessionState>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...next }
    this.listeners.forEach(f => f())
  }
  listing(release: string): TorrentFiles | null { return this.finder?.listing(release) ?? null }
  async search(query: string, format: TorrentFormat): Promise<void> {
    if (this.disposed) return
    this.finder?.cancel()
    this.finder = null
    const token = ++this.token
    query = query.trim()
    this.update({ query, format, matches: [], progress: null, searching: true, error: null })
    try { this.finder = new TorrentFinder(this.transport, query, format) }
    catch (error) { this.update({ searching: false, error: message(error) }); return }
    await this.run(this.finder, token)
  }
  async more(): Promise<void> {
    if (this.state.searching || !this.finder || this.disposed) return
    const token = ++this.token
    this.update({ searching: true, error: null })
    await this.run(this.finder, token)
  }
  stop(): void { this.finder?.cancel() }
  reset(): void { this.finder?.cancel(); ++this.token; this.finder = null; this.update(initial()) }
  clearError(): void { this.update({ error: null }) }
  dispose(): void { this.finder?.cancel(); ++this.token; this.disposed = true; this.listeners.clear() }
  private async run(finder: TorrentFinder, token: number): Promise<void> {
    const publish = (next: Partial<TorrentFindSessionState>): void => { if (token === this.token) this.update(next) }
    const report = (r: TorrentFindResults): void => publish({ matches: r.matches, progress: r.progress })
    try {
      const done = await finder.next(report)
      publish({ matches: done.matches, progress: done.progress, searching: false })
    } catch (error) {
      const r = finder.results
      publish({ matches: r.matches, progress: r.progress, searching: false, error: message(error) })
    }
  }
}
