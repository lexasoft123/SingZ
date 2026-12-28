import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  RUTRACKER_CHALLENGE_MESSAGE,
  RUTRACKER_EXPIRED_MESSAGE,
  RUTRACKER_GATE_SCRIPT,
  TorrentFlow,
  hasRuTrackerSession,
  ruTrackerSearchURL,
  validTorrentRequest,
  type TorrentTransport,
  type TorrentRequest,
  type TorrentJob,
  type TorrentFiles
} from '../../src/shared/torrent'

const job: TorrentJob = {
  release: '12345',
  index: 0,
  name: 'song.flac',
  size: 1000,
  done: 250,
  speed: 0,
  state: 'paused'
}
const listing: TorrentFiles = {
  name: 'album',
  total: 9999,
  files: [{ index: 0, name: 'song.flac', path: 'album/song.flac', size: 1000 }]
}
const releases = [
  { id: '12345', title: 'album', size: 9999, seeders: 4 },
  { id: '12346', title: 'other album', size: 19999, seeders: 42 }
]
const flows: TorrentFlow[] = []
function flow(transport: TorrentTransport): TorrentFlow {
  const f = new TorrentFlow(async (r) =>
    r.op === 'queue' ? ok({ paused: false, downloads: [] }) : transport(r)
  )
  flows.push(f)
  return f
}
function ok(data: unknown) {
  return { ok: true as const, data }
}
afterEach(() => {
  flows.splice(0).forEach((f) => f.dispose())
  vi.useRealTimers()
})
describe('RuTracker session restoration', () => {
  it('recognizes current and legacy sessions without confusing clearance cookies for login', () => {
    expect(hasRuTrackerSession([{ name: 'bb_session', value: 'fixture-session' }])).toBe(true)
    expect(hasRuTrackerSession([{ name: 'bb_data', value: 'fixture-legacy' }])).toBe(true)
    expect(
      hasRuTrackerSession([
        { name: 'bb_session', value: '' },
        { name: 'bb_data', value: '' }
      ])
    ).toBe(false)
    expect(
      hasRuTrackerSession([
        { name: 'cf_clearance', value: 'fixture' },
        { name: 'bb_guid', value: 'fixture' }
      ])
    ).toBe(false)
    expect(hasRuTrackerSession([])).toBe(false)
  })
  it('reopens directly in search while the browser session exists and returns to sign-in after logout', async () => {
    let cookies = [{ name: 'bb_session', value: 'fixture-session' }]
    const transport: TorrentTransport = async (request) => {
      if (request.op === 'status') return ok(null)
      if (request.op === 'logout') cookies = []
      return ok({ connected: hasRuTrackerSession(cookies) })
    }
    const first = flow(transport)
    await first.initialize()
    expect(first.state.view).toBe('search')
    first.dispose()
    const reopened = flow(transport)
    await reopened.initialize()
    expect(reopened.state.connected).toBe(true)
    expect(reopened.state.view).toBe('search')
    await reopened.logout()
    expect(reopened.state.connected).toBe(false)
    expect(reopened.state.view).toBe('account')
    const signedOut = flow(transport)
    await signedOut.initialize()
    expect(signedOut.state.view).toBe('account')
  })
})
describe('RuTracker request boundaries', () => {
  it('encodes Russian using the site charset and requests seeders descending', () => {
    expect(ruTrackerSearchURL('Кино Группа крови', 50)).toBe(
      'https://rutracker.org/forum/tracker.php?nm=%CA%E8%ED%EE%20%C3%F0%F3%EF%EF%E0%20%EA%F0%EE%E2%E8&o=10&s=2&start=50'
    )
    expect(ruTrackerSearchURL('AC/DC & Queen')).toContain('AC%2FDC%20%26%20Queen')
    expect(() => ruTrackerSearchURL('song 🎵')).toThrow(/unsupported/)
  })
  it('refuses arbitrary paths, operations, oversized queries and invalid file indices', () => {
    for (const value of [
      null,
      { op: 'inspect' },
      { op: 'start', release: '../123', index: 0 },
      { op: 'start', release: '123', index: -1 },
      { op: 'start', release: '123', index: 1.5 },
      { op: 'files', release: '0' },
      { op: 'search', query: 'x'.repeat(201) },
      { op: 'search', query: '  ' },
      { op: 'search', query: 'song', offset: -1 }
    ])
      expect(validTorrentRequest(value)).toBe(false)
    expect(validTorrentRequest({ op: 'start', release: '12345', index: 0 })).toBe(true)
  })
})
describe('Torrent acquisition flow', () => {
  it('orders releases only by seeders and downloads the selected file index', async () => {
    const calls: TorrentRequest[] = []
    const f = flow(async (r) => {
      calls.push(r)
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search') return ok({ releases, nextOffset: 50, hasMore: false })
      if (r.op === 'files') return ok(listing)
      if (r.op === 'start') return ok({ ...job, state: 'downloading' })
      return ok(null)
    })
    await f.initialize()
    await f.search('song')
    expect(f.state.releases.map((r) => r.seeders)).toEqual([42, 4])
    await f.choose(releases[0])
    f.select(999)
    expect(f.state.selected).toBeNull()
    await f.download()
    expect(calls.some((r) => r.op === 'start')).toBe(false)
    f.select(0)
    await f.download()
    expect(calls.find((r) => r.op === 'start')).toEqual({ op: 'start', release: '12345', index: 0 })
    expect(f.state.view).toBe('download')
  })
  it('recovers an active job before an account check finishes and keeps polling after resume', async () => {
    vi.useFakeTimers()
    let accountDone: (value: ReturnType<typeof ok>) => void = () => {}
    let statusCalls = 0
    const f = flow(async (r) => {
      if (r.op === 'account')
        return new Promise((resolve) => {
          accountDone = resolve
        })
      if (r.op === 'resume') return ok({ ...job, state: 'downloading' })
      if (r.op === 'status') {
        ++statusCalls
        return ok(job)
      }
      return ok(null)
    })
    const initializing = f.initialize()
    await Promise.resolve()
    await Promise.resolve()
    await vi.waitFor(() => expect(f.state.view).toBe('download'))
    expect(f.state.busy).toBe(false)
    await f.control('resume')
    accountDone(ok({ connected: true }))
    await initializing
    await vi.advanceTimersByTimeAsync(1100)
    expect(statusCalls).toBeGreaterThan(1)
  })
  it('discards a response arriving after the screen has closed', async () => {
    let complete: (value: ReturnType<typeof ok>) => void = () => {}
    const f = flow(async (r) =>
      r.op === 'status'
        ? ok(null)
        : r.op === 'account'
          ? ok({ connected: true })
          : new Promise((resolve) => {
              complete = resolve
            })
    )
    await f.initialize()
    const searching = f.search('old song')
    f.dispose()
    complete(ok({ releases, nextOffset: 50, hasMore: false }))
    await searching
    expect(f.state.releases).toEqual([])
  })
  it('keeps the current download reachable after visiting Account', async () => {
    const f = flow(async (r) => (r.op === 'status' ? ok(job) : ok({ connected: true })))
    await f.initialize()
    f.account()
    expect(f.state.view).toBe('account')
    f.back()
    expect(f.state.view).toBe('download')
  })
  it('retains ready downloads after repeated handoff and removes only the selected entry', async () => {
    const ready: TorrentJob = { ...job, state: 'complete', done: job.size }
    const active: TorrentJob = { ...job, index: 1, name: 'next.flac', state: 'downloading' }
    let downloads = [active, ready]
    const calls: TorrentRequest[] = []
    const f = new TorrentFlow(async (r) => {
      calls.push(r)
      if (r.op === 'status') return ok(active)
      if (r.op === 'queue') return ok({ paused: false, downloads: [...downloads] })
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'consume')
        return ok({ path: '/private/import-copy.flac', name: ready.name, size: ready.size })
      if (r.op === 'remove') {
        downloads = downloads.filter((j) => j.release !== r.release || j.index !== r.index)
        return ok(active)
      }
      return ok(null)
    })
    flows.push(f)
    await f.initialize()
    expect(f.state.queue.downloads).toHaveLength(2)
    f.browse()
    expect(f.state.view).toBe('search')
    f.downloads()
    await f.consume(ready)
    await f.consume(ready)
    expect(f.state.queue.downloads).toHaveLength(2)
    expect(calls.filter((r) => r.op === 'consume')).toEqual([
      { op: 'consume', release: ready.release, index: ready.index },
      { op: 'consume', release: ready.release, index: ready.index }
    ])
    await f.remove(ready)
    expect(f.state.queue.downloads).toEqual([active])
    expect(f.state.job).toEqual(active)
  })
  it('searches MP3 releases without changing seeder order and offers only verified MP3 files', async () => {
    const calls: TorrentRequest[] = []
    const f = new TorrentFlow(async (r) => {
      calls.push(r)
      if (r.op === 'status') return ok(null)
      if (r.op === 'queue') return ok({ paused: false, downloads: [] })
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search') return ok({ releases, nextOffset: 50, hasMore: true })
      if (r.op === 'files')
        return ok({
          ...listing,
          files: [
            ...listing.files,
            { index: 7, name: 'Sonne.MP3', path: 'album/Sonne.MP3', size: 300 }
          ]
        })
      if (r.op === 'start') return ok({ ...job, index: r.index })
      return ok(null)
    }, 'mp3')
    flows.push(f)
    await f.initialize()
    expect(f.state.format).toBe('mp3')
    await f.search('Rammstein Sonne')
    await f.search('Rammstein Sonne', true)
    expect(calls.filter((r) => r.op === 'search')).toEqual([
      { op: 'search', query: 'Rammstein Sonne mp3', mode: 'release', offset: 0 },
      { op: 'search', query: 'Rammstein Sonne mp3', mode: 'release', offset: 50 }
    ])
    expect(f.state.query).toBe('Rammstein Sonne')
    expect(f.state.releases.map((r) => r.seeders)).toEqual([42, 4])
    await f.choose(releases[0])
    expect(f.state.listing?.files.map((file) => file.index)).toEqual([7])
    f.select(0)
    expect(f.state.selected).toBeNull()
    f.select(7)
    await f.download()
    expect(calls.find((r) => r.op === 'start')).toEqual({ op: 'start', release: '12345', index: 7 })
    f.setFormat('all')
    expect(f.state.releases).toEqual([])
    expect(f.state.nextOffset).toBe(0)
    await f.choose(releases[0])
    expect(f.state.listing?.files.map((file) => file.index)).toEqual([0, 7])
  })
  it('does not substitute FLAC when a release found by MP3 keyword has no MP3 files', async () => {
    const f = new TorrentFlow(
      async (r) =>
        r.op === 'files'
          ? ok(listing)
          : r.op === 'account'
            ? ok({ connected: true })
            : r.op === 'queue'
              ? ok({ paused: false, downloads: [] })
              : ok(null),
      'mp3'
    )
    flows.push(f)
    await f.initialize()
    await f.choose(releases[0])
    expect(f.state.listing).toBeNull()
    expect(f.state.error).toContain('no MP3 files')
    expect(f.state.selected).toBeNull()
  })
  it('merges subsequent search pages without duplicating a release', async () => {
    let page = 0
    const f = flow(async (r) => {
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search')
        return ok({
          releases: page++ ? [{ ...releases[0], seeders: 100 }, releases[1]] : [releases[0]],
          nextOffset: 100,
          hasMore: false
        })
      return ok(null)
    })
    await f.initialize()
    await f.search('album')
    await f.search('album', true)
    expect(f.state.releases.map((r) => r.seeders)).toEqual([100, 42])
  })
})

describe('the generated site scripts (C5)', () => {
  const root = resolve(__dirname, '../..')
  const { render } = createRequire(import.meta.url)('../../scripts/sync-torrent-scripts.cjs') as {
    render(): { header: string; assets: Record<string, string> }
  }
  const generated = render()
  const assets = resolve(root, 'mobile/android/app/src/main/assets/singz-torrent')

  it('are the ones checked in for iOS: nothing hand-edited, nothing stale', () => {
    expect(readFileSync(resolve(root, 'mobile/ios/SingzTorrent/rutracker_scripts.h'), 'utf8')).toBe(generated.header)
  })
  it('are the ones checked in for Android, and no script is left over from an older generator', () => {
    for (const [file, text] of Object.entries(generated.assets))
      expect(readFileSync(resolve(assets, file), 'utf8'), file).toBe(text)
    const onDisk = readdirSync(assets).filter((f) => /\.(js|txt)$/.test(f))
    expect(onDisk.sort()).toEqual(Object.keys(generated.assets).sort())
  })
  it('carry every script and both sentinels under the names the site browsers read', () => {
    for (const name of ['account', 'search', 'metadata', 'page', 'anchor', 'gate', 'held', 'searches', 'files', 'verify'])
      expect(generated.header, name).toContain(`static char const sz_${name}_script[] = `)
    expect(generated.header).toContain('static char const sz_wait_loading[] = ')
    expect(generated.header).toContain('static char const sz_wait_challenge[] = ')
    expect(Object.keys(generated.assets)).toEqual(expect.arrayContaining(['wait-loading.txt', 'wait-challenge.txt']))
    // the gate address is not generated: each native side keeps one literal, as it does for login.php
    expect(generated.header).not.toMatch(/sz_gate_url|gate_url/i)
    // the header is C source: a raw control character in a literal would break the build
    // eslint-disable-next-line no-control-regex
    expect(generated.header).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/)
  })
})

describe('the generated gate script (C5, extended)', () => {
  const root = resolve(__dirname, '../..')
  const { render } = createRequire(import.meta.url)('../../scripts/sync-torrent-scripts.cjs') as {
    render(): { header: string; assets: Record<string, string> }
  }
  const generated = render()

  it('is the exported one, in the header as sz_gate_script and in the Android assets as gate.js', () => {
    expect(generated.assets['gate.js']).toBe(RUTRACKER_GATE_SCRIPT)
    expect(generated.header).toContain(`static char const sz_gate_script[] = ${JSON.stringify(RUTRACKER_GATE_SCRIPT)};`)
    expect(readFileSync(resolve(root, 'mobile/android/app/src/main/assets/singz-torrent/gate.js'), 'utf8')).toBe(RUTRACKER_GATE_SCRIPT)
    expect(readFileSync(resolve(root, 'mobile/ios/SingzTorrent/rutracker_scripts.h'), 'utf8')).toContain(
      `static char const sz_gate_script[] = ${JSON.stringify(RUTRACKER_GATE_SCRIPT)};`
    )
  })
  it('differs from the anchor script by the one line that answers a settled guest page as expired, in the checked-in files too', () => {
    const line = "if(c.state==='signed-out')return szDecide('expired');"
    expect(generated.assets['gate.js']).toContain(line)
    expect(generated.assets['anchor.js']).not.toContain(line)
    expect(generated.assets['gate.js'].replace('\n' + line, '')).toBe(generated.assets['anchor.js'])
  })
})

describe('the site requests and their bounds (C6)', () => {
  it('accept a batch of 1 to 3 title queries and of 1 to 10 file lists', () => {
    expect(validTorrentRequest({ op: 'searches', queries: [{ query: 'joe cocker' }] })).toBe(true)
    expect(
      validTorrentRequest({
        op: 'searches',
        queries: [{ query: 'a' }, { query: 'b', offset: 50 }, { query: 'c', offset: 0 }]
      })
    ).toBe(true)
    expect(validTorrentRequest({ op: 'filesMany', releases: ['1'] })).toBe(true)
    expect(
      validTorrentRequest({ op: 'filesMany', releases: Array.from({ length: 10 }, (_, i) => String(i + 1)) })
    ).toBe(true)
  })
  it('refuse an empty batch, one past the bound, and any query or release that would be refused alone', () => {
    for (const value of [
      { op: 'searches', queries: [] },
      { op: 'searches', queries: [{ query: 'a' }, { query: 'b' }, { query: 'c' }, { query: 'd' }] },
      { op: 'searches' },
      { op: 'searches', queries: 'joe' },
      { op: 'searches', queries: [{ query: '  ' }] },
      { op: 'searches', queries: [{ query: 'x'.repeat(201) }] },
      { op: 'searches', queries: [{ query: 'ok', offset: -1 }] },
      { op: 'searches', queries: [null] },
      { op: 'filesMany', releases: [] },
      { op: 'filesMany', releases: Array.from({ length: 11 }, (_, i) => String(i + 1)) },
      { op: 'filesMany', releases: ['0'] },
      { op: 'filesMany', releases: ['../1'] },
      { op: 'filesMany', releases: [12] },
      { op: 'filesMany' }
    ])
      expect(validTorrentRequest(value), JSON.stringify(value)).toBe(false)
  })
  it('accept a verify, quiet or not, and a connect with a known purpose and a short title', () => {
    expect(validTorrentRequest({ op: 'verify' })).toBe(true)
    expect(validTorrentRequest({ op: 'verify', quiet: true })).toBe(true)
    expect(validTorrentRequest({ op: 'connect' })).toBe(true)
    expect(validTorrentRequest({ op: 'connect', purpose: 'signIn' })).toBe(true)
    expect(validTorrentRequest({ op: 'connect', purpose: 'check', title: 'RuTracker check' })).toBe(true)
  })
  it('refuse a connect with an unknown purpose or an over-long title, and a verify that is not boolean', () => {
    for (const value of [
      { op: 'connect', purpose: 'admin' },
      { op: 'connect', purpose: 1 },
      { op: 'connect', purpose: 'check', title: 'x'.repeat(81) },
      { op: 'connect', title: 5 },
      { op: 'verify', quiet: 'yes' }
    ])
      expect(validTorrentRequest(value), JSON.stringify(value)).toBe(false)
    expect(validTorrentRequest({ op: 'connect', title: 'x'.repeat(80) })).toBe(true)
  })
})

describe('the session state of the site (C7)', () => {
  const idle = (extra: (r: TorrentRequest) => ReturnType<typeof ok> | Promise<ReturnType<typeof ok> | { ok: false; error: string }> | { ok: false; error: string } | undefined) =>
    flow(async (r) => {
      const answer = await extra(r)
      if (answer) return answer
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      return ok(null)
    })
  const verified = (data: unknown) => (r: TorrentRequest) => (r.op === 'verify' ? ok(data) : undefined)
  const failing = (error: string) => (r: TorrentRequest) => (r.op === 'verify' ? { ok: false as const, error } : undefined)

  it('starts unknown, goes to checking while the first check is out, and never takes the busy lock', async () => {
    let answer: (value: ReturnType<typeof ok>) => void = () => {}
    const f = idle((r) =>
      r.op === 'verify' ? new Promise((resolve) => { answer = resolve }) : undefined
    )
    expect(f.state.site).toBe('unknown')
    await f.initialize()
    const seen: boolean[] = []
    f.subscribe(() => seen.push(f.state.busy))
    const checking = f.verify()
    await Promise.resolve()
    expect(f.state.site).toBe('checking')
    expect(f.state.busy).toBe(false)
    answer(ok({ connected: true, state: 'signed-in' }))
    await checking
    expect(f.state).toMatchObject({ site: 'signed-in', connected: true, busy: false, error: null })
    expect(seen.every((busy) => busy === false)).toBe(true)
  })

  it('does not blink the dot again on a re-check of a state it already knows', async () => {
    const f = idle(verified({ connected: true, state: 'signed-in' }))
    await f.initialize()
    await f.verify()
    const seen: string[] = []
    f.subscribe(() => seen.push(f.state.site))
    await f.verify()
    expect(seen).not.toContain('checking')
    expect(f.state.site).toBe('signed-in')
  })

  it('clears connected and shows the sign-in page when the site says signed out', async () => {
    const f = idle(verified({ connected: false, state: 'signed-out' }))
    await f.initialize()
    expect(f.state).toMatchObject({ connected: true, view: 'search' })
    await f.verify()
    expect(f.state).toMatchObject({ site: 'signed-out', connected: false, view: 'account', busy: false })
  })

  it('sets the banner and the challenge state when the site is checking the browser', async () => {
    const f = idle(failing(RUTRACKER_CHALLENGE_MESSAGE))
    await f.initialize()
    await f.verify()
    expect(f.state).toMatchObject({ site: 'challenge', error: RUTRACKER_CHALLENGE_MESSAGE, connected: true })
  })

  it('reads an expired-session failure as signed out', async () => {
    const f = idle(failing(RUTRACKER_EXPIRED_MESSAGE))
    await f.initialize()
    await f.verify()
    expect(f.state).toMatchObject({ site: 'signed-out', connected: false, error: null })
  })

  it('shows no banner and no red dot for a network failure, an unknown page, or a site browser that does not know the request', async () => {
    for (const make of [
      failing('Could not reach RuTracker. Check your connection and try again.'),
      failing('Invalid torrent request'),
      verified({ connected: false, state: 'unknown' })
    ]) {
      const f = idle(make)
      await f.initialize()
      await f.verify()
      expect(f.state, String(make)).toMatchObject({ site: 'unknown', connected: true, error: null })
    }
  })

  it('asks quietly without moving the dot, and does not downgrade a proven session on "no page held"', async () => {
    const asked: TorrentRequest[] = []
    let state = 'signed-in'
    const f = idle((r) => {
      if (r.op !== 'verify') return undefined
      asked.push(r)
      return ok({ connected: state === 'signed-in', state })
    })
    await f.initialize()
    await f.verify()
    const seen: string[] = []
    f.subscribe(() => seen.push(f.state.site))
    state = 'unknown'
    await f.verify(true)
    expect(asked).toEqual([{ op: 'verify' }, { op: 'verify', quiet: true }])
    expect(seen).toEqual([])
    expect(f.state.site).toBe('signed-in')
    state = 'challenge'
    await f.verify(true)
    expect(f.state.site).toBe('challenge')
  })

  it('drops a check that a successful request has since outdated, and one the screen has closed', async () => {
    let answer: (value: ReturnType<typeof ok>) => void = () => {}
    const f = idle((r) => (r.op === 'verify' ? new Promise((resolve) => { answer = resolve }) : undefined))
    await f.initialize()
    const late = f.verify()
    await Promise.resolve()
    f.markSite('signed-in')
    answer(ok({ connected: false, state: 'signed-out' }))
    await late
    expect(f.state).toMatchObject({ site: 'signed-in', connected: true })
    const closing = f.verify()
    await Promise.resolve()
    f.dispose()
    answer(ok({ connected: false, state: 'signed-out' }))
    await closing
    expect(f.state.site).toBe('signed-in')
  })

  it('lets a search run while a check is out', async () => {
    const calls: string[] = []
    const f = flow(async (r) => {
      calls.push(r.op)
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search') return ok({ releases, nextOffset: 50, hasMore: false })
      if (r.op === 'verify') return new Promise(() => {})
      return ok(null)
    })
    await f.initialize()
    void f.verify()
    await f.search('song')
    expect(f.state.releases).toHaveLength(2)
    expect(f.state.busy).toBe(false)
    expect(f.state.site).toBe('signed-in') // the table is the proof; the check still out no longer matters
  })

  it('counts a title search and a file list as proof of the session, and drops a check that was already out', async () => {
    let answer: (value: ReturnType<typeof ok>) => void = () => {}
    const f = flow(async (r) => {
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search') return ok({ releases, nextOffset: 50, hasMore: false })
      if (r.op === 'files') return ok(listing)
      if (r.op === 'verify') return new Promise((resolve) => { answer = resolve })
      return ok(null)
    })
    await f.initialize()
    const check = f.verify()
    await f.search('song')
    expect(f.state.site).toBe('signed-in')
    answer(ok({ connected: false, state: 'signed-out' }))
    await check
    expect(f.state).toMatchObject({ site: 'signed-in', connected: true })
    f.markSite('unknown')
    await f.choose(releases[0])
    expect(f.state.site).toBe('signed-in')
  })

  it('does not count a filename-index search as proof of the session: that search never reaches RuTracker', async () => {
    const f = flow(async (r) => {
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'search') return ok({ releases, nextOffset: 50, hasMore: false })
      return ok(null)
    })
    await f.initialize()
    f.setMode('filename')
    await f.search('song')
    expect(f.state.releases).toHaveLength(2)
    expect(f.state.site).toBe('unknown')
    f.setMode('release')
    await f.search('song')
    expect(f.state.site).toBe('signed-in')
  })

  it('records what a search proved, and what a sign-out says', async () => {
    const f = idle(() => undefined)
    await f.initialize()
    f.markSite('signed-in')
    expect(f.state.site).toBe('signed-in')
    await f.logout()
    expect(f.state).toMatchObject({ site: 'signed-out', connected: false, view: 'account' })
  })
})

describe('the sign-in and check sheet (connect)', () => {
  const sheet = (answer: unknown) => {
    const asked: TorrentRequest[] = []
    const f = flow(async (r) => {
      if (r.op === 'status') return ok(null)
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'connect') {
        asked.push(r)
        return ok(answer)
      }
      return ok(null)
    })
    return { f, asked }
  }

  it('asks for the plain sign-in when given nothing, and passes only a purpose it knows and a title it can show', async () => {
    const { f, asked } = sheet({ connected: true })
    await f.initialize()
    await f.connect()
    await f.connect('check', 'RuTracker check')
    await f.connect('signIn', 'x'.repeat(100))
    await f.connect({ type: 'press' } as never, 5 as never)
    expect(asked).toEqual([
      { op: 'connect' },
      { op: 'connect', purpose: 'check', title: 'RuTracker check' },
      { op: 'connect', purpose: 'signIn', title: 'x'.repeat(80) },
      { op: 'connect' }
    ])
  })

  it('takes the answer of a site browser that only knows { connected }', async () => {
    const { f } = sheet({ connected: true })
    await f.initialize()
    await f.connect()
    expect(f.state).toMatchObject({ connected: true, site: 'signed-in', view: 'search' })
    const { f: closed } = sheet({ connected: false })
    await closed.initialize()
    await closed.connect()
    expect(closed.state).toMatchObject({ connected: false, view: 'account', error: null })
  })

  it('records the state the sheet ended on: signed in proves the session, signed out clears it', async () => {
    const { f } = sheet({ connected: true, state: 'signed-in', blocked: [] })
    await f.initialize()
    await f.connect('check')
    expect(f.state).toMatchObject({ connected: true, site: 'signed-in' })
    const { f: out } = sheet({ connected: false, state: 'signed-out' })
    await out.initialize()
    await out.connect('check')
    expect(out.state).toMatchObject({ connected: false, site: 'signed-out', view: 'account' })
  })

  it('keeps connected as it was when a check ends on a challenge or an unconfirmed page', async () => {
    for (const state of ['challenge', 'unknown'] as const) {
      const { f } = sheet({ connected: false, state })
      await f.initialize()
      expect(f.state.connected).toBe(true)
      await f.connect('check')
      expect(f.state, state).toMatchObject({ connected: true, site: state, view: 'search', error: null })
    }
  })
})

describe('adding a found file without the busy lock', () => {
  const found = { release: releases[0], file: { index: 3, name: 'Hello.mp3', path: 'album/Hello.mp3', size: 500 } }
  const entry = (patch: Partial<TorrentJob> = {}): TorrentJob => ({
    release: '12345', index: 3, name: 'Hello.mp3', size: 500, done: 0, speed: 0, state: 'queued', ...patch
  })
  /** The engine's `start` answers with its CURRENT job (whatever is downloading, else the first waiting), not the one it just queued. */
  const running = entry({ release: '777', index: 9, name: 'Running.mp3', size: 900, state: 'downloading', done: 100 })
  function lab(options: {
    startAnswer?: () => Promise<ReturnType<typeof ok> | { ok: false; error: string }>
    /** The queue after `start`: what the engine now holds. */
    queued?: TorrentJob[]
    /** Whether another download is already running. */
    busyEngine?: boolean
  } = {}) {
    const asked: TorrentRequest[] = []
    let downloads: TorrentJob[] = [] // nothing is queued until `start` runs
    const head = (): TorrentJob | null => (options.busyEngine ? running : (downloads[0] ?? null))
    const f = new TorrentFlow(async (r) => {
      asked.push(r)
      if (r.op === 'status') return ok(head())
      if (r.op === 'account') return ok({ connected: true })
      if (r.op === 'queue') return ok({ paused: false, downloads: options.busyEngine ? [running, ...downloads] : downloads })
      if (r.op === 'start') {
        const answer = options.startAnswer ? await options.startAnswer() : undefined
        if (!answer || answer.ok) downloads = options.queued ?? [entry()]
        return answer ?? ok(head())
      }
      if (r.op === 'remove') {
        downloads = downloads.filter((j) => !(j.release === r.release && j.index === r.index))
        return ok(head())
      }
      return ok(null)
    })
    flows.push(f)
    return { f, asked }
  }

  it('never sets busy: polling and every other add stay live while the start is out', async () => {
    vi.useFakeTimers()
    let finish: (value: ReturnType<typeof ok>) => void = () => {}
    const { f, asked } = lab({ startAnswer: () => new Promise((resolve) => { finish = resolve }) })
    await f.initialize()
    const adding = f.addMatch(found)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.state.busy).toBe(false)
    const before = asked.filter((r) => r.op === 'status').length
    await vi.advanceTimersByTimeAsync(1100)
    expect(asked.filter((r) => r.op === 'status').length).toBeGreaterThan(before)
    expect(asked.some((r) => r.op === 'files')).toBe(false)
    finish(ok(entry()))
    expect(await adding).toBe(true)
    expect(f.state.busy).toBe(false)
  })

  it('starts the file, reads the queue, and publishes the job and the queue without changing the view', async () => {
    const { f, asked } = lab()
    await f.initialize()
    expect(await f.addMatch(found)).toBe(true)
    expect(asked.filter((r) => r.op === 'start')).toEqual([{ op: 'start', release: '12345', index: 3 }])
    expect(asked.filter((r) => r.op === 'files' || r.op === 'remove')).toEqual([])
    expect(f.state.job).toEqual(entry())
    expect(f.state.queue.downloads).toEqual([entry()])
    expect(f.state).toMatchObject({ view: 'search', error: null, busy: false })
  })

  it('leaves the download that is running alone when it adds a second song: start answers with the running job', async () => {
    const { f, asked } = lab({ busyEngine: true })
    await f.initialize()
    expect(await f.addMatch(found)).toBe(true)
    expect(asked.filter((r) => r.op === 'remove')).toEqual([])
    expect(f.state.job).toEqual(running)
    expect(f.state.queue.downloads.map((j) => `${j.release}:${j.index}`)).toEqual(['777:9', '12345:3'])
    expect(f.state.error).toBeNull()
  })

  it.each([
    ['name', { name: 'Other.mp3' }],
    ['size', { size: 501 }]
  ])('removes the queued entry, and only that one, when it has another %s', async (_what, patch) => {
    for (const busyEngine of [false, true]) {
      const { f, asked } = lab({ queued: [entry(patch)], busyEngine })
      await f.initialize()
      expect(await f.addMatch(found), `busyEngine ${busyEngine}`).toBe(false)
      expect(asked.filter((r) => r.op === 'remove')).toEqual([{ op: 'remove', release: '12345', index: 3 }])
      // start, queue (to read the entry back), remove, queue (to show what is left)
      expect(asked.map((r) => r.op).filter((op) => ['start', 'queue', 'remove'].includes(op)).slice(-4)).toEqual(['start', 'queue', 'remove', 'queue'])
      expect(f.state.error).toBe('This release changed. Search for the song again before downloading.')
      expect(f.state.queue.downloads.map((j) => j.release)).toEqual(busyEngine ? ['777'] : [])
      expect(f.state.busy).toBe(false)
    }
  })

  it('does not claim success, and removes nothing, when the queue does not hold the file it just started', async () => {
    const { f, asked } = lab({ queued: [] })
    await f.initialize()
    expect(await f.addMatch(found)).toBe(false)
    expect(asked.some((r) => r.op === 'remove')).toBe(false)
    expect(f.state.error).toBe('This release changed. Search for the song again before downloading.')
  })

  it('reports a failed start as the error and does not claim success', async () => {
    const { f, asked } = lab({ startAnswer: async () => ({ ok: false, error: 'Cannot start the selected torrent' }) })
    await f.initialize()
    expect(await f.addMatch(found)).toBe(false)
    expect(f.state.error).toBe('Cannot start the selected torrent')
    expect(asked.some((r) => r.op === 'remove')).toBe(false)
  })

  it('does nothing once the screen has closed', async () => {
    const { f, asked } = lab()
    await f.initialize()
    f.dispose()
    expect(await f.addMatch(found)).toBe(false)
    expect(asked.some((r) => r.op === 'start')).toBe(false)
  })

  it('opens the file picker from a list the caller holds, with no request at all', async () => {
    const { f, asked } = lab()
    await f.initialize()
    f.select(0)
    const before = asked.length
    f.openListing(releases[1], listing)
    expect(f.state).toMatchObject({ release: releases[1], listing, selected: null, view: 'files' })
    expect(asked.length).toBe(before)
    f.select(0)
    expect(f.state.selected).toBe(0)
    f.openListing(releases[0], listing)
    expect(f.state.selected).toBeNull()
  })
})

describe("the phone's transport", () => {
  /** The phone module loaded against a stand-in for the native bridge; it keeps the bridge it saw at load time. */
  async function phone(answer: (sent: Record<string, any>) => unknown) {
    vi.resetModules()
    const sent: Array<Record<string, any>> = []
    const { NativeModules } = await import('react-native')
    NativeModules.SingzTorrent = {
      request: async (input: string) => {
        const request = JSON.parse(input)
        sent.push(request)
        return JSON.stringify(answer(request))
      }
    }
    const module = await import('../../mobile/src/torrent')
    return { sent, torrentRequest: module.torrentRequest }
  }

  it('gives every title query of a batch the tracker address built from its words and offset', async () => {
    const { sent, torrentRequest } = await phone(() => ok({ results: [] }))
    await torrentRequest({
      op: 'searches',
      queries: [{ query: 'Joe Cocker mp3' }, { query: 'Кино Группа крови', offset: 50 }]
    })
    expect(sent).toHaveLength(1)
    expect(sent[0].queries).toEqual([
      { query: 'Joe Cocker mp3', url: ruTrackerSearchURL('Joe Cocker mp3', undefined) },
      { query: 'Кино Группа крови', offset: 50, url: ruTrackerSearchURL('Кино Группа крови', 50) }
    ])
    expect(sent[0].queries[1].url).toContain('start=50')
    expect(sent[0].queries[1].url).toContain('%CA%E8%ED%EE')
  })

  it('refuses a query RuTracker cannot spell before anything reaches the site browser', async () => {
    const { sent, torrentRequest } = await phone(() => ok({ results: [] }))
    const result = await torrentRequest({ op: 'searches', queries: [{ query: 'song 🎵' }] })
    expect(result).toMatchObject({ ok: false })
    expect(sent).toEqual([])
  })

  it('passes the other batch and the verify requests through untouched', async () => {
    const { sent, torrentRequest } = await phone(() => ok({ results: [], connected: true, state: 'signed-in' }))
    await torrentRequest({ op: 'filesMany', releases: ['1', '2'] })
    await torrentRequest({ op: 'verify', quiet: true })
    await torrentRequest({ op: 'connect', purpose: 'check', title: 'RuTracker check' })
    expect(sent).toEqual([
      { op: 'filesMany', releases: ['1', '2'] },
      { op: 'verify', quiet: true },
      { op: 'connect', purpose: 'check', title: 'RuTracker check' }
    ])
  })
})
