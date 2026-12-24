/*
 * The scripts the three site browsers run inside RuTracker pages, run here in a
 * jsdom page the way a web view runs them: the classifier on HTML fixtures, the
 * navigation scripts on a loaded page, and the async bodies against a stub
 * `fetch`. Fixtures are written by hand; the Cloudflare interstitial keeps the
 * structure of a real capture (title, the noscript error text, the inline
 * `_cf_chl_opt`, the challenge-platform loader) and none of its values.
 */
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'
import {
  RUTRACKER_ACCOUNT_SCRIPT,
  RUTRACKER_ANCHOR_SCRIPT,
  RUTRACKER_CLASSIFY,
  RUTRACKER_FILES_BODY,
  RUTRACKER_GATED_PATHS,
  RUTRACKER_GATE_SCRIPT,
  RUTRACKER_GATE_URL,
  RUTRACKER_HELD_SCRIPT,
  RUTRACKER_METADATA_BODY,
  RUTRACKER_PAGE_SCRIPT,
  RUTRACKER_SEARCHES_BODY,
  RUTRACKER_SEARCH_SCRIPT,
  RUTRACKER_VERIFY_BODY,
  RUTRACKER_WAIT_CHALLENGE,
  RUTRACKER_WAIT_LOADING
} from '../../src/shared/torrent'

const ORIGIN = 'https://rutracker.org'
const EXPIRED = 'Your RuTracker session has expired. Sign in again.'
const REDIRECTED = 'RuTracker redirected to another site.'
const UNFAMILIAR = 'RuTracker returned an unfamiliar search page. Try again later.'
const PAGE_FOR_FILE = 'RuTracker returned a page instead of the torrent file. Try again later.'
const UNREACHABLE = 'Could not reach RuTracker. Check your connection and try again.'
const TOO_LARGE = 'RuTracker returned an unexpectedly large torrent file.'

// ── fixtures ──────────────────────────────────────────────────────────────────
const page = (body: string, head = ''): string =>
  `<!DOCTYPE html><html><head><title>RuTracker.org</title>${head}</head><body>${body}</body></html>`
const SIGNED_IN = page(
  '<div id="logged-in-username">fixture-user</div><a href="login.php?logout=1">Exit</a><div id="main">index</div>'
)
const GUEST = page(
  '<form id="login-form-quick"><input name="login_username" id="top-login-uname"><input name="login_password" id="top-login-pwd"></form>'
)
/** The structure of Cloudflare's "Just a moment..." page: a noscript error text (which a scripting-enabled web view never exposes as an element), the inline options, the loader. */
const INTERSTITIAL = `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title><meta http-equiv="refresh" content="360"></head><body><div class="main-wrapper" role="main"><div class="main-content"><noscript><div class="h2"><span id="challenge-error-text">Enable JavaScript and cookies to continue</span></div></noscript></div></div><script>(function(){window._cf_chl_opt = {cType: 'managed', cZone: 'rutracker.org'};var a = document.createElement('script');a.src = '/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1';document.getElementsByTagName('head')[0].appendChild(a);}());</script><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/x"></iframe></body></html>`
/** Only the options object: no noscript text, no frame. This is what a scripting-enabled web view has to go by. */
const INTERSTITIAL_OPTIONS_ONLY = page('<div class="main-content"></div>', '<script>window._cf_chl_opt = {cType: "managed"};</script>').replace('RuTracker.org', 'Just a moment...')
const NORMAL_WITH_LOADER = page('<div id="main">a normal page</div><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><script>window.__CF$cv$params={r:"x",t:"y"};</script>')
const EMPTY = '<!DOCTYPE html><html><head></head><body></body></html>'
const NOT_FOUND = page('<div id="logged-in-username">fixture-user</div><div class="msg">Не найдено</div>')
const UNKNOWN = page('<div id="main">a page nobody has seen</div>')

const row = (id: number, title: string, seeders: number, size: number): string =>
  `<tr><td class="t-title-col"><a class="tLink" href="viewtopic.php?t=${id}">${title}</a></td><td class="tor-size" data-ts_text="${size}">x</td><td class="seedmed"><b>${seeders}</b></td><td><a class="tr-dl" href="dl.php?t=${id}">dl</a></td></tr>`
const trackerPage = (rows: string, extra = '', signedIn = true): string =>
  page(
    `${signedIn ? '<div id="logged-in-username">fixture-user</div>' : ''}<table id="tor-tbl"><tbody>${rows}</tbody></table>${extra}`
  )

// ── harness ───────────────────────────────────────────────────────────────────
interface Scene {
  dom: JSDOM
}
/** A loaded page of the given HTML at the given address, as a web view holds it. */
function scene(html: string, url = `${ORIGIN}/forum/index.php`): Scene {
  return { dom: new JSDOM(html, { url }) }
}
const win = (s: Scene): Record<string, unknown> => s.dom.window as unknown as Record<string, unknown>
const stale = (s: Scene): void => {
  win(s).__szStale = 1
}
/** Pretend the document is still streaming in. */
const loading = (s: Scene): void => {
  Object.defineProperty(s.dom.window.document, 'readyState', { get: () => 'loading' })
}
/** An expression script, evaluated against the page the way evaluateJavaScript does. */
function evaluate(s: Scene, script: string): unknown {
  const w = s.dom.window
  return new Function('document', 'window', 'location', 'return ' + script)(w.document, w, w.location)
}
const json = (value: unknown): any => JSON.parse(String(value))

type Fetch = (url: string, init?: { signal?: AbortSignal }) => Promise<Response>
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>
/** An async body, run against the page with the arguments native code supplies. */
function body(s: Scene, script: string, args: Record<string, unknown>, fetchStub: Fetch): Promise<unknown> {
  const w = s.dom.window
  const names = Object.keys(args)
  const fn = new AsyncFunction(...names, 'fetch', 'document', 'window', 'location', 'DOMParser', script)
  return fn(...names.map((n) => args[n]), fetchStub, w.document, w, w.location, w.DOMParser)
}

const CP1251: Record<string, number> = { Ё: 0xa8, ё: 0xb8 }
/** Windows-1251 bytes for Latin and Cyrillic text, the site's charset. */
function cp1251(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => {
    const code = c.charCodeAt(0)
    if (code < 128) return code
    if (CP1251[c] !== undefined) return CP1251[c]
    if (code >= 0x410 && code <= 0x44f) return code - 0x410 + 0xc0
    throw new Error('not in the fixture charset: ' + c)
  })
}
function reply(
  payload: string | Uint8Array,
  options: { url: string; status?: number; headers?: Record<string, string> }
): Response {
  const r = new Response(payload as BodyInit, { status: options.status ?? 200, headers: options.headers })
  Object.defineProperty(r, 'url', { value: options.url })
  return r
}
const html = (url: string, text: string, headers: Record<string, string> = {}, status = 200): Response =>
  reply(text, { url, status, headers: { 'content-type': 'text/html; charset=UTF-8', ...headers } })
const torrentBytes = (n = 40): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i === 0 ? 100 : 65 + (i % 26)))
const torrent = (url: string, n?: number): Response =>
  reply(torrentBytes(n), { url, headers: { 'content-type': 'application/x-bittorrent' } })
const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const trackerURL = (nm: string, start = 0): string => `${ORIGIN}/forum/tracker.php?nm=${nm}&o=10&s=2&start=${start}`
const dlURL = (id: string): string => `${ORIGIN}/forum/dl.php?t=${id}`

/** A stub fetch that holds each request until `release` and records how many were in flight at once. */
function gated(answer: (url: string) => Response) {
  const waiting: Array<() => void> = []
  const state = { inFlight: 0, peak: 0, started: 0 }
  const fetchStub: Fetch = (url) => {
    state.started++
    state.inFlight++
    state.peak = Math.max(state.peak, state.inFlight)
    return new Promise<Response>((resolve) =>
      waiting.push(() => {
        state.inFlight--
        resolve(answer(url))
      })
    )
  }
  return { fetchStub, state, release: (): void => waiting.shift()?.() }
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const classify = (s: Scene, source = RUTRACKER_CLASSIFY): any =>
  new Function('document', 'window', 'location', source + '\nreturn szClassify(document)')(
    s.dom.window.document,
    s.dom.window,
    s.dom.window.location
  )

// ── C1 ─────────────────────────────────────────────────────────────────────────
describe('the classifier (C1)', () => {
  it('knows a signed-in page by its user marker, and by a logout control with no login form', () => {
    const c = classify(scene(SIGNED_IN))
    expect(c.state).toBe('signed-in')
    expect(c.marks).toMatchObject({ user: true, logout: true, login: false, cfForm: false, cfOpt: false })
    expect(classify(scene(page('<a href="login.php?logout=1">Exit</a>'))).state).toBe('signed-in')
    // a logout link beside a login form is a guest page that mentions logging out
    expect(classify(scene(page('<a href="login.php?logout=1">x</a><input name="login_username">'))).state).toBe(
      'signed-out'
    )
  })

  it('knows a guest page by its login form', () => {
    const c = classify(scene(GUEST, `${ORIGIN}/forum/login.php`))
    expect(c.state).toBe('signed-out')
    expect(c.marks).toMatchObject({ user: false, login: true })
    expect(c.path).toBe('/forum/login.php')
  })

  it('calls the Cloudflare interstitial a challenge, not an expired session', () => {
    const c = classify(scene(INTERSTITIAL, `${ORIGIN}/forum/login.php`))
    expect(c.state).toBe('challenge')
    expect(c.title).toBe('Just a moment...')
    expect(c.marks).toMatchObject({ cfForm: true, cfOpt: true, cfFrame: true, user: false, login: false })
  })

  it('needs only the options object when a web view hides the noscript text and the frame is not there yet', () => {
    const c = classify(scene(INTERSTITIAL_OPTIONS_ONLY))
    expect(c.marks).toMatchObject({ cfForm: false, cfFrame: false, cfOpt: true })
    expect(c.state).toBe('challenge')
    // the option object as the live page defines it, with no script text to read
    const live = scene(page('<div>x</div>'))
    win(live)._cf_chl_opt = {}
    expect(classify(live).state).toBe('challenge')
  })

  it('does not take the challenge-platform loader of a normal page for a challenge', () => {
    const c = classify(scene(NORMAL_WITH_LOADER))
    expect(c.state).toBe('unknown')
    expect(c.marks).toMatchObject({ cfForm: false, cfOpt: false, cfFrame: false })
  })

  it('tells a challenge page from an ordinary one: the negative control that makes the loader a challenge fails the normal page', () => {
    const control = RUTRACKER_CLASSIFY.replace(
      "cfFrame:q('iframe[src*=\"challenges.cloudflare.com\"],.cf-turnstile')",
      "cfFrame:q('script[src*=\"/cdn-cgi/challenge-platform/\"]')"
    ).replace('(marks.cfFrame&&!marks.table)', 'marks.cfFrame')
    expect(control).not.toBe(RUTRACKER_CLASSIFY)
    expect(classify(scene(NORMAL_WITH_LOADER), control).state).toBe('challenge')
    expect(classify(scene(NORMAL_WITH_LOADER)).state).toBe('unknown')
  })

  it('reads a Turnstile frame as a challenge only when no table or login form is there', () => {
    const frame = '<iframe src="https://challenges.cloudflare.com/x"></iframe>'
    expect(classify(scene(page(frame))).state).toBe('challenge')
    expect(classify(scene(page(frame + '<input name="login_username">'))).state).toBe('signed-out')
    expect(classify(scene(trackerPage(row(1, 'a', 1, 1), frame, false))).state).toBe('unknown')
  })

  it('answers unknown for an empty page and for a page nobody has seen, never an expired session', () => {
    expect(classify(scene(EMPTY)).state).toBe('unknown')
    expect(classify(scene(UNKNOWN)).state).toBe('unknown')
  })

  it('classifies a document built with DOMParser the same way, with stale and loading always false', () => {
    const s = scene(SIGNED_IN)
    stale(s)
    const w = s.dom.window
    const parsed = (text: string, url: string): any =>
      new Function(
        'document',
        'window',
        'location',
        'DOMParser',
        'text',
        'url',
        RUTRACKER_CLASSIFY + "\nreturn szClassify(new DOMParser().parseFromString(text, 'text/html'), url)"
      )(w.document, w, w.location, w.DOMParser, text, url)
    const challenge = parsed(INTERSTITIAL, `${ORIGIN}/forum/login.php`)
    expect(challenge.state).toBe('challenge')
    expect(challenge.marks).toMatchObject({ stale: false, loading: false })
    expect(challenge.path).toBe('/forum/login.php')
    expect(parsed(SIGNED_IN, `${ORIGIN}/forum/index.php`).state).toBe('signed-in')
    expect(parsed(INTERSTITIAL_OPTIONS_ONLY, `${ORIGIN}/forum/index.php`).state).toBe('challenge')
    expect(parsed(NORMAL_WITH_LOADER, `${ORIGIN}/forum/index.php`).state).toBe('unknown')
    // the live document is the one that is stamped
    expect(classify(s).marks).toMatchObject({ stale: true, loading: true })
  })

  it('holds the marks, the path and a title cut to 60 characters, and nothing else', () => {
    const long = page('<div id="logged-in-username">x</div>').replace('RuTracker.org', 'T'.repeat(200))
    const c = classify(scene(long, `${ORIGIN}/forum/tracker.php?nm=secret+words`))
    expect(Object.keys(c).sort()).toEqual(['marks', 'path', 'state', 'title'])
    expect(c.title).toHaveLength(60)
    expect(JSON.stringify(c)).not.toContain('secret')
  })

  it('serves the sheet: the page script returns the classification as JSON, stale marked', () => {
    const s = scene(INTERSTITIAL, `${ORIGIN}/forum/login.php`)
    expect(json(evaluate(s, RUTRACKER_PAGE_SCRIPT)).state).toBe('challenge')
    stale(s)
    expect(json(evaluate(s, RUTRACKER_PAGE_SCRIPT)).marks.stale).toBe(true)
  })

  it('keeps the account script a plain boolean that only the user marker satisfies', () => {
    expect(evaluate(scene(SIGNED_IN), RUTRACKER_ACCOUNT_SCRIPT)).toBe(true)
    expect(evaluate(scene(INTERSTITIAL), RUTRACKER_ACCOUNT_SCRIPT)).toBe(false)
    expect(evaluate(scene(GUEST), RUTRACKER_ACCOUNT_SCRIPT)).toBe(false)
  })
})

describe('the wait sentinels', () => {
  it('are the two exact strings native code compares with, each a valid failed result', () => {
    expect(RUTRACKER_WAIT_LOADING).toBe(
      '{"ok":false,"wait":"loading","error":"Could not reach RuTracker. Check your connection and try again."}'
    )
    expect(RUTRACKER_WAIT_CHALLENGE).toBe(
      '{"ok":false,"wait":"challenge","error":"RuTracker is checking the browser. Open the check to continue."}'
    )
    for (const sentinel of [RUTRACKER_WAIT_LOADING, RUTRACKER_WAIT_CHALLENGE])
      expect(json(sentinel)).toMatchObject({ ok: false, error: expect.any(String) })
  })
})

// ── C3, C9: the navigation scripts ────────────────────────────────────────────
describe('what a navigated page answers (C3)', () => {
  it('held says "ok" for a RuTracker page that is not a challenge, signed in or not', () => {
    for (const html of [SIGNED_IN, GUEST, UNKNOWN, EMPTY])
      expect(evaluate(scene(html), RUTRACKER_HELD_SCRIPT)).toBe('ok')
  })

  it('held says "no" for a challenge, a stamped page, and a page that is not on RuTracker', () => {
    expect(evaluate(scene(INTERSTITIAL), RUTRACKER_HELD_SCRIPT)).toBe('no')
    const stamped = scene(SIGNED_IN)
    stale(stamped)
    expect(evaluate(stamped, RUTRACKER_HELD_SCRIPT)).toBe('no')
    expect(evaluate(scene(SIGNED_IN, 'https://evil.test/forum/index.php'), RUTRACKER_HELD_SCRIPT)).toBe('no')
    expect(evaluate(scene(EMPTY, 'about:blank'), RUTRACKER_HELD_SCRIPT)).toBe('no')
  })

  it('anchor reports the state of the page it is on, with the diagnostic', () => {
    const signedIn = json(evaluate(scene(SIGNED_IN), RUTRACKER_ANCHOR_SCRIPT))
    expect(signedIn).toMatchObject({ ok: true, data: { connected: true, state: 'signed-in' } })
    expect(signedIn.data.diag).toMatchObject({ path: '/forum/index.php', marks: { user: true } })
    expect(json(evaluate(scene(GUEST), RUTRACKER_ANCHOR_SCRIPT))).toMatchObject({
      ok: true,
      data: { connected: false, state: 'signed-out' }
    })
  })

  it('anchor reports an unknown page as connected:false state:unknown, never as an expired session', () => {
    const unknown = json(evaluate(scene(UNKNOWN), RUTRACKER_ANCHOR_SCRIPT))
    expect(unknown).toMatchObject({ ok: true, data: { connected: false, state: 'unknown' } })
    expect(JSON.stringify(unknown)).not.toContain('expired')
  })

  it('anchor waits on a challenge and on a page that is still loading and not signed in', () => {
    expect(evaluate(scene(INTERSTITIAL), RUTRACKER_ANCHOR_SCRIPT)).toBe(RUTRACKER_WAIT_CHALLENGE)
    const streaming = scene(UNKNOWN)
    loading(streaming)
    expect(evaluate(streaming, RUTRACKER_ANCHOR_SCRIPT)).toBe(RUTRACKER_WAIT_LOADING)
    // the user marker comes early in the page: that is already the answer
    const early = scene(SIGNED_IN)
    loading(early)
    expect(json(evaluate(early, RUTRACKER_ANCHOR_SCRIPT))).toMatchObject({ ok: true, data: { state: 'signed-in' } })
  })
})

describe('a stamped page and another origin (C9)', () => {
  const navigation = { anchor: RUTRACKER_ANCHOR_SCRIPT, search: RUTRACKER_SEARCH_SCRIPT }

  it.each(Object.entries(navigation))('%s returns WAIT_LOADING while the page is the stamped previous one', (_name, script) => {
    const s = scene(trackerPage(row(1, 'Album', 5, 100)))
    stale(s)
    expect(evaluate(s, script)).toBe(RUTRACKER_WAIT_LOADING)
  })

  it.each(Object.entries(navigation))('%s fails with the redirect message on another origin', (_name, script) => {
    const s = scene(trackerPage(row(1, 'Album', 5, 100)), 'https://evil.test/forum/tracker.php')
    expect(json(evaluate(s, script))).toEqual({ ok: false, error: REDIRECTED })
  })

  it.each(Object.entries(navigation))('%s waits for the stamp before it judges the origin of a blank page', (_name, script) => {
    const s = scene(EMPTY, 'about:blank')
    stale(s)
    expect(evaluate(s, script)).toBe(RUTRACKER_WAIT_LOADING)
    const unstamped = scene(EMPTY, 'about:blank')
    expect(json(evaluate(unstamped, script))).toEqual({ ok: false, error: REDIRECTED })
  })
})

// ── the older navigated search script, with the classifier inside ─────────────
describe('the navigated search script', () => {
  const rows = row(11, 'Small', 3, 300) + row(12, 'Big', 40, 4000) + row(11, 'Small again', 99, 1)

  it('reads the table: seeders descending, one entry per release, the offset from the address', () => {
    const answer = json(evaluate(scene(trackerPage(rows, '<a href="tracker.php?start=100">3</a>'), trackerURL('x', 50)), RUTRACKER_SEARCH_SCRIPT))
    expect(answer).toEqual({
      ok: true,
      data: {
        releases: [
          { id: '12', title: 'Big', size: 4000, seeders: 40 },
          { id: '11', title: 'Small', size: 300, seeders: 3 }
        ],
        nextOffset: 100,
        hasMore: true
      }
    })
  })

  it('answers a Cloudflare interstitial with the challenge sentinel, not an expired session', () => {
    const answer = evaluate(scene(INTERSTITIAL, trackerURL('x')), RUTRACKER_SEARCH_SCRIPT)
    expect(answer).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('answers a guest page with the expired message', () => {
    expect(json(evaluate(scene(GUEST, `${ORIGIN}/forum/login.php`), RUTRACKER_SEARCH_SCRIPT))).toEqual({
      ok: false,
      error: EXPIRED
    })
  })

  it('reads a table with no signed-in marker, and a signed-in "not found" page as an empty list', () => {
    const noMarker = json(evaluate(scene(trackerPage(row(7, 'Album', 2, 20), '', false), trackerURL('x')), RUTRACKER_SEARCH_SCRIPT))
    expect(noMarker.data.releases).toHaveLength(1)
    expect(json(evaluate(scene(NOT_FOUND, trackerURL('x')), RUTRACKER_SEARCH_SCRIPT))).toEqual({
      ok: true,
      data: { releases: [], nextOffset: 50, hasMore: false }
    })
  })

  it('names an unfamiliar page, with the markers it matched and no page content', () => {
    const answer = json(evaluate(scene(UNKNOWN, trackerURL('secret words')), RUTRACKER_SEARCH_SCRIPT))
    expect(answer).toMatchObject({ ok: false, error: UNFAMILIAR })
    expect(answer.diag).toMatchObject({ path: '/forum/tracker.php', marks: { table: false, user: false } })
    expect(JSON.stringify(answer)).not.toContain('secret')
  })

  it('waits for the whole table: a page still streaming in is not an answer, even when signed in', () => {
    const streaming = scene(trackerPage(row(1, 'Half', 1, 1)), trackerURL('x'))
    loading(streaming)
    expect(evaluate(streaming, RUTRACKER_SEARCH_SCRIPT)).toBe(RUTRACKER_WAIT_LOADING)
  })
})

// ── C2: the searches body ─────────────────────────────────────────────────────
describe('the searches body (C2)', () => {
  const holder = (): Scene => scene(SIGNED_IN) // the page the browser holds is index.php
  const good = (url: string): Response =>
    html(url, trackerPage(row(21, 'Joe Cocker - Greatest Hits', 12, 5000)), { 'content-type': 'text/html; charset=windows-1251' })
  const urls = [trackerURL('a'), trackerURL('b'), trackerURL('c')]
  const run = (answer: (url: string) => Response | Promise<Response>, list = urls): Promise<unknown> =>
    body(holder(), RUTRACKER_SEARCHES_BODY, { urls: list }, async (url) => answer(url))

  it('returns one entry per URL in order', async () => {
    const answer = json(await run((url) => good(url)))
    expect(answer.ok).toBe(true)
    expect(answer.data.results).toHaveLength(3)
    expect(answer.data.results[0]).toEqual({
      ok: true,
      data: { releases: [{ id: '21', title: 'Joe Cocker - Greatest Hits', size: 5000, seeders: 12 }], nextOffset: 50, hasMore: false }
    })
  })

  it('settles the whole request on a challenge: an interstitial body on any response', async () => {
    const answer = await run((url) => (url === urls[1] ? html(url, INTERSTITIAL, {}, 403) : good(url)))
    expect(answer).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('settles the whole request on a challenge: the cf-mitigated header, whatever the body', async () => {
    const answer = await run((url) => (url === urls[2] ? html(url, 'blocked', { 'cf-mitigated': 'challenge' }, 403) : good(url)))
    expect(answer).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('settles the whole request on a guest page: the expired message', async () => {
    const answer = json(await run((url) => (url === urls[0] ? html(url, GUEST) : good(url))))
    expect(answer).toEqual({ ok: false, error: EXPIRED })
  })

  it('reads a table that has no signed-in marker, and a signed-in "not found" page as an empty list', async () => {
    const answer = json(
      await run(
        (url) =>
          url === urls[0]
            ? html(url, trackerPage(row(5, 'No marker', 1, 1), '', false))
            : url === urls[1]
              ? html(url, NOT_FOUND)
              : good(url)
      )
    )
    expect(answer.data.results[0].ok).toBe(true)
    expect(answer.data.results[0].data.releases[0].id).toBe('5')
    expect(answer.data.results[1]).toEqual({ ok: true, data: { releases: [], nextOffset: 50, hasMore: false } })
  })

  it('gives an unfamiliar page its own entry, with the diagnostic, and still answers the others', async () => {
    const answer = json(await run((url) => (url === urls[1] ? html(url, UNKNOWN) : good(url))))
    expect(answer.ok).toBe(true)
    expect(answer.data.results[1]).toMatchObject({ ok: false, error: UNFAMILIAR })
    expect(answer.data.results[1].diag).toMatchObject({ path: '/forum/tracker.php', marks: { table: false } })
    expect(answer.data.results[0].ok).toBe(true)
    expect(answer.data.results[2].ok).toBe(true)
  })

  it('fails one entry when its fetch throws, and the whole request only when every fetch does', async () => {
    const some = json(await run((url) => { if (url === urls[1]) throw new TypeError('network'); return good(url) }))
    expect(some.data.results[1]).toEqual({ ok: false, error: UNREACHABLE })
    expect(some.data.results[0].ok).toBe(true)
    const all = json(await run(() => { throw new TypeError('network') }))
    expect(all).toEqual({ ok: false, error: UNREACHABLE })
  })

  it('refuses a response from another site', async () => {
    const answer = json(await run((url) => (url === urls[0] ? html('https://evil.test/x', GUEST) : good(url))))
    expect(answer).toEqual({ ok: false, error: REDIRECTED })
  })
})

describe('the searches body reads the fetched page, not the page the browser holds', () => {
  const holder = (): Scene => scene(SIGNED_IN) // index.php: no `start` in its address
  const run = (answer: (url: string) => Response, list: string[]): Promise<unknown> =>
    body(holder(), RUTRACKER_SEARCHES_BODY, { urls: list }, async (url) => answer(url))

  it('decodes windows-1251 bytes into Cyrillic titles (C2b)', async () => {
    const title = 'Кино - Группа крови (1988) MP3'
    const url = trackerURL('%CA%E8%ED%EE')
    const answer = json(
      await run(
        () => reply(cp1251(trackerPage(row(31, title, 9, 700))), { url, headers: { 'content-type': 'text/html; charset=windows-1251' } }),
        [url]
      )
    )
    expect(answer.data.results[0].data.releases[0].title).toBe(title)
  })

  it('assumes windows-1251 when the response names no charset (C2b)', async () => {
    const url = trackerURL('x')
    const answer = json(await run(() => reply(cp1251(trackerPage(row(32, 'Ёлка - Альбом', 1, 1))), { url }), [url]))
    expect(answer.data.results[0].data.releases[0].title).toBe('Ёлка - Альбом')
  })

  it('honours another charset the response names', async () => {
    const url = trackerURL('x')
    const utf8 = new TextEncoder().encode(trackerPage(row(33, 'Кино', 1, 1)))
    const answer = json(await run(() => reply(utf8, { url, headers: { 'content-type': 'text/html; charset=utf-8' } }), [url]))
    expect(answer.data.results[0].data.releases[0].title).toBe('Кино')
  })

  it('takes nextOffset and hasMore from the fetched address and its own links (C2d)', async () => {
    const url = trackerURL('x', 50)
    const more = '<a href="tracker.php?nm=x&start=100">3</a><a href="tracker.php?nm=x&start=0">1</a>'
    const answer = json(await run(() => html(url, trackerPage(row(41, 'Album', 3, 30), more)), [url]))
    expect(answer.data.results[0].data).toMatchObject({ nextOffset: 100, hasMore: true })
    const last = json(await run(() => html(url, trackerPage(row(41, 'Album', 3, 30), '<a href="tracker.php?nm=x&start=0">1</a>')), [url]))
    expect(last.data.results[0].data).toMatchObject({ nextOffset: 100, hasMore: false })
  })

  it('keeps each URL its own offset when three are asked at once (C2d)', async () => {
    const list = [trackerURL('a', 0), trackerURL('b', 50), trackerURL('c', 100)]
    const answer = json(await run((url) => html(url, trackerPage(row(51, 'Album', 1, 1))), list))
    expect(answer.data.results.map((r: any) => r.data.nextOffset)).toEqual([50, 100, 150])
  })

  it('starts all three fetches before any answers (C2c)', async () => {
    const list = [trackerURL('a'), trackerURL('b'), trackerURL('c')]
    const g = gated((url) => html(url, trackerPage(row(61, 'Album', 1, 1))))
    const result = body(holder(), RUTRACKER_SEARCHES_BODY, { urls: list }, g.fetchStub)
    await settle()
    expect(g.state.inFlight).toBe(3)
    for (let i = 0; i < 3; i++) g.release()
    expect(json(await result).data.results).toHaveLength(3)
    expect(g.state.peak).toBe(3)
  })
})

describe('the files body (C4, C2c)', () => {
  const holder = (): Scene => scene(SIGNED_IN)
  const run = (answer: (url: string) => Response, topics: string[]): Promise<unknown> =>
    body(holder(), RUTRACKER_FILES_BODY, { topics }, async (url) => answer(url))

  it('returns each torrent as base64 beside the topic it belongs to', async () => {
    const answer = json(await run((url) => torrent(url, 30 + Number(url.split('=')[1])), ['1', '2']))
    expect(answer.data.results).toEqual([
      { topic: '1', b64: b64(torrentBytes(31)) },
      { topic: '2', b64: b64(torrentBytes(32)) }
    ])
  })

  it('settles the whole request on a challenge: the cf-mitigated header', async () => {
    const answer = await run((url) => (url === dlURL('2') ? html(url, 'x', { 'cf-mitigated': 'challenge' }, 403) : torrent(url)), ['1', '2', '3'])
    expect(answer).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('settles the whole request on a challenge: an interstitial where the file should be', async () => {
    expect(await run((url) => html(url, INTERSTITIAL, {}, 403), ['1'])).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('settles the whole request on a guest page: the expired message, not "may have expired"', async () => {
    const answer = json(await run((url) => (url === dlURL('3') ? html(url, GUEST) : torrent(url)), ['1', '2', '3']))
    expect(answer).toEqual({ ok: false, error: EXPIRED })
  })

  it('gives any other page its own "returned a page" error and still delivers the other topics', async () => {
    const answer = json(
      await run((url) => (url === dlURL('2') ? html(url, UNKNOWN) : url === dlURL('3') ? html(url, 'Not Found', {}, 404) : torrent(url)), ['1', '2', '3'])
    )
    expect(answer.ok).toBe(true)
    expect(answer.data.results[0]).toEqual({ topic: '1', b64: b64(torrentBytes()) })
    expect(answer.data.results[1]).toEqual({ topic: '2', error: PAGE_FOR_FILE })
    expect(answer.data.results[2]).toEqual({ topic: '3', error: PAGE_FOR_FILE })
    expect(JSON.stringify(answer)).not.toContain('expired')
  })

  it('does not take a non-2xx answer for a torrent even when its first byte is "d"', async () => {
    const answer = json(await run((url) => reply(torrentBytes(), { url, status: 500 }), ['1']))
    expect(answer.data.results[0]).toEqual({ topic: '1', error: PAGE_FOR_FILE })
  })

  it('refuses a response from another site', async () => {
    expect(json(await run(() => torrent('https://evil.test/dl.php?t=1'), ['1']))).toEqual({ ok: false, error: REDIRECTED })
  })

  it('refuses a torrent over 16 MiB, and answers the rest once 32 MiB have been delivered', async () => {
    const big = (url: string, n: number): Response => torrent(url, n)
    const oversized = json(await run((url) => big(url, 16 * 1024 * 1024 + 1), ['1']))
    expect(oversized.data.results[0]).toEqual({ topic: '1', error: TOO_LARGE })
    const mib15 = 15 * 1024 * 1024
    const answer = json(await run((url) => big(url, mib15), ['1', '2', '3']))
    expect(answer.data.results[0].b64).toBeTypeOf('string')
    expect(answer.data.results[1].b64).toBeTypeOf('string')
    expect(answer.data.results[2]).toEqual({ topic: '3', error: TOO_LARGE })
  })

  it('never has more than five fetches in flight, however many topics are asked (C2c)', async () => {
    const topics = Array.from({ length: 10 }, (_, i) => String(100 + i))
    const g = gated((url) => torrent(url))
    const result = body(holder(), RUTRACKER_FILES_BODY, { topics }, g.fetchStub)
    await settle()
    expect(g.state.inFlight).toBe(5)
    g.release()
    await settle()
    expect(g.state.inFlight).toBe(5) // the sixth took the place of the first
    for (let i = 0; i < 9; i++) {
      g.release()
      await settle()
    }
    expect(json(await result).data.results).toHaveLength(10)
    expect(g.state.peak).toBe(5)
    expect(g.state.started).toBe(10)
  })

  it('stops starting new fetches once a challenge has settled the request', async () => {
    const topics = Array.from({ length: 10 }, (_, i) => String(200 + i))
    const g = gated((url) => html(url, 'x', { 'cf-mitigated': 'challenge' }, 403))
    const result = body(holder(), RUTRACKER_FILES_BODY, { topics }, g.fetchStub)
    await settle()
    g.release()
    await settle()
    for (let i = 0; i < 4; i++) g.release()
    expect(await result).toBe(RUTRACKER_WAIT_CHALLENGE)
    expect(g.state.started).toBeLessThan(10)
  })
})

describe('the verify body', () => {
  const asked: string[] = []
  const run = (answer: (url: string) => Response): Promise<unknown> => {
    asked.length = 0
    return body(scene(SIGNED_IN), RUTRACKER_VERIFY_BODY, {}, async (url) => {
      asked.push(url)
      return answer(url)
    })
  }
  const gate = RUTRACKER_GATE_URL

  it('says signed in, signed out, or unknown from the gate page it fetches', async () => {
    expect(json(await run(() => html(gate, SIGNED_IN)))).toMatchObject({ ok: true, data: { connected: true, state: 'signed-in' } })
    // a guest's gate load ends on login.php
    expect(json(await run(() => html(`${ORIGIN}/forum/login.php`, GUEST)))).toMatchObject({
      ok: true,
      data: { connected: false, state: 'signed-out' }
    })
    const unknown = json(await run(() => html(gate, UNKNOWN)))
    expect(unknown).toMatchObject({ ok: true, data: { connected: false, state: 'unknown' } })
    expect(JSON.stringify(unknown)).not.toContain('expired')
    expect(unknown.data.diag).toMatchObject({ path: '/forum/tracker.php', marks: { user: false, login: false } })
  })

  it('waits on a challenge, by header or by page', async () => {
    expect(await run(() => html(gate, 'x', { 'cf-mitigated': 'challenge' }, 403))).toBe(RUTRACKER_WAIT_CHALLENGE)
    expect(await run(() => html(gate, INTERSTITIAL, {}, 403))).toBe(RUTRACKER_WAIT_CHALLENGE)
  })

  it('fails as unreachable when the fetch throws, and refuses another site', async () => {
    expect(json(await run(() => { throw new TypeError('offline') }))).toEqual({ ok: false, error: UNREACHABLE })
    expect(json(await run(() => html('https://evil.test/', SIGNED_IN)))).toEqual({ ok: false, error: REDIRECTED })
  })
})

// ── C10: the gate ─────────────────────────────────────────────────────────────
describe('the gate: path-scoped Cloudflare (C10)', () => {
  const at = (path: string) => `${ORIGIN}${path}`
  const GATE_LINE = "\nif(c.state==='signed-out')return szDecide('expired');"

  it('is bare tracker.php, and its gated paths are the three navigable ones measured as challenged', () => {
    expect(RUTRACKER_GATE_URL).toBe('https://rutracker.org/forum/tracker.php')
    expect(RUTRACKER_GATED_PATHS).toEqual(['/forum/tracker.php', '/forum/login.php', '/forum/viewtopic.php'])
    expect(new URL(RUTRACKER_GATE_URL).search).toBe('')
  })

  it('the verify body requests the gate and nothing else: never index.php', async () => {
    const asked: string[] = []
    await body(scene(SIGNED_IN), RUTRACKER_VERIFY_BODY, {}, async (url) => {
      asked.push(url)
      return html(RUTRACKER_GATE_URL, SIGNED_IN)
    })
    expect(asked).toEqual([RUTRACKER_GATE_URL])
    expect(RUTRACKER_VERIFY_BODY).not.toContain('index.php')
  })

  describe('the gate script', () => {
    it('answers the expired failure at once on a settled guest page, and runs no body', () => {
      expect(json(evaluate(scene(GUEST, at('/forum/login.php')), RUTRACKER_GATE_SCRIPT))).toEqual({ ok: false, error: EXPIRED })
      expect(json(evaluate(scene(GUEST, RUTRACKER_GATE_URL), RUTRACKER_GATE_SCRIPT))).toEqual({ ok: false, error: EXPIRED })
    })

    it('answers the state object on a signed-in page and on an unknown one, which is never expired', () => {
      expect(json(evaluate(scene(SIGNED_IN, RUTRACKER_GATE_URL), RUTRACKER_GATE_SCRIPT))).toMatchObject({
        ok: true,
        data: { connected: true, state: 'signed-in', diag: { path: '/forum/tracker.php' } }
      })
      const unknown = json(evaluate(scene(UNKNOWN, RUTRACKER_GATE_URL), RUTRACKER_GATE_SCRIPT))
      expect(unknown).toMatchObject({ ok: true, data: { connected: false, state: 'unknown' } })
      expect(JSON.stringify(unknown)).not.toContain('expired')
    })

    it('waits on a challenge and on a stamped page, and does not call a streaming guest page expired yet', () => {
      expect(evaluate(scene(INTERSTITIAL, RUTRACKER_GATE_URL), RUTRACKER_GATE_SCRIPT)).toBe(RUTRACKER_WAIT_CHALLENGE)
      for (const html of [SIGNED_IN, GUEST]) {
        const stamped = scene(html, RUTRACKER_GATE_URL)
        stale(stamped)
        expect(evaluate(stamped, RUTRACKER_GATE_SCRIPT)).toBe(RUTRACKER_WAIT_LOADING)
      }
      const streaming = scene(GUEST, at('/forum/login.php'))
      loading(streaming)
      expect(evaluate(streaming, RUTRACKER_GATE_SCRIPT)).toBe(RUTRACKER_WAIT_LOADING)
      const early = scene(SIGNED_IN, RUTRACKER_GATE_URL)
      loading(early)
      expect(json(evaluate(early, RUTRACKER_GATE_SCRIPT))).toMatchObject({ ok: true, data: { state: 'signed-in' } })
    })

    it('refuses another site like the anchor does', () => {
      expect(json(evaluate(scene(GUEST, 'https://evil.test/forum/login.php'), RUTRACKER_GATE_SCRIPT))).toEqual({
        ok: false,
        error: REDIRECTED
      })
    })

    it('is the anchor script and one added line: a settled signed-out page is the only difference', () => {
      expect(RUTRACKER_GATE_SCRIPT).not.toBe(RUTRACKER_ANCHOR_SCRIPT)
      expect(RUTRACKER_GATE_SCRIPT.replace(GATE_LINE, '')).toBe(RUTRACKER_ANCHOR_SCRIPT)
      for (const html of [SIGNED_IN, UNKNOWN, INTERSTITIAL])
        expect(evaluate(scene(html, RUTRACKER_GATE_URL), RUTRACKER_GATE_SCRIPT)).toBe(
          evaluate(scene(html, RUTRACKER_GATE_URL), RUTRACKER_ANCHOR_SCRIPT)
        )
      // the anchor still reports a guest page as a state, which is what verify wants
      expect(json(evaluate(scene(GUEST, at('/forum/login.php')), RUTRACKER_ANCHOR_SCRIPT))).toMatchObject({
        ok: true,
        data: { connected: false, state: 'signed-out' }
      })
    })
  })

  describe('the page script: passed', () => {
    const pageOf = (html: string, path: string, how?: (s: Scene) => void): any => {
      const s = scene(html, at(path))
      how?.(s)
      return json(evaluate(s, RUTRACKER_PAGE_SCRIPT))
    }

    const fixtures: Record<string, string> = {
      'a signed-in page': SIGNED_IN,
      'a guest page': GUEST,
      'a challenge': INTERSTITIAL,
      'an unknown page': UNKNOWN,
      'an empty page': EMPTY
    }
    it.each([
      ['a signed-in page', '/forum/tracker.php', true],
      ['a signed-in page', '/forum/viewtopic.php', true],
      ['a signed-in page', '/forum/login.php', true],
      ['a guest page', '/forum/login.php', true],
      ['a guest page', '/forum/tracker.php', true],
      ['a signed-in page', '/forum/index.php', false],
      ['a guest page', '/forum/index.php', false],
      ['a signed-in page', '/forum/dl.php', false],
      ['a challenge', '/forum/login.php', false],
      ['a challenge', '/forum/tracker.php', false],
      ['an unknown page', '/forum/tracker.php', false],
      ['an empty page', '/forum/tracker.php', false]
    ])('%s at %s: passed is %s', (what, path, expected) => {
      expect(pageOf(fixtures[what], path).passed).toBe(expected)
    })

    it('is false while the page is loading or stamped as the previous page, whatever it shows', () => {
      expect(pageOf(GUEST, '/forum/login.php', loading).passed).toBe(false)
      expect(pageOf(SIGNED_IN, '/forum/tracker.php', loading).passed).toBe(false)
      for (const [html, path] of [[SIGNED_IN, '/forum/tracker.php'], [GUEST, '/forum/login.php']]) {
        const stamped = pageOf(html, path, stale)
        expect(stamped.passed, path).toBe(false)
        expect(stamped.marks.stale).toBe(true)
      }
    })

    it('keeps the classification it always carried, and `passed` is a boolean', () => {
      const page = pageOf(SIGNED_IN, '/forum/tracker.php')
      expect(page).toMatchObject({ state: 'signed-in', path: '/forum/tracker.php', marks: { user: true } })
      expect(page.title).toEqual(expect.any(String))
      expect(typeof page.passed).toBe('boolean')
      expect(typeof pageOf(INTERSTITIAL, '/forum/index.php').passed).toBe('boolean')
    })
  })
})

describe('the one-file body older site browsers still use', () => {
  const run = (answer: (url: string) => Response): Promise<unknown> =>
    body(scene(SIGNED_IN), RUTRACKER_METADATA_BODY, { topic: '77' }, async (url) => answer(url))
  const thrown = async (answer: (url: string) => Response): Promise<string> => {
    try {
      await run(answer)
    } catch (error) {
      return (error as Error).message
    }
    return ''
  }

  it('returns the torrent as base64', async () => {
    expect(await run((url) => torrent(url))).toBe(b64(torrentBytes()))
  })

  it('throws the table messages, so a site browser that only knows thrown errors still shows the right words', async () => {
    expect(await thrown((url) => html(url, INTERSTITIAL, {}, 403))).toBe('RuTracker is checking the browser. Open the check to continue.')
    expect(await thrown((url) => html(url, 'x', { 'cf-mitigated': 'challenge' }, 403))).toBe('RuTracker is checking the browser. Open the check to continue.')
    expect(await thrown((url) => html(url, GUEST))).toBe(EXPIRED)
    expect(await thrown((url) => html(url, UNKNOWN))).toBe(PAGE_FOR_FILE)
    expect(await thrown((url) => torrent('https://evil.test/dl.php?t=77'))).toBe(REDIRECTED)
  })
})
