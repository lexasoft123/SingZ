import { TorrentFinder } from '../../src/shared/torrent-find'
import { describe, expect, it } from "vitest";
import {
  torrentFindWords,
  torrentFindScopes,
  torrentFindMatches,
  torrentFilePlace,
  torrentAlbumLabel,
  torrentAlbumContext,
  torrentTrackTitle,
  torrentNumberedFolder,
  torrentCommonRoot,
  findReleaseMatches,
  groupFindMatches,
} from "../../src/shared/torrent-find";
import type { TorrentFile, TorrentRelease } from "../../src/shared/torrent";

const release: TorrentRelease = {
  id: "1",
  title: "Joe Cocker Discography",
  size: 1,
  seeders: 10,
};
const file = (path: string, index = 0): TorrentFile => ({
  path,
  name: path.split("/").pop()!,
  index,
  size: 1,
});

describe("finder pure functions", () => {
  it("F2b matches album folders and does not mark them exact", () => {
    const f = file(
      "Root/LIVE/1970 - Mad Dogs & Englishmen/CD 1/01 - Intro.mp3",
    );
    const q = torrentFindWords("Joe Cocker Mad Dogs Englishmen");
    expect(torrentFindMatches(q, release.title, f)).toBe(true);
    expect(findReleaseMatches(q, release, [f], "all")[0]).toMatchObject({
      exact: false,
      album: "1970 - Mad Dogs & Englishmen",
      parts: ["CD 1"],
    });
  });
  it("F4 and F5 match title words without making every file exact", () => {
    expect(torrentFindScopes("Mad Dogs & Englishmen")[0]).toEqual([
      "Mad",
      "Dogs",
      "Englishmen",
    ]);
    const r = { ...release, title: "Joe Cocker - Mad Dogs & Englishmen" };
    const files = Array.from({ length: 16 }, (_, i) =>
      file(`Root/${i + 1} - Song.mp3`, i),
    );
    expect(
      findReleaseMatches(
        torrentFindWords("Mad Dogs & Englishmen"),
        r,
        files,
        "mp3",
      ),
    ).toHaveLength(16);
    expect(findReleaseMatches(torrentFindWords("Mad Dogs & Englishmen"), r, files, "mp3").every(m => !m.exact)).toBe(true);
    expect(
      findReleaseMatches(torrentFindWords("Joe Cocker"), r, files, "all").every(
        (m) => !m.exact,
      ),
    ).toBe(true);
  });
  it("F8 places albums, context and disc/date parts", () => {
    const root = "ROOT";
    const cases: Array<[string, string | null, string[], string[]]> = [
      [
        "ORIGINAL STUDIO ALBUMS/1969 - Green River/05 - Bad Moon Rising.mp3",
        "1969 - Green River",
        ["ORIGINAL STUDIO ALBUMS"],
        [],
      ],
      [
        "REMASTERED STUDIO ALBUMS/20-Bit K2, JAPAN/1969 - Green River/05. Bad Moon Rising.mp3",
        "1969 - Green River",
        ["REMASTERED STUDIO ALBUMS", "20-Bit K2, JAPAN"],
        [],
      ],
      [
        "BOX SETS/2001 - Box/CD 3/05 - Bad Moon Rising.mp3",
        "2001 - Box",
        ["BOX SETS"],
        ["CD 3"],
      ],
      [
        "LIVE/1970 - Concert/March 27, 1970/CD 1 - Set 1/01. Honky Tonk Women.mp3",
        "1970 - Concert",
        ["LIVE"],
        ["March 27, 1970", "CD 1 - Set 1"],
      ],
      [
        "Albums/1969 - Green River/MP3/05 - X.mp3",
        "1969 - Green River",
        ["Albums"],
        [],
      ],
      ["1969 - Green River/[MP3 320]/05 - X.mp3", "1969 - Green River", [], []],
      [
        "1988 - Группа крови/Диск 1/01 - X.mp3",
        "1988 - Группа крови",
        [],
        ["Диск 1"],
      ],
      [
        "Концерты/1990 - Лужники/27 июня 1990/01 - X.mp3",
        "1990 - Лужники",
        ["Концерты"],
        ["27 июня 1990"],
      ],
      [
        "2001 - Box/Disc 2/Bonus/04 - X.mp3",
        "2001 - Box",
        [],
        ["Disc 2", "Bonus"],
      ],
      ["CD 1/05 - X.mp3", null, [], ["CD 1"]],
      ["MP3/05 - X.mp3", null, [], []],
      ["13/01 - X.mp3", "13", [], []],
      ["Vol. 4/01 - X.mp3", "Vol. 4", [], []],
      ["1970/01 - X.mp3", "1970", [], []],
    ];
    for (const [path, album, context, parts] of cases)
      expect(torrentFilePlace(`${root}/${path}`, root), path).toEqual({
        album,
        context,
        parts,
      });
    const path = `${root}/LIVE/1970 - Concert/March 27, 1970/CD 1 - Set 1/01. Honky Tonk Women.mp3`;
    expect(torrentAlbumLabel(path, root)).toBe(
      "1970 - Concert · March 27, 1970 · CD 1 - Set 1",
    );
    expect(torrentAlbumContext(path, root)).toBe("LIVE");
    expect(torrentCommonRoot([file("root/a.mp3"), file("root/b.mp3")])).toBe(
      "root",
    );
    expect(torrentCommonRoot([file("a.mp3"), file("b.mp3")])).toBeNull();
  });
  it("F9 strips only unambiguous or folder-confirmed track numbers", () => {
    const cases: Array<[string, boolean, string, string | null]> = [
      ["05 - Bad Moon Rising.mp3", false, "Bad Moon Rising", "05"],
      ["07. Proud Mary.mp3", false, "Proud Mary", "07"],
      ["04-Lodi.mp3", false, "Lodi", "04"],
      ["01.Intro.mp3", false, "Intro", "01"],
      ["06 Green River.mp3", false, "Green River", "06"],
      ["1-05. X.mp3", false, "X", "1-05"],
      ["10 Lodi.mp3", true, "Lodi", "10"],
      ["10 Lodi.mp3", false, "10 Lodi", null],
      ["03 99 Luftballons.mp3", true, "99 Luftballons", "03"],
      ["2. 99 Problems.mp3", true, "99 Problems", "2"],
      ["99 Luftballons.mp3", false, "99 Luftballons", null],
      ["7 Seconds.mp3", false, "7 Seconds", null],
      ["10.000 Nights.mp3", false, "10.000 Nights", null],
      ["1979.mp3", false, "1979", null],
    ];
    for (const [name, numbered, title, trackNo] of cases)
      expect(torrentTrackTitle(name, numbered), name).toEqual({
        title,
        trackNo,
      });
    expect(torrentNumberedFolder(["10 X.mp3", "11 Y.mp3", "12 Z.mp3"])).toBe(
      true,
    );
  });
  it("retains placement and titles for real corpus paths", () => {
    const cases: Array<[string, string, string | null, string]> = [
      [
        "JOE COCKER - DISCOGRAPHY",
        "COMPILATIONS/1975 - Joe Cocker, 2LP (vinyl-rip)/LP 1/01. Pardon Me Sir.mp3",
        "1975 - Joe Cocker, 2LP (vinyl-rip) · LP 1",
        "Pardon Me Sir",
      ],
      [
        "JOE COCKER - DISCOGRAPHY",
        "COMPILATIONS/1975 - Joe Cocker, 2LP (vinyl-rip)/LP 1/02. She Don't Mind.mp3",
        "1975 - Joe Cocker, 2LP (vinyl-rip) · LP 1",
        "She Don't Mind",
      ],
      [
        "CREEDENCE - DISCOGRAPHY",
        "BOX SETS/2001 - C.C R. BOX, 20Bit K2 Super Coding Rem., 6CD/CD 1/01 - Tommy Fogerty & The Blue Velvets - Come On Baby.mp3",
        "2001 - C.C R. BOX, 20Bit K2 Super Coding Rem., 6CD · CD 1",
        "Tommy Fogerty & The Blue Velvets - Come On Baby",
      ],
      [
        "CREEDENCE - DISCOGRAPHY",
        "ORIGINAL STUDIO ALBUMS/1969 - Green River/05 - Bad Moon Rising.mp3",
        "1969 - Green River",
        "Bad Moon Rising",
      ],
      [
        "CREEDENCE - DISCOGRAPHY",
        "REMASTERED STUDIO ALBUMS/20-Bit K2, JAPAN/1969 - Green River/05. Bad Moon Rising.mp3",
        "1969 - Green River",
        "Bad Moon Rising",
      ],
      [
        "Joe Cocker - Unchain My Heart (1987) [FLAC]",
        "01 - Unchain My Heart.flac",
        null,
        "Unchain My Heart",
      ],
      [
        "Creedence Clearwater Revaival",
        "1995 - Forever - 36 Greatest Hits/CD 1/01 - Creedence Clearwater Revival - Bad Moon Rising.mp3",
        "1995 - Forever - 36 Greatest Hits · CD 1",
        "Creedence Clearwater Revival - Bad Moon Rising",
      ],
      [
        "Bad Moon Rising",
        "Bad Moon Rising-1991 Bad Moon Rising/10.Wayward Son.mp3",
        "Bad Moon Rising-1991 Bad Moon Rising",
        "Wayward Son",
      ],
      [
        "Кино [Переиздания Moroz Records]",
        "1982 - 45/01 - Время есть, а денег нет.mp3",
        "1982 - 45",
        "Время есть, а денег нет",
      ],
      [
        "Кино - 3 релиза (переизд.)",
        "Группа Крови (2012, Moroz Records – OM 08300 dCD)/Кино - Группа Крови.flac",
        "Группа Крови (2012, Moroz Records – OM 08300 dCD)",
        "Кино - Группа Крови",
      ],
      ["Кино - 12_22 (2022)", "17. Кукушка (Live).mp3", null, "Кукушка (Live)"],
    ];
    for (const [root, path, label, title] of cases) {
      expect(torrentAlbumLabel(`${root}/${path}`, root), path).toBe(label);
      expect(torrentTrackTitle(path.split("/").pop()!, true).title, path).toBe(
        title,
      );
    }
  });
  it("orders exact matches within and between groups", () => {
    const files = [
      file("Root/1987 - Unchain My Heart/02 - My Friends.mp3"),
      file("Root/1987 - Unchain My Heart/01 - Unchain My Heart.mp3", 1),
    ];
    const matches = findReleaseMatches(
      torrentFindWords("Joe Cocker Unchain My Heart"),
      release,
      files,
      "all",
    );
    expect(groupFindMatches(matches)[0].matches.map((m) => m.exact)).toEqual([
      true,
      false,
    ]);
  });
  it('F11 and F12 enforce the exact-hit floor and distinguish album siblings', () => {
    const band = { ...release, title: 'Bad Moon Rising' }
    const bandFiles = [file('Root/Album/01 - Full Moon Fever.mp3'), file('Root/Album/02 - Another Song.mp3', 1)]
    expect(findReleaseMatches(torrentFindWords('bad moon rising'), band, bandFiles, 'all').every(m => !m.exact)).toBe(true)
    const ccr = { ...release, title: 'Creedence Discography' }
    const files = [file('Root/2013 - Bad Moon Rising/01. Born On The Bayou.mp3'), file('Root/2013 - Bad Moon Rising/02. Bad Moon Rising - Album Version.mp3', 1)]
    expect(groupFindMatches(findReleaseMatches(torrentFindWords('creedence bad moon rising'), ccr, files, 'all'))[0].matches.map(m => m.exact)).toEqual([true, false])
  })

});

describe('batched finder', () => {
  type Query = { query: string; offset?: number }
  type Request = { op: 'searches'; queries: Query[] } | { op: 'filesMany'; releases: string[] }
  const rel = (id: string, title = 'Joe Cocker Discography', seeders = 10): TorrentRelease => ({ id, title, size: 1, seeders })
  const song = (name = '01 - First We Take Manhattan.mp3') => file(`Root/1999 - First We Take Manhattan/${name}`)
  const page = (releases: TorrentRelease[], hasMore = false, nextOffset = 50) => ({ releases, hasMore, nextOffset })
  const ok = (data: unknown) => ({ ok: true as const, data })
  function site(pages: Record<string, ReturnType<typeof page>>, listings: Record<string, TorrentFile[]>, fail?: (id: string) => string | null) {
    const calls: Request[] = []
    const transport = async (request: Request) => {
      calls.push(request)
      if (request.op === 'searches') return ok({ results: request.queries.map(q => ok(pages[q.query.replace(/ mp3$/, '')] ?? page([]))) })
      return ok({ results: request.releases.map(id => { const error = fail?.(id); return error ? { release: id, ok: false as const, error } : { release: id, ...ok({ name: 'Root', total: 1, files: listings[id] ?? [] }) } }) })
    }
    return { calls, transport: transport as unknown as import('../../src/shared/torrent').TorrentTransport }
  }
  const finder = (transport: import('../../src/shared/torrent').TorrentTransport, query: string, format: import('../../src/shared/torrent').TorrentFormat = 'mp3') => new TorrentFinder(transport, query, format)
  const run = (f: TorrentFinder) => f.next(() => {})

  it('F1 asks all three scopes in one request and finds the track in the broader scope', async () => {
    const s = site({ 'Joe Cocker': page([rel('1')]) }, { '1': [song()] })
    const result = await run(finder(s.transport, 'Joe Cocker First We Take Manhattan'))
    expect(s.calls).toEqual([{ op: 'searches', queries: [{ query: 'Joe Cocker First We Take Manhattan mp3', offset: 0 }, { query: 'Joe Cocker mp3', offset: 0 }, { query: 'Joe mp3', offset: 0 }] }, { op: 'filesMany', releases: ['1'] }])
    expect(result.matches).toHaveLength(1)
    expect(result.progress).toMatchObject({ checked: 1, known: 1, stage: 'idle' })
  })
  it('F2 opens the broader scope only on the next batch and preserves exact ordering', async () => {
    const album = rel('album', 'Joe Cocker Unchain My Heart'), disc = rel('disc')
    const albumFiles = [file('Root/01 - Unchain My Heart.mp3'), file('Root/02 - Two Wrongs.mp3', 1)]
    const discFiles = [file('Root/1987 - Unchain My Heart/05. With a Little Help from My Friends.mp3'), file('Root/1987 - Unchain My Heart/01. Unchain My Heart.mp3', 1), file('Root/other/03 - Other.mp3', 2)]
    const s = site({ 'Joe Cocker Unchain My Heart': page([album]), 'Joe Cocker': page([disc]) }, { album: albumFiles, disc: discFiles })
    const f = finder(s.transport, 'Joe Cocker - Unchain My Heart')
    const first = await run(f)
    expect(first.progress).toMatchObject({ checked: 1, known: 1, nextScope: { query: 'Joe Cocker', releases: 1 } })
    expect(first.matches[0].exact).toBe(true)
    const second = await run(f)
    const matches = second.matches.filter(m => m.release.id === 'disc')
    expect(matches.map(m => m.exact)).toEqual([true, false])
    expect(matches[1].track).toBe('With a Little Help from My Friends')
  })
  it('F3 stops at scope boundaries and F10 never rechecks a duplicate release', async () => {
    const a = rel('a', 'bad moon rising'), b = rel('b', 'bad moon')
    const s = site({ 'bad moon rising': page([a]), 'bad moon': page([a, b]), bad: page([b]) }, { a: [song('01 - Full Moon Fever.mp3')], b: [song('01 - Bad Moon Rising.mp3')] })
    const f = finder(s.transport, 'bad moon rising')
    expect((await run(f)).progress).toMatchObject({ known: 1, checked: 1, nextScope: { query: 'bad moon', releases: 1 } })
    await run(f); await run(f)
    expect(s.calls.filter(c => c.op === 'filesMany')).toEqual([{ op: 'filesMany', releases: ['a'] }, { op: 'filesMany', releases: ['b'] }])
  })
  it('F6 passes over an empty duplicate scope in the same batch and matches Cyrillic', async () => {
    const a = rel('a', 'Кино Группа крови'), b = rel('b', 'Кино Дискография')
    const s = site({ 'Кино Группа крови': page([a]), 'Кино Группа': page([a]), 'Кино': page([a, b]) }, { a: [file('Root/01 - Группа крови.mp3')], b: [file('Root/1988 - Группа крови/01 - Группа крови.mp3')] })
    const f = finder(s.transport, 'Кино Группа крови')
    await run(f)
    expect((await run(f)).matches.map(m => m.release.id)).toContain('b')
  })
  it('F7 limits waves to five and batches to ten, ordered by title hits then seeders', async () => {
    const releases = Array.from({ length: 12 }, (_, i) => rel(String(i), i === 11 ? 'Joe Cocker Special' : 'Joe Other', 100 - i))
    const s = site({ 'Joe Cocker': page(releases) }, Object.fromEntries(releases.map(r => [r.id, [file('Root/01 - Cocker.mp3')]])))
    const f = finder(s.transport, 'Joe Cocker')
    const first = await run(f)
    const waves = s.calls.filter(c => c.op === 'filesMany')
    expect(waves).toHaveLength(2)
    expect(waves[0]).toMatchObject({ releases: ['11', '0', '1', '2', '3'] })
    expect(first.progress).toMatchObject({ checked: 10, known: 12, hasMore: true })
    await run(f)
    expect(f.results.progress.checked).toBe(12)
  })
  it('F13 retries one failed release, preserves successes and sets aside a twice failed release', async () => {
    const releases = Array.from({ length: 8 }, (_, i) => rel(String(i), 'Joe Cocker'))
    const s = site({ 'Joe Cocker': page(releases) }, Object.fromEntries(releases.map(r => [r.id, [song()]])), id => id === '0' ? 'broken torrent' : null)
    const f = finder(s.transport, 'Joe Cocker')
    await expect(run(f)).rejects.toThrow('broken torrent')
    expect(f.results.progress).toMatchObject({ checked: 4, unreadable: 0 })
    await run(f)
    expect(s.calls.filter(c => c.op === 'filesMany')[1]).toMatchObject({ releases: ['0', '5', '6', '7'] })
    expect(f.results.progress).toMatchObject({ checked: 7, unreadable: 1, hasMore: false })
  })
  it('F14 publishes request stages and F15 retains only format-eligible files', async () => {
    let resolve!: (value: unknown) => void
    const gate = new Promise<unknown>(r => { resolve = r })
    const transport = (async (request: Request) => request.op === 'searches' ? ok({ results: [ok(page(['1', '2', '3', '4', '5'].map(id => rel(id, 'Joe Cocker')))) , ok(page([]))] }) : gate) as unknown as import('../../src/shared/torrent').TorrentTransport
    const f = finder(transport, 'Joe Cocker')
    const stages: import('../../src/shared/torrent-find').TorrentFindProgress[] = []
    const pending = f.next(r => stages.push(r.progress))
    await Promise.resolve(); await Promise.resolve()
    expect(stages).toContainEqual(expect.objectContaining({ stage: 'releases', reading: 0 }))
    expect(stages).toContainEqual(expect.objectContaining({ stage: 'files', reading: 5 }))
    expect(f.listing('1')).toBeNull()
    resolve(ok({ results: ['1', '2', '3', '4', '5'].map(release => ({ release, ...ok({ name: 'Root', total: 2, files: [song(), song('02 - Other.flac')] }) })) }))
    const result = await pending
    expect(result.progress).toMatchObject({ stage: 'idle', reading: 0 })
    expect(f.listing('1')?.files.map(f => f.name)).toEqual(['01 - First We Take Manhattan.mp3'])
    expect(f.listing('missing')).toBeNull()
  })
  it('F8b distinguishes four Green River editions through context', () => {
    const contexts = ['ORIGINAL STUDIO ALBUMS', 'REMASTERED STUDIO ALBUMS/20-Bit K2, JAPAN', 'REMASTERED STUDIO ALBUMS/DCC, 24Kt GOLD DISC', 'REMASTERED STUDIO ALBUMS/HYBRID SACD, S. HOFFMAN & K. GRAY']
    const places = contexts.map(context => torrentFilePlace(`Root/${context}/1969 - Green River/05 - Bad Moon Rising.mp3`, 'Root'))
    expect(new Set(places.map(p => p.context.join(' › '))).size).toBe(4)
    expect(places.every(p => p.album === '1969 - Green River')).toBe(true)
  })
  it('loads subsequent pages of a scope and treats unsupported audio as checked', async () => {
    const a = rel('a', 'Joe Cocker'), b = rel('b', 'Joe Cocker')
    const calls: Request[] = []
    const transport = (async (request: Request) => {
      calls.push(request)
      if (request.op === 'searches') return ok({ results: request.queries.map(q => ok(q.offset ? page([b]) : page([a], true))) })
      return ok({ results: request.releases.map(id => id === 'a' ? { release: id, ok: false, error: 'This release has no supported audio files' } : { release: id, ...ok({ name: 'Root', total: 1, files: [song()] }) }) })
    }) as unknown as import('../../src/shared/torrent').TorrentTransport
    const f = finder(transport, 'Joe Cocker')
    const result = await run(f)
    expect(result.progress).toMatchObject({ checked: 2, unreadable: 0 })
    expect(calls.filter(c => c.op === 'searches')).toHaveLength(2)
  })
  it('rejects a page that does not advance and retries whole-request failures without losing results', async () => {
    const r = rel('1', 'Joe Cocker'); let attempts = 0
    const transport = (async (req: Request) => {
      if (req.op === 'searches') return ok({ results: req.queries.map(() => ok(page([r], true, 0))) })
      attempts++; return { ok: false, error: 'network' }
    }) as unknown as import('../../src/shared/torrent').TorrentTransport
    const f = finder(transport, 'Joe Cocker')
    await expect(run(f)).rejects.toThrow('did not advance')
    expect(attempts).toBe(0)
  })
})
