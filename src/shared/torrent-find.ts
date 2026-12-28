import type { TorrentFile, TorrentFiles, TorrentFormat, TorrentRelease, TorrentSearch, TorrentTransport, TorrentRequest, TorrentSearchesData, TorrentFilesManyData } from "./torrent";

export interface TorrentFindMatch {
  release: TorrentRelease;
  file: TorrentFile;
  exact: boolean;
  nameHits: number;
  album: string | null;
  parts: string[];
  context: string[];
  track: string;
  trackNo: string | null;
}
export interface TorrentFindProgress {
  checked: number;
  known: number;
  hasMore: boolean;
  stopped: boolean;
  stage: "releases" | "files" | "idle";
  reading: number;
  unreadable: number;
  scope: string;
  nextScope: { query: string; releases: number } | null;
  titleQueries: number;
}
export interface TorrentFindResults {
  matches: TorrentFindMatch[];
  progress: TorrentFindProgress;
}
export interface TorrentFindGroup {
  release: TorrentRelease;
  matches: TorrentFindMatch[];
}

export function torrentFindWords(value: string): string[] {
  return (
    value
      .normalize("NFKD")
      .toLowerCase()
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}
export function torrentFindScopes(query: string): string[][] {
  const tokens = (s: string): string[] => s.match(/[\p{L}\p{N}]+/gu) ?? [];
  const all = tokens(query),
    split = query.search(/\s[-–—]\s/u);
  const scopes =
    split >= 0
      ? [all, tokens(query.slice(0, split))]
      : [
          all,
          ...(all.length >= 3 ? [all.slice(0, 2)] : []),
          ...(all.length >= 2 ? [all.slice(0, 1)] : []),
        ];
  return scopes.filter(
    (s, i) =>
      s.length > 0 &&
      scopes.findIndex((t) => t.join(" ") === s.join(" ")) === i,
  );
}
export function torrentFindMatches(
  q: string[],
  title: string,
  file: TorrentFile,
): boolean {
  const present = new Set(
    torrentFindWords(`${title} ${file.path.replace(/\.[^./]+$/, "")}`),
  );
  return q.length > 0 && q.every((word) => present.has(word));
}
export function torrentCommonRoot(files: TorrentFile[]): string | null {
  if (!files.length) return null;
  const first = files[0].path.split("/");
  return first.length > 1 &&
    files.every(
      (f) => f.path.split("/").length > 1 && f.path.split("/")[0] === first[0],
    )
    ? first[0]
    : null;
}
const D = "(?:\\d{1,2}|[a-d]|[а-г]|[ivx]{1,4})";
const MON =
  "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|январ[ья]|феврал[ья]|марта?|апрел[ья]|ма[йя]|июн[ья]|июл[ья]|августа?|сентябр[ья]|октябр[ья]|ноябр[ья]|декабр[ья])";
const PART = new RegExp(
  "^(?:(?:cd|disc|disk|dvd|lp|side|part|диск|сторона|часть)\\s*[-_.#№]?\\s*" +
    D +
    "(?:\\s*[-–—:.,(\\[].*)?|bonus(?:\\s+(?:tracks?|cd|disc))?|бонус(?:ы|ные\\s+треки)?|" +
    MON +
    "\\.?\\s+\\d{1,2},?\\s+\\d{4}|\\d{1,2}\\s+" +
    MON +
    "\\.?,?\\s+\\d{4}|\\d{4}[-.]\\d{2}[-.]\\d{2}|\\d{2}[-.]\\d{2}[-.]\\d{4})$",
  "iu",
);
const NOISE =
  /^(?:(?:mp3|flac|ape|wav|wv|ogg|aac|m4a|alac|lossless|lossy|audio|music|tracks?|songs?|музыка|аудио|треки|песни|covers?|scans?|artwork|обложки|сканы)|(?:mp3\s*[@_-]?\s*)?(?:96|112|128|160|192|224|256|320)\s*(?:k|kbps|kbit(?:\/s)?|кбит(?:\/с)?)?|(?:mp3\s*)?(?:v0|v2|vbr|cbr))$/iu;
function normalizedFolder(folder: string): string {
  return folder
    .normalize("NFKC")
    .trim()
    .replace(/^(?:\[(.*)\]|\((.*)\)|\{(.*)\})$/u, (_, a, b, c) => a ?? b ?? c)
    .trim()
    .replace(/\s+/gu, " ");
}
export function torrentFilePlace(
  path: string,
  root: string | null,
): { album: string | null; parts: string[]; context: string[] } {
  const folders = path.split("/").slice(0, -1);
  if (root !== null && folders[0] === root) folders.shift();
  const parts: string[] = [];
  for (let i = folders.length - 1; i >= 0; i--) {
    const name = normalizedFolder(folders[i]);
    if (NOISE.test(name)) continue;
    if (PART.test(name)) {
      parts.unshift(folders[i]);
      continue;
    }
    return {
      album: folders[i],
      parts,
      context: folders
        .slice(0, i)
        .filter((f) => !NOISE.test(normalizedFolder(f))),
    };
  }
  return { album: null, parts, context: [] };
}
export function torrentAlbumLabel(
  path: string,
  root: string | null,
): string | null {
  const { album, parts } = torrentFilePlace(path, root);
  return [album, ...parts].filter(Boolean).join(" · ") || null;
}
export function torrentAlbumContext(
  path: string,
  root: string | null,
): string | null {
  return torrentFilePlace(path, root).context.join(" › ") || null;
}
const LEAD = /^\s*\d{1,3}(?:[-.]\d{1,3})?[\s\-–—._)\]]/u;
const TRACK_NO_STRICT =
  /^\s*((?:\d{1,2}[-.])?\d{1,3})(?:\s*[-–—_)\]]+\s*|\.\s+|\.(?=[^\d\s])|(?<=^\s*0\d)\s+)(?=\S)/u;
const TRACK_NO_LOOSE =
  /^\s*((?:\d{1,2}[-.])?\d{1,3})(?:\s*[-–—_)\]]+\s*|\.\s+|\.(?=[^\d\s])|\s+)(?=\S)/u;
export function torrentNumberedFolder(names: string[]): boolean {
  return (
    names.length >= 3 &&
    names.filter((n) => LEAD.test(n)).length / names.length >= 0.8
  );
}
export function torrentTrackTitle(
  name: string,
  numbered = false,
): { title: string; trackNo: string | null } {
  const base = name.replace(/\.[^.]+$/, "");
  const match = base.match(numbered ? TRACK_NO_LOOSE : TRACK_NO_STRICT);
  return {
    title: (match ? base.slice(match[0].length) : base).trim(),
    trackNo: match?.[1] ?? null,
  };
}
export function findReleaseMatches(
  q: string[],
  release: TorrentRelease,
  files: TorrentFile[],
  format: TorrentFormat,
): TorrentFindMatch[] {
  const root = torrentCommonRoot(files),
    title = new Set(torrentFindWords(release.title));
  const remaining = q.filter((w) => !title.has(w));
  const folders = new Map<string, string[]>();
  for (const f of files) {
    const dir = f.path.slice(0, f.path.lastIndexOf("/") + 1);
    const list = folders.get(dir) ?? [];
    list.push(f.name);
    folders.set(dir, list);
  }
  const matches = files
    .filter(
      (f) =>
        (format !== "mp3" || /\.mp3$/i.test(f.name)) &&
        torrentFindMatches(q, release.title, f),
    )
    .map((file) => {
      const basename = new Set(
        torrentFindWords(file.name.replace(/\.[^.]+$/, "")),
      );
      const nameHits = q.filter((w) => basename.has(w)).length;
      const numbered = torrentNumberedFolder(
        folders.get(file.path.slice(0, file.path.lastIndexOf("/") + 1)) ?? [],
      );
      const place = torrentFilePlace(file.path, root),
        track = torrentTrackTitle(file.name, numbered);
      return {
        release,
        file,
        exact: remaining.length > 0 && remaining.every((w) => basename.has(w)),
        nameHits,
        ...place,
        track: track.title,
        trackNo: track.trackNo,
      };
    });
  if (matches.length) {
    const max = Math.max(...matches.map((m) => m.nameHits)),
      min = Math.min(...matches.map((m) => m.nameHits));
    for (const m of matches)
      if (m.nameHits === max && max > min && max >= Math.ceil(q.length / 2))
        m.exact = true;
  }
  return matches;
}
export function groupFindMatches(
  matches: TorrentFindMatch[],
): TorrentFindGroup[] {
  const groups = new Map<string, TorrentFindGroup>();
  for (const m of matches) {
    const group = groups.get(m.release.id) ?? {
      release: m.release,
      matches: [],
    };
    group.matches.push(m);
    groups.set(m.release.id, group);
  }
  for (const g of groups.values())
    g.matches.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        a.file.path.localeCompare(b.file.path, undefined, { numeric: true }),
    );
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.matches.some((m) => m.exact)) -
        Number(a.matches.some((m) => m.exact)) ||
      b.release.seeders - a.release.seeders ||
      a.release.id.localeCompare(b.release.id),
  );
}

type Scope = { words: string[]; releases: TorrentRelease[]; offset: number; hasMore: boolean }

/** A bounded, resumable search over ordered title scopes. */
export class TorrentFinder {
  private scopes: Scope[]
  private current = 0
  private loaded = false
  private checked = new Set<string>()
  private unreadable = new Set<string>()
  private failures = new Map<string, number>()
  private known = new Set<string>()
  private matches: TorrentFindMatch[] = []
  private listings = new Map<string, TorrentFiles>()
  private stopped = false
  private stage: TorrentFindProgress['stage'] = 'idle'
  private reading = 0
  private titleQueries = 0
  private words: string[]

  constructor(private transport: TorrentTransport, readonly query: string, private format: TorrentFormat) {
    this.words = torrentFindWords(query)
    if (!this.words.length || query.length > 195)
      throw new Error('Enter an artist, track or album (up to 195 characters).')
    this.scopes = torrentFindScopes(query).map(words => ({ words, releases: [], offset: 0, hasMore: false }))
  }
  cancel(): void { this.stopped = true }
  listing(release: string): TorrentFiles | null { return this.listings.get(release) ?? null }
  private pending(scope: Scope): TorrentRelease[] {
    return scope.releases.filter(r => !this.checked.has(r.id) && !this.unreadable.has(r.id))
  }
  private titleQuery(scope: Scope): string {
    return scope.words.join(' ') + (this.format === 'mp3' ? ' mp3' : '')
  }
  private rank(releases: TorrentRelease[]): TorrentRelease[] {
    const hits = (r: TorrentRelease): number => { const words = new Set(torrentFindWords(r.title)); return this.words.filter(w => words.has(w)).length }
    return [...releases].sort((a, b) => hits(b) - hits(a) || b.seeders - a.seeders || a.id.localeCompare(b.id))
  }
  get results(): TorrentFindResults {
    const scope = this.scopes[this.current]
    const currentPending = scope && (this.pending(scope).length > 0 || scope.hasMore)
    const next = !currentPending && this.loaded ? this.scopes.slice(this.current + 1).find(s => this.pending(s).length > 0 || s.hasMore) : undefined
    return {
      matches: groupFindMatches(this.matches).flatMap(g => g.matches),
      progress: {
        checked: this.checked.size, known: this.known.size,
        hasMore: !this.loaded || !!currentPending || !!next,
        stopped: this.stopped, stage: this.stage, reading: this.reading,
        unreadable: this.unreadable.size, scope: scope?.words.join(' ') ?? '',
        nextScope: next ? { query: next.words.join(' '), releases: this.pending(next).length } : null,
        titleQueries: this.titleQueries
      }
    }
  }
  private async call<T>(request: TorrentRequest): Promise<T> {
    const result = await this.transport(request)
    if (!result.ok) throw new Error(result.error)
    return result.data as T
  }
  private applyPage(scope: Scope, page: TorrentSearch, previous: number): void {
    if (page.hasMore && page.nextOffset <= previous)
      throw new Error('RuTracker did not advance the search page. Try again later.')
    const seen = new Set(scope.releases.map(r => r.id))
    scope.releases.push(...this.rank(page.releases.filter(r => { if (seen.has(r.id)) return false; seen.add(r.id); return true })))
    scope.offset = page.nextOffset
    scope.hasMore = page.hasMore
  }
  private open(scope: Scope): void { for (const release of scope.releases) this.known.add(release.id) }
  async next(report: (r: TorrentFindResults) => void): Promise<TorrentFindResults> {
    this.stopped = false
    let waves = 0
    try {
      if (!this.loaded) {
        this.stage = 'releases'; report(this.results)
        const queries = this.scopes.map(s => ({ query: this.titleQuery(s), offset: 0 }))
        this.titleQueries += queries.length
        const response = await this.call<TorrentSearchesData>({ op: 'searches', queries })
        if (response.results.length !== this.scopes.length) throw new Error('RuTracker returned an incomplete search response.')
        const pages = response.results.map(result => { if (!result.ok) throw new Error(result.error); return result.data })
        for (const page of pages) if (page.hasMore && page.nextOffset <= 0) throw new Error('RuTracker did not advance the search page. Try again later.')
        pages.forEach((page, i) => this.applyPage(this.scopes[i], page, 0))
        this.loaded = true
      }
      while (!this.stopped && this.current < this.scopes.length && waves < 2) {
        const scope = this.scopes[this.current]
        this.open(scope)
        let pending = this.pending(scope)
        if (!pending.length && scope.hasMore) {
          this.stage = 'releases'; this.reading = 0; report(this.results)
          this.titleQueries++
          const response = await this.call<TorrentSearchesData>({ op: 'searches', queries: [{ query: this.titleQuery(scope), offset: scope.offset }] })
          const result = response.results[0]
          if (!result) throw new Error('RuTracker returned an incomplete search response.')
          if (!result.ok) throw new Error(result.error)
          this.applyPage(scope, result.data, scope.offset)
          this.open(scope)
          pending = this.pending(scope)
          if (this.stopped) break
          if (!pending.length && scope.hasMore) continue
        }
        if (!pending.length) {
          if (waves) break
          this.current++
          continue
        }
        const wave = pending.slice(0, 5)
        this.stage = 'files'; this.reading = wave.length; report(this.results)
        const response = await this.call<TorrentFilesManyData>({ op: 'filesMany', releases: wave.map(r => r.id) })
        waves++
        this.reading = 0
        const byId = new Map(response.results.map(r => [r.release, r]))
        let failure: string | null = null
        for (const release of wave) {
          const result = byId.get(release.id)
          if (!result || !result.ok) {
            const error = result && !result.ok ? result.error : 'RuTracker returned an incomplete file-list response.'
            if (/no supported audio files/i.test(error)) { this.checked.add(release.id); continue }
            const tries = (this.failures.get(release.id) ?? 0) + 1
            this.failures.set(release.id, tries)
            if (tries >= 2) this.unreadable.add(release.id)
            else if (!failure) failure = error
            continue
          }
          this.checked.add(release.id)
          const files = this.format === 'mp3' ? result.data.files.filter(f => /\.mp3$/i.test(f.name)) : result.data.files
          this.listings.set(release.id, { ...result.data, files })
          this.matches.push(...findReleaseMatches(this.words, release, result.data.files, this.format))
        }
        report(this.results)
        if (failure) throw new Error(failure)
      }
    } finally {
      this.stage = 'idle'; this.reading = 0
    }
    return this.results
  }
}
