import { readFileSync } from 'node:fs'
import {
  RUTRACKER_GATE_URL,
  RUTRACKER_GATE_SCRIPT,
  RUTRACKER_ANCHOR_SCRIPT
} from '../../src/shared/torrent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ask,
  assembleFiles,
  load,
  next,
  pageScripts,
  sheetStartURL,
  navigationStartListener,
  siteScripts,
  verifyRoute,
  sheetKeep,
  sheetStartup,
  navigationFailListener,
  sheetShouldClose,
  sheetResultState,
  UNREACHABLE,
  WAIT_CHALLENGE,
  WAIT_LOADING,
  type SitePage
} from '../../src/main/torrent-site-wait'

const anchor = JSON.stringify({ ok: true, data: { state: 'signed-in' } })
class FakePage implements SitePage {
  held = 'ok'
  answer = anchor
  body = ['result']
  navigations: string[] = []
  fails = new Set<() => void>()
  stop = vi.fn()
  onFail(cb: () => void): () => void {
    this.fails.add(cb)
    return () => {
      this.fails.delete(cb)
    }
  }
  commits = new Set<() => void>()
  starts = new Set<() => void>()
  evaluated: string[] = []
  runAsync = vi.fn(async () => this.body.shift() ?? 'result')
  stamp = vi.fn(async () => {})
  navigate(url: string): void {
    this.navigations.push(url)
    this.starts.forEach((cb) => cb())
  }
  async evaluate(script: string): Promise<string> {
    this.evaluated.push(script)
    return script === 'held' ? this.held : this.answer
  }
  onCommit(cb: () => void): () => void {
    this.commits.add(cb)
    return () => {
      this.commits.delete(cb)
    }
  }
  onNavigationStart(cb: () => void): () => void {
    this.starts.add(cb)
    return () => {
      this.starts.delete(cb)
    }
  }
  commit(): void {
    this.commits.forEach((cb) => cb())
  }
  start(): void {
    this.starts.forEach((cb) => cb())
  }
}
const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}
const advance = async (ms: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(ms)
}
afterEach(() => vi.useRealTimers())
describe('site wait', () => {
  it('N1 waits for challenges and keeps the last sentinel at the deadline', () => {
    expect(next('done', 0, undefined, false, 75000)).toEqual({
      finish: 'done'
    })
    expect(next(WAIT_CHALLENGE, 14999, 0, false, 75000)).toEqual({
      poll: true
    })
    expect(next(WAIT_CHALLENGE, 15000, 0, false, 75000)).toEqual({
      finish: WAIT_CHALLENGE
    })
    expect(next(WAIT_LOADING, 75000, undefined, false, 75000)).toEqual({
      finish: WAIT_LOADING
    })
    expect(next(undefined, 75000, undefined, false, 75000)).toEqual({
      finish: UNREACHABLE
    })
  })
  it('N3 resolves at DOM ready without a finished event', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    const result = load(page, 'url', 'anchor')
    let value: string | undefined
    void result.then((v) => {
      value = v
    })
    await flush()
    page.commit()
    await flush()
    expect(value).toBe(anchor)
  })
  it('N4 does not evaluate the old page while the next commit is delayed', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    const first = load(page, 'one', 'anchor')
    await flush()
    page.commit()
    await first
    page.answer = 'old'
    const second = load(page, 'two', 'anchor')
    await flush()
    await advance(2000)
    expect(page.evaluated).toEqual(['anchor'])
    page.answer = 'new'
    page.commit()
    await expect(second).resolves.toBe('new')
    expect(page.stamp).toHaveBeenCalledTimes(2)
  })
  it('N5 waits past 15 seconds after a challenge navigation starts, or returns the challenge', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.answer = WAIT_CHALLENGE
    const result = load(page, 'url', 'anchor')
    await flush()
    page.commit()
    await advance(1000)
    page.start()
    await advance(20000)
    page.answer = 'solved'
    page.commit()
    await expect(result).resolves.toBe('solved')
    const other = new FakePage()
    other.answer = WAIT_CHALLENGE
    const blocked = load(other, 'url', 'anchor')
    await flush()
    other.commit()
    await advance(15200)
    await expect(blocked).resolves.toBe(WAIT_CHALLENGE)
  })
  it('N6 navigates only when no usable page is held', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    await expect(ask(page, 'index', 'held', 'anchor', 'body', {})).resolves.toBe('result')
    expect(page.navigations).toEqual([])
    page.held = 'no'
    const result = ask(page, 'index', 'held', 'anchor', 'body', {})
    await flush()
    page.commit()
    await expect(result).resolves.toBe('result')
    expect(page.navigations).toEqual(['index'])
  })
  it('N7 retries a challenged body once after navigation', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.body = [WAIT_CHALLENGE, WAIT_CHALLENGE]
    const result = ask(page, 'index', 'held', 'anchor', 'body', {})
    await flush()
    page.commit()
    await expect(result).resolves.toBe(WAIT_CHALLENGE)
    expect(page.navigations).toEqual(['index'])
    expect(page.runAsync).toHaveBeenCalledTimes(2)
  })
  it('N8 quiet verification overlaps a body and never navigates a blank page', async () => {
    const page = new FakePage()
    let release!: (s: string) => void
    page.runAsync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const first = ask(page, 'index', 'held', 'anchor', 'body', {})
    await Promise.resolve()
    await expect(ask(page, 'index', 'held', 'anchor', 'verify', {}, true)).resolves.toBe('result')
    release('done')
    await expect(first).resolves.toBe('done')
    page.held = 'no'
    expect(
      JSON.parse(await ask(page, 'index', 'held', 'anchor', 'verify', {}, true)).data.state
    ).toBe('unknown')
    expect(page.navigations).toEqual([])
  })
  it('returns the anchor result when verify must first navigate', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.held = 'no'
    const result = ask(page, 'index', 'held', 'anchor', 'verify', {}, false, true)
    await flush()
    page.commit()
    await expect(result).resolves.toBe(anchor)
    expect(page.runAsync).not.toHaveBeenCalled()
  })
  it('N9 isolates an inspect failure to its release', async () => {
    const inspect = vi.fn(async (topic: string) => {
      if (topic === '2') throw new Error('bad torrent')
      return { ok: true as const, data: topic }
    })
    const results = await assembleFiles(
      ['1', '2', '3'].map((topic) => ({ topic, b64: 'ZA==' })),
      inspect
    )
    expect(results).toEqual([
      { release: '1', ok: true, data: '1' },
      { release: '2', ok: false, error: 'bad torrent' },
      { release: '3', ok: true, data: '3' }
    ])
    expect(inspect).toHaveBeenCalledTimes(3)
  })
  it('N10 bounds held and stamp operations and can navigate after they hang', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.evaluate = vi.fn((script: string) =>
      script === 'held' ? new Promise<string>(() => {}) : Promise.resolve(anchor)
    )
    page.stamp.mockImplementation(() => new Promise<void>(() => {}))
    let quiet: string | undefined
    void ask(page, 'index', 'held', 'anchor', 'body', {}, true).then((v) => {
      quiet = v
    })
    await advance(3000)
    expect(JSON.parse(quiet!).data).toEqual({ connected: false, state: 'unknown' })
    expect(page.navigations).toEqual([])
    let answer: string | undefined
    void ask(page, 'index', 'held', 'anchor', 'body', {}).then((v) => {
      answer = v
    })
    await advance(6000)
    expect(page.navigations).toEqual(['index'])
    page.commit()
    await flush()
    expect(answer).toBe('result')
  })
  it('N11 retries a hung poll and ignores its late answer', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    let old!: (s: string) => void
    let fresh!: (s: string) => void
    page.evaluate = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            old = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            fresh = resolve
          })
      )
    let answer: string | undefined
    void load(page, 'index', 'anchor').then((v) => {
      answer = v
    })
    await flush()
    page.commit()
    await advance(10400)
    expect(page.evaluate).toHaveBeenCalledTimes(2)
    old('old')
    await flush()
    expect(answer).toBeUndefined()
    fresh('new')
    await flush()
    expect(answer).toBe('new')
  })
  it('N12 returns the gate failure without running a body', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.held = 'no'
    page.answer = JSON.stringify({ ok: false, error: 'expired' })
    let answer: string | undefined
    void ask(page, 'gate', 'held', 'anchor', 'body', {}).then((v) => {
      answer = v
    })
    await flush()
    page.commit()
    await flush()
    expect(answer).toBe(page.answer)
    expect(page.runAsync).not.toHaveBeenCalled()
  })
  it('N13 never executes JavaScript on a never-loaded page', async () => {
    const executeJavaScript = vi.fn(async () => 'ok')
    const scripts = pageScripts({ getURL: () => '', executeJavaScript })
    await scripts.stamp()
    await expect(scripts.evaluate('held')).rejects.toThrow()
    await expect(scripts.runAsync('body', {})).rejects.toThrow()
    expect(executeJavaScript).not.toHaveBeenCalled()
  })
})

const GATE = 'https://rutracker.org/forum/tracker.php'
const INDEX = 'https://rutracker.org/forum/index.php'
const LOGIN = 'https://rutracker.org/forum/login.php'
const expired = JSON.stringify({ ok: false, error: 'expired' })
const guest = JSON.stringify({ ok: true, data: { connected: false, state: 'signed-out' } })
class GatedSite extends FakePage {
  cleared = false
  guest = false
  mode: 'auto' | 'manual' = 'auto'
  path = INDEX
  challenge = false
  runAsync = vi.fn(async () => (this.cleared ? 'results' : WAIT_CHALLENGE))
  navigate(url: string): void {
    super.navigate(url)
    if (url === INDEX) {
      this.path = INDEX
      this.challenge = false
      this.commit()
      return
    }
    this.path = url
    if (!this.cleared) {
      this.challenge = true
      this.commit()
      if (this.mode === 'auto') setTimeout(() => this.solve(), 3000)
    } else {
      this.challenge = false
      this.path = this.guest ? LOGIN : GATE
      this.commit()
    }
  }
  solve(): void {
    this.start()
    setTimeout(() => {
      this.cleared = true
      this.challenge = false
      this.path = this.guest ? LOGIN : GATE
      this.commit()
    }, 20000)
  }
  async evaluate(script: string): Promise<string> {
    if (script === 'held') return this.challenge ? 'no' : 'ok'
    if (this.challenge) return WAIT_CHALLENGE
    if (this.guest) return script === 'verify-anchor' ? guest : expired
    return anchor
  }
}

describe('path-gated site', () => {
  it('G1 recovers a challenged fetch on the gate, including the slow reload', async () => {
    vi.useFakeTimers()
    const page = new GatedSite()
    let result: string | undefined
    void ask(page, GATE, 'held', 'gate', 'searches', {}).then((v) => {
      result = v
    })
    await flush()
    await advance(24000)
    expect(page.navigations).toEqual([GATE])
    expect(result).toBe('results')
    const manual = new GatedSite()
    manual.mode = 'manual'
    let blocked: string | undefined
    void ask(manual, GATE, 'held', 'gate', 'searches', {}).then((v) => {
      blocked = v
    })
    await flush()
    await advance(1000)
    navigationStartListener(() => manual.start())({ isMainFrame: false, isSameDocument: false })
    await advance(14200)
    expect(blocked).toBe(WAIT_CHALLENGE)
  })
  it('G2 keeps a manual challenge and resumes without another navigation', async () => {
    vi.useFakeTimers()
    const page = new GatedSite()
    page.mode = 'manual'
    let result: string | undefined
    void ask(page, GATE, 'held', 'gate', 'searches', {}).then((v) => {
      result = v
    })
    await flush()
    await advance(15200)
    expect(result).toBe(WAIT_CHALLENGE)
    expect(sheetStartURL('check', page.challenge, GATE, LOGIN)).toBeUndefined()
    page.solve()
    await advance(20000)
    expect(sheetShouldClose('check', 'signed-in', true)).toBe(true)
    expect(await ask(page, GATE, 'held', 'gate', 'searches', {})).toBe('results')
    expect(page.navigations).toEqual([GATE])
  })
  it('G3 a signed-in ungated page neither closes nor confirms a check', () => {
    expect(sheetStartURL('check', false, GATE, LOGIN)).toBe(GATE)
    expect(sheetShouldClose('check', 'signed-in', false)).toBe(false)
    expect(sheetResultState('check', 'signed-in', false)).toBe('unknown')
  })
  it('G4 guest gate failure ends searches and files while verify returns state', async () => {
    vi.useFakeTimers()
    for (const body of ['searches', 'filesMany']) {
      const page = new GatedSite()
      page.path = ''
      page.guest = true
      page.evaluate = async (script) =>
        script === 'held' ? 'no' : page.challenge ? WAIT_CHALLENGE : expired
      let result: string | undefined
      void ask(page, GATE, 'held', 'gate', body, {}).then((v) => {
        result = v
      })
      await flush()
      await advance(24000)
      expect(result).toBe(expired)
      expect(page.runAsync).not.toHaveBeenCalled()
    }
    const page = new GatedSite()
    page.guest = true
    page.evaluate = async (script) =>
      script === 'held' ? 'no' : page.challenge ? WAIT_CHALLENGE : guest
    let result: string | undefined
    void ask(page, GATE, 'held', 'verify-anchor', 'verify', {}, false, true).then((v) => {
      result = v
    })
    await flush()
    await advance(24000)
    expect(result).toBe(guest)
  })
  it('G5 verify uses its gate answer after navigation and quiet never navigates', async () => {
    vi.useFakeTimers()
    const page = new GatedSite()
    let result: string | undefined
    void ask(page, GATE, 'held', 'verify-anchor', 'verify', {}, false, true).then((v) => {
      result = v
    })
    await flush()
    await advance(24000)
    expect(result).toBe(anchor)
    expect(page.runAsync).toHaveBeenCalledTimes(1)
    expect(page.navigations).toEqual([GATE])
    const cold = new GatedSite()
    cold.evaluate = async (script) => (script === 'held' ? 'no' : anchor)
    cold.cleared = true
    let answer: string | undefined
    void ask(cold, GATE, 'held', 'verify-anchor', 'verify', {}, false, true).then((v) => {
      answer = v
    })
    await advance(1)
    expect(answer).toBe(anchor)
    expect(cold.navigations).toEqual([GATE])
    expect(cold.runAsync).not.toHaveBeenCalled()
    const quiet = new GatedSite()
    expect(await ask(quiet, GATE, 'held', 'verify-anchor', 'verify', {}, true, true)).toBe(
      WAIT_CHALLENGE
    )
    expect(quiet.navigations).toEqual([])
  })
  it('G6 sign-in starts at the login path and accepts the signed-in redirect', () => {
    expect(sheetStartURL('signIn', false, GATE, LOGIN)).toBe(LOGIN)
    expect(sheetShouldClose('signIn', 'signed-in', false)).toBe(true)
    expect(sheetResultState('signIn', 'signed-in', false)).toBe('signed-in')
  })
})

describe('review regressions', () => {
  it('cold challenged body navigates once and unknown runs it', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.held = 'no'
    page.answer = JSON.stringify({ ok: true, data: { state: 'unknown' } })
    page.body = [WAIT_CHALLENGE]
    let answer: string | undefined
    void ask(page, 'gate', 'held', 'anchor', 'body', {}).then((v) => {
      answer = v
    })
    await flush()
    page.commit()
    await flush()
    expect(answer).toBe(WAIT_CHALLENGE)
    expect(page.navigations).toEqual(['gate'])
    expect(page.runAsync).toHaveBeenCalledTimes(1)
  })
  it('load releases listeners and stops on pre-commit failure or synchronous navigation error', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    const result = load(page, 'gate', 'anchor')
    await flush()
    page.fails.forEach((cb) => cb())
    expect(await result).toBe(UNREACHABLE)
    expect(page.stop).toHaveBeenCalledTimes(1)
    expect([page.commits.size, page.starts.size, page.fails.size]).toEqual([0, 0, 0])
    page.navigate = () => {
      throw new Error('destroyed')
    }
    expect(await load(page, 'gate', 'anchor')).toBe(UNREACHABLE)
    expect([page.commits.size, page.starts.size, page.fails.size]).toEqual([0, 0, 0])
  })
  it('load gives up at 75 seconds and stops the navigation', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    let result: string | undefined
    void load(page, 'gate', 'anchor').then((v) => {
      result = v
    })
    await flush()
    await advance(74999)
    expect(result).toBeUndefined()
    await advance(1)
    expect(result).toBe(UNREACHABLE)
    expect(page.stop).toHaveBeenCalledOnce()
  })
  it('body gives up after 100 seconds', async () => {
    vi.useFakeTimers()
    const page = new FakePage()
    page.runAsync.mockImplementation(() => new Promise(() => {}))
    let result: string | undefined
    void ask(page, 'gate', 'held', 'anchor', 'body', {}).then((v) => {
      result = v
    })
    await flush()
    await advance(99999)
    expect(result).toBeUndefined()
    await advance(1)
    expect(result).toBe(UNREACHABLE)
  })
  it('validates each metadata item and preserves per-item errors', async () => {
    const inspect = vi.fn(async () => ({ ok: true as const, data: 'ok' }))
    const oversized = Buffer.alloc(16 * 1024 * 1024 + 1, 100).toString('base64')
    const cap = 'ZA==' + '='.repeat(24 * 1024 * 1024)
    const results = await assembleFiles(
      [
        { topic: 'bad', b64: 'eA==' },
        { topic: 'large', b64: oversized },
        { topic: 'cap', b64: cap },
        { topic: 'error', error: 'site error' },
        { topic: 'good', b64: 'ZA==' }
      ],
      inspect
    )
    expect(results.map((x) => x.ok)).toEqual([false, false, false, false, true])
    expect(results[3]).toEqual({ release: 'error', ok: false, error: 'site error' })
    expect(inspect).toHaveBeenCalledTimes(1)
  })
  it('wires the gate and verify route, and forbids the ungated URL in production', async () => {
    expect(siteScripts(false)).toEqual({ url: RUTRACKER_GATE_URL, anchor: RUTRACKER_GATE_SCRIPT })
    expect(siteScripts(true)).toEqual({ url: RUTRACKER_GATE_URL, anchor: RUTRACKER_ANCHOR_SCRIPT })
    for (const f of ['src/main/torrent.ts', 'src/main/torrent-site-wait.ts'])
      expect(readFileSync(f, 'utf8')).not.toContain('index.php')
    const work = vi.fn(async () => 'ok')
    const queue = vi.fn(async (fn: () => Promise<string>) => fn())
    await verifyRoute(true, work, queue)
    expect(queue).not.toHaveBeenCalled()
    await verifyRoute(false, work, queue)
    expect(queue).toHaveBeenCalledOnce()
  })
  it('sheet starts uncommitted, keeps only fresh challenges and ignores same-document starts', () => {
    expect(sheetKeep({ state: 'challenge', marks: { stale: true } })).toBe(false)
    expect(sheetKeep({ state: 'challenge' })).toBe(true)
    expect(sheetStartup('check', { state: 'signed-in' }, GATE, LOGIN)).toEqual({
      committed: false,
      target: GATE
    })
    expect(sheetStartup('check', { state: 'challenge' }, GATE, LOGIN)).toEqual({
      committed: true,
      target: undefined
    })
    expect(sheetShouldClose('check', 'signed-in', false)).toBe(false)
    expect(sheetResultState('check', 'signed-in', false)).toBe('unknown')
    const cb = vi.fn()
    const listener = navigationStartListener(cb)
    listener({ isMainFrame: true, isSameDocument: true })
    listener({ isMainFrame: false, isSameDocument: false })
    expect(cb).not.toHaveBeenCalled()
    listener({ isMainFrame: true, isSameDocument: false })
    expect(cb).toHaveBeenCalledOnce()
    const fail = vi.fn()
    const onFail = navigationFailListener(fail)
    onFail(undefined, -3, '', '', true)
    onFail(undefined, -2, '', '', false)
    expect(fail).not.toHaveBeenCalled()
    onFail(undefined, -2, '', '', true)
    expect(fail).toHaveBeenCalledOnce()
  })
})
