/**
 * Screen-level regressions for the phone's RuTracker screen.
 *
 * Every query goes by accessibilityRole/Label/State and rendered text, and every lookup THROWS when
 * it finds nothing, so a missing control fails the test instead of passing it vacuously. The
 * engine is the fixture's own transport plus the gates a test needs (hold the title request, hold
 * a wave of file lists, hold a check), so a test can look at the screen mid-request.
 */
import React from 'react'
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer'
import { Alert, AppState, Keyboard, ScrollView, StyleSheet } from 'react-native'
import { nightStudioNativeTheme } from '@singz/ui/native'
import type { TorrentRequest, TorrentResult, TorrentTransport } from '../../src/shared/torrent'
import type { TorrentFindMatch } from '../../src/shared/torrent-find'
import type { TorrentFindSessionState } from '../../src/shared/torrent-find-session'
import { i18nSetLocale } from '../src/gen/training-lib'
import { KIT } from '../src/ui/tokens'
import { TEST } from '../src/ui/testhooks'
import * as fixtureModule from '../src/ui/TorrentFixture'
import type { TorrentFixtureScenario, TorrentFixtureTransport } from '../src/ui/TorrentFixture'

const mockNav = { setOptions: jest.fn() }
const mockPreventRemove = jest.fn()

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNav,
  usePreventRemove: (...args: unknown[]) => mockPreventRemove(...args)
}))

const realCreate = fixtureModule.createFixtureTransport

// Loaded with the file, not inside the first test's mount(): a cold transform of the
// screen's module tree counted against S1's 5 s timeout and exceeded it on CI (2.1 s
// even on a fast Mac with --no-cache). The mocks above are hoisted, so they still apply.
const Screen = require('../src/ui/TorrentScreen').default as React.ComponentType<{
  onClose: () => void
  onImport: (file: unknown) => void
}>
const FindResults = require('../src/ui/TorrentFind')
  .TorrentFindResults as typeof import('../src/ui/TorrentFind').TorrentFindResults

interface EngineOptions {
  /** Let this many `filesMany` requests through, then hold the next one until allowFiles() or open(). */
  holdFilesAfter?: number
  /** Hold every title request (`searches`) until openSearches(). */
  holdSearches?: boolean
  /** Hold every `verify` until openVerify(). */
  holdVerify?: boolean
  /** Hold only a quiet `verify` (the keep-alive) until openVerify(). */
  holdQuietVerify?: boolean
  failConsume?: boolean
  /** From the `after`-th `filesMany` on, answer `error` until a `connect` (a check or a sign-in) is asked. */
  failFilesAfter?: { after: number; error: string }
  /** Answer every title request with this error. */
  failSearch?: string
}
type Engine = TorrentFixtureTransport & {
  open(): void
  allowFiles(n: number): void
  openSearches(): void
  openVerify(): void
}

/** The fixture's own transport, plus the gates a screen test needs. */
function makeEngine(scenario: TorrentFixtureScenario, opts: EngineOptions = {}): Engine {
  const real = realCreate(scenario)
  const asked: TorrentRequest[] = []
  let files = 0
  let allowed = opts.holdFilesAfter ?? Infinity
  const waitingFiles: Array<{ n: number; resolve: () => void }> = []
  const waitingSearches: Array<() => void> = []
  const waitingVerify: Array<() => void> = []
  let searchesOpen = !opts.holdSearches
  let verifyOpen = false
  let blockedNow = !!opts.failFilesAfter
  const engine = (async (request: TorrentRequest): Promise<TorrentResult> => {
    asked.push({ ...request })
    if (request.op === 'connect') blockedNow = false
    if (request.op === 'filesMany') {
      const n = ++files
      if (blockedNow && n > opts.failFilesAfter!.after) return { ok: false, error: opts.failFilesAfter!.error }
      if (n > allowed) await new Promise<void>(resolve => waitingFiles.push({ n, resolve }))
    }
    if (request.op === 'searches' && !searchesOpen)
      await new Promise<void>(resolve => waitingSearches.push(resolve))
    if (request.op === 'verify' && !verifyOpen) {
      const quiet = request.quiet === true
      if (opts.holdVerify || (opts.holdQuietVerify && quiet))
        await new Promise<void>(resolve => waitingVerify.push(resolve))
    }
    if ((request.op === 'search' || request.op === 'searches') && opts.failSearch)
      return { ok: false, error: opts.failSearch }
    if (request.op === 'consume' && opts.failConsume) {
      await real(request).catch(() => undefined)
      return { ok: false, error: 'The copy failed.' }
    }
    return real(request)
  }) as Engine
  engine.asked = asked
  engine.release = () => real.release()
  engine.allowFiles = n => {
    allowed += n
    for (const w of waitingFiles.splice(0)) if (w.n <= allowed) w.resolve()
    else waitingFiles.push(w)
  }
  engine.open = () => {
    allowed = Infinity
    waitingFiles.splice(0).forEach(w => w.resolve())
  }
  engine.openSearches = () => {
    searchesOpen = true
    waitingSearches.splice(0).forEach(resolve => resolve())
  }
  engine.openVerify = () => {
    verifyOpen = true
    waitingVerify.splice(0).forEach(resolve => resolve())
  }
  return engine
}

let tree: TestRenderer.ReactTestRenderer | null = null
let engine!: Engine
let appStateHandler: ((state: string) => void) | null = null
const onClose = jest.fn()
const onImport = jest.fn()

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++)
    await act(async () => {
      await Promise.resolve()
    })
}

async function mount(scenario: TorrentFixtureScenario, opts: EngineOptions = {}): Promise<void> {
  engine = makeEngine(scenario, opts)
  TEST!.torrentFixture = scenario
  jest.spyOn(fixtureModule, 'createFixtureTransport').mockImplementation(() => engine)
  TEST!.torrentFixtureScript = false
  // the screen's foreground listener, captured so a test can bring the app back
  appStateHandler = null
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, handler: (s: string) => void) => {
    appStateHandler = handler
    return { remove: jest.fn() }
  }) as never)
  await act(async () => {
    tree = TestRenderer.create(<Screen onClose={onClose} onImport={onImport} />)
  })
  await settle()
}

beforeEach(() => {
  jest.useFakeTimers()
  onClose.mockClear()
  onImport.mockClear()
  mockNav.setOptions.mockClear()
  mockPreventRemove.mockClear()
})
function teardown(): void {
  act(() => {
    tree?.unmount()
  })
  tree = null
  jest.restoreAllMocks()
  jest.useRealTimers()
  delete TEST!.torrentFixture
  delete TEST!.torrentFixtureScript
  i18nSetLocale('en')
}
afterEach(teardown)
// The first render pulls the screen's lazily required React Native components and kit
// pieces through the transform. With a cold cache on a loaded CI runner that cost counted
// against S1's 5 s and exceeded it (2.3 s here in the full cold suite). Render once now,
// under its own limit, so each test times only its own work.
beforeAll(async () => {
  jest.useFakeTimers()
  await mount('expired')
  teardown()
}, 30_000)

// ---------------------------------------------------------------- queries

type Matcher = string | RegExp
const ok = (value: unknown, m: Matcher): boolean =>
  typeof value === 'string' && (typeof m === 'string' ? value === m : m.test(value))
const textOf = (n: ReactTestInstance): string =>
  n.children.map(c => (typeof c === 'string' ? c : textOf(c))).join('')
const flat = (n: ReactTestInstance): Record<string, unknown> =>
  (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>
const host = (n: ReactTestInstance, type: string): boolean => (n.type as unknown) === type

const isPressable = (n: ReactTestInstance): boolean =>
  typeof n.type !== 'string' &&
  ((n.type as { displayName?: string; name?: string }).displayName ??
    (n.type as { name?: string }).name) === 'Pressable'
const radios = (): ReactTestInstance[] =>
  tree!.root.findAll(n => isPressable(n) && n.props.accessibilityRole === 'radio')

interface Control {
  node: ReactTestInstance
  label: string | undefined
  text: string
  state: { selected?: boolean; disabled?: boolean; checked?: boolean }
  disabled: boolean
}
function controls(): Control[] {
  return tree!.root
    .findAll(n => isPressable(n) && typeof n.props.onPress === 'function')
    .map(node => {
      const state = (node.props.accessibilityState ?? {}) as Control['state']
      return {
        node,
        label: node.props.accessibilityLabel as string | undefined,
        text: textOf(node),
        state,
        disabled: !!node.props.disabled || !!state.disabled
      }
    })
}
interface Query {
  /** true: has a `selected` state (a tab or chip); false: has none (an action button). */
  tab?: boolean
  role?: string
  /** Only match the accessibilityLabel (never the visible text). */
  byLabel?: boolean
}
const byMatcher =
  (m: Matcher, q: Query) =>
  (c: Control): boolean =>
    (q.byLabel ? ok(c.label, m) : ok(c.label, m) || ok(c.text, m)) &&
    (q.tab === undefined || (q.tab ? c.state.selected !== undefined : c.state.selected === undefined)) &&
    (q.role === undefined || c.node.props.accessibilityRole === q.role)
function findAllControls(m: Matcher, q: Query = {}): Control[] {
  return controls().filter(byMatcher(m, q))
}
function find(m: Matcher, q: Query = {}): Control {
  const hit = findAllControls(m, q)[0]
  if (!hit) {
    throw new Error(
      `No control matches ${String(m)}. Present: ` +
        controls()
          .slice(0, 14)
          .map(c => `[${c.label ?? ''}|${c.text.slice(0, 40)}]`)
          .join(' ')
    )
  }
  return hit
}
async function press(m: Matcher, q: Query & { force?: boolean } = {}): Promise<void> {
  const c = find(m, q)
  if (c.disabled && !q.force) throw new Error(`Control ${String(m)} is disabled`)
  await act(async () => {
    c.node.props.onPress()
  })
  await settle()
}
const fieldNodes = (label: Matcher): ReactTestInstance[] =>
  tree!.root.findAll(
    n => host(n, 'TextInput') && typeof n.props.onChangeText === 'function' && ok(n.props.accessibilityLabel, label)
  )
async function type(label: Matcher, value: string): Promise<void> {
  const field = fieldNodes(label)[0]
  if (!field) throw new Error(`No text field labelled ${String(label)}`)
  await act(async () => {
    field.props.onChangeText(value)
  })
  await settle()
}
function fieldValue(label: Matcher): string {
  const field = fieldNodes(label)[0]
  if (!field) throw new Error(`No text field labelled ${String(label)}`)
  return field.props.value as string
}
/** Every rendered string, in tree order. */
function texts(): string[] {
  const out: string[] = []
  const walk = (n: ReactTestInstance): void =>
    n.children.forEach(c => (typeof c === 'string' ? out.push(c) : walk(c)))
  walk(tree!.root)
  return out
}
function allText(): string {
  return texts().join('\n')
}
function a11yStrings(): string[] {
  const out = new Set<string>()
  tree!.root.findAll(() => true).forEach(n => {
    for (const key of ['accessibilityLabel', 'placeholder', 'title', 'label'])
      if (typeof n.props[key] === 'string') out.add(n.props[key] as string)
  })
  return [...out]
}
const hasText = (m: Matcher): boolean => texts().some(t => ok(t, m))
function expectText(m: Matcher): void {
  if (!hasText(m)) throw new Error(`No rendered text matches ${String(m)}. Rendered:\n${allText()}`)
}
const alerts = (): ReactTestInstance[] =>
  tree!.root.findAll(n => n.props.accessibilityRole === 'alert')
const progressBars = (): ReactTestInstance[] =>
  tree!.root.findAll(n => host(n, 'View') && n.props.accessibilityRole === 'progressbar' && n.props.accessibilityValue)
const lastPreventRemove = (): [boolean, () => void] =>
  mockPreventRemove.mock.calls[mockPreventRemove.mock.calls.length - 1] as [boolean, () => void]
const askedOps = (op: string): TorrentRequest[] => engine.asked.filter(r => r.op === op)
async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms)
  })
  await settle()
}
/** The queue as the mounted engine holds it now (a `queue` request never changes it). */
async function realCreateQueue(): Promise<any[]> {
  const r = (await engine({ op: 'queue' })) as { ok: true; data: { downloads: any[] } }
  engine.asked.pop()
  return r.data.downloads
}
const exact = (title: string): RegExp =>
  new RegExp('^' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '')
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The dot on the account button: the colour a page-proven state is drawn in. */
function accountButton(): Control {
  return find(/^RuTracker account/, { byLabel: true })
}
function dotColor(): unknown {
  // (the person glyph's head is also 9 x 9, but it is an outline: only the dot is filled)
  const dot = accountButton().node.findAll(
    n => host(n, 'View') && flat(n).width === 9 && flat(n).height === 9 && flat(n).backgroundColor !== undefined
  )[0]
  if (!dot) throw new Error('The account button has no dot')
  return flat(dot).backgroundColor
}

/** Each rendered file row, as its lines: title, album, context, detail, "In your downloads". */
function fileRows(): string[][] {
  return tree!.root
    .findAll(n => host(n, 'View') && flat(n).gap === 3 && flat(n).minWidth === 0)
    .map(row => {
      const lines: string[] = []
      const walk = (n: ReactTestInstance): void =>
        n.children.forEach(c => (typeof c === 'string' ? lines.push(c) : walk(c)))
      walk(row)
      return lines
    })
}
/** Release titles in the cards' headers, in order. */
function cardTitles(): string[] {
  return tree!.root
    .findAll(n => host(n, 'Text') && n.props.numberOfLines === 3)
    .map(textOf)
}
const addButtons = (): Control[] => findAllControls(/^Add to queue: /, { byLabel: true })

// ---------------------------------------------------------------- flows through the UI

const FIELD = 'Artist, track or album'
async function search(query = 'Joe Cocker First We Take Manhattan'): Promise<void> {
  await type(FIELD, query)
  await press('Search', { tab: false })
}
const downloadsTab = (): Promise<void> => press(/^Downloads/)

const CHECK_ERROR = 'RuTracker is checking the browser. Open the check to continue.'
const EXPIRED_ERROR = 'Your RuTracker session has expired. Sign in again.'
const DISCOGRAPHY = 'Joe Cocker - Discography 1969-2017 (60 Albums, 9 Singles), MP3, 320 kbps'
const CREEDENCE = 'Creedence Clearwater Revival (The Golliwogs)'
const browse = (title: string): RegExp => new RegExp('^Browse the whole release: ' + escape(title))

/** "Creedence bad moon rising": batch 1 reads the titled release; one more tap opens the discography. */
async function findVersions(): Promise<void> {
  await search('creedence bad moon rising')
  await press(/^Also check the \d+ releases titled “creedence”/)
  await press(/^Show all \d+ matching files/)
}

describe('torrent screen: one search field', () => {
  it('S1 an expired session shows the reason with a sign-in action that recovers', async () => {
    await mount('expired')
    await search('bad moon rising')
    expect(alerts().length).toBeGreaterThan(0)
    expect(alerts().map(textOf).join(' ')).toMatch(/expired/i)
    await press(/Sign in again/)
    expect(askedOps('connect')).toHaveLength(1)
    await press('Search', { tab: false })
    expectText(/^Matching files: \d+/)
    expect(alerts()).toHaveLength(0)
  })

  it('S2 the account page offers Sign in again while connected', async () => {
    await mount('idle')
    await press(/account/i)
    expect(findAllControls(/Sign in again/).length).toBeGreaterThan(0)
  })

  it('S3 Downloads stays usable and polling during a search', async () => {
    await mount('find-searching')
    await search()
    expectText(/Stop search/)
    const tab = find(/^Downloads/)
    expect(tab.disabled).toBe(false)
    await downloadsTab()
    expectText('Joe Cocker - Unchain My Heart.mp3')
    const before = askedOps('queue').length
    await advance(2000)
    expect(askedOps('queue').length).toBeGreaterThan(before)
    engine.release()
  })

  it('S4 "+" on a match during a search starts it at once, with no file-list request', async () => {
    // wave 1 is read, wave 2 is held: the search is still running when "+" is pressed
    await mount('find-results', { holdFilesAfter: 1 })
    await search()
    expectText(/Stop search/)
    const files = askedOps('filesMany').length
    const adds = addButtons()
    expect(adds.length).toBeGreaterThan(0)
    expect(adds[0].disabled).toBe(false)
    await press(/^Add to queue: /, { byLabel: true })
    const starts = askedOps('start') as Array<{ op: 'start'; release: string; index: number }>
    expect(starts).toHaveLength(1)
    expect(askedOps('files')).toHaveLength(0)
    expect(askedOps('filesMany')).toHaveLength(files)
    expectText(/Stop search/)
    expectText(/Added to downloads/)
    engine.open()
    await settle()
  })

  it('S5 a queued match shows "In your downloads" and no add button', async () => {
    await mount('find-results')
    await search()
    expect(texts().filter(t => t === 'In your downloads')).toHaveLength(1)
    const rows = fileRows()
    const queued = rows.filter(r => r.includes('In your downloads'))
    expect(queued).toHaveLength(1)
    expect(queued[0]).toEqual(
      expect.arrayContaining(['First We Take Manhattan', '1999 - First We Take Manhattan', 'SINGLES'])
    )
    // every other row keeps its "+"
    expect(addButtons()).toHaveLength(rows.length - 1)
  })

  it('S6 exactly one tab is selected and it flips on press', async () => {
    await mount('idle')
    const state = (m: Matcher): boolean | undefined => find(m, { tab: true }).state.selected
    expect([state(/^Search$/), state(/^Downloads/)].filter(v => v === true)).toHaveLength(1)
    expect(state(/^Search$/)).toBe(true)
    await downloadsTab()
    expect(state(/^Search$/)).toBe(false)
    expect(state(/^Downloads/)).toBe(true)
  })

  it('S7 no result counters before a search; the hint stands in their place', async () => {
    await mount('idle')
    expect(allText()).not.toMatch(/Checked \d+ of|Matching files|seeders first/i)
    expectText(/^Type an artist, a track or an album\./)
    await search('Joe Cocker')
    expect(hasText(/^Type an artist, a track or an album\./)).toBe(false)
  })

  it('S8 queued rows carry a progress bar with their percent', async () => {
    await mount('queue')
    await downloadsTab()
    const bars = progressBars()
    const seen = new Map<string, number>()
    bars.forEach(b => seen.set(b.props.accessibilityLabel, b.props.accessibilityValue.now))
    const jobs = await realCreateQueue()
    const paused = jobs.find(j => j.state === 'paused')
    const downloading = jobs.find(j => j.state === 'downloading')
    expect(seen.has(paused.name)).toBe(true)
    expect(seen.has(downloading.name)).toBe(true)
    expect(seen.get(paused.name)).toBe(Math.round((paused.done / paused.size) * 100))
    expect(seen.get(downloading.name)).toBe(Math.round((downloading.done / downloading.size) * 100))
  })

  it('S9 icon-style controls name the file only in their accessibility label', async () => {
    await mount('ready')
    await downloadsTab()
    const jobs = await realCreateQueue()
    const names: string[] = jobs.map(j => j.name)
    const adds = findAllControls(/^Add song/, { byLabel: true })
    expect(adds.length).toBe(2)
    for (const c of adds) {
      expect(names.some(n => c.label!.includes(n))).toBe(true)
      expect(names.some(n => c.text.includes(n))).toBe(false)
    }
    // the search results: the "+" names the file and its album, and shows neither
    act(() => tree!.unmount())
    jest.restoreAllMocks()
    await mount('find-results')
    await search()
    const plus = addButtons()
    expect(plus.length).toBeGreaterThan(0)
    for (const c of plus) {
      expect(c.text).toBe('')
      expect(c.label).toMatch(/\.mp3, /)
    }
    expect(plus.some(c => /, 1999 - First We Take Manhattan$/.test(c.label!))).toBe(true)
  })

  it('S10 Russian: every visible string is translated', async () => {
    const scenarios: Array<{ scenario: TorrentFixtureScenario; go?: () => Promise<void> }> = [
      { scenario: 'idle' },
      { scenario: 'find-results', go: () => search() },
      { scenario: 'queue', go: downloadsTab },
      { scenario: 'ready', go: downloadsTab },
      { scenario: 'signed-out' }
    ]
    for (const { scenario, go } of scenarios) {
      await mount(scenario)
      if (go) await go()
      // fixture data (release titles, folders, file names) is not interface copy
      const probe = realCreate(scenario)
      await probe({ op: 'connect' })
      const names = new Set<string>(['Joe Cocker', 'First We Take Manhattan'])
      const found = (await probe({
        op: 'searches',
        queries: [{ query: 'Joe Cocker' }, { query: 'creedence' }, { query: 'кино' }]
      })) as any
      for (const entry of found.data.results) {
        for (const r of entry.data.releases) {
          names.add(r.title)
          const f = (await probe({ op: 'files', release: r.id })) as any
          if (!f.ok) continue
          names.add(f.data.name)
          for (const file of f.data.files) {
            names.add(file.name)
            for (const part of file.path.split('/')) names.add(part)
            // the row shows the title without its extension and track number
            names.add(file.name.replace(/\.[^.]+$/, '').replace(/^\d+[.\s-]*/, ''))
          }
        }
      }
      for (const j of await realCreateQueue()) names.add(j.name)
      await act(async () => {
        i18nSetLocale('ru')
      })
      await settle()
      let rendered = [...texts(), ...a11yStrings()].join('\n')
      for (const n of [...names].sort((a, b) => b.length - a.length)) rendered = rendered.split(n).join(' ')
      rendered = rendered.replace(/RuTracker|SingZ|MP3|\bMB\b|\bKB\b|\bGB\b/g, ' ')
      const english = rendered.match(/[A-Za-z]{3,}/g)
      expect({ scenario, english }).toEqual({ scenario, english: null })
      expect(rendered).toMatch(/[А-Яа-я]/)
      act(() => tree!.unmount())
      tree = null
      jest.restoreAllMocks()
      i18nSetLocale('en')
    }
  })

  it('S11 adding from the picker keeps the person on Search with a note', async () => {
    await mount('picker')
    await search('Joe Cocker Unchain My Heart')
    await press(browse('Joe Cocker - Unchain My Heart - 1987 (Rock, Blues), MP3, 320 kbps'))
    const list = radios()
    expect(list.length).toBe(6)
    expect(find(/^Add to queue/, { tab: false }).disabled).toBe(true)
    await act(async () => {
      list[3].props.onPress()
    })
    await settle()
    const add = find(/^Add to queue · /, { tab: false })
    expect(add.disabled).toBe(false)
    await press(/^Add to queue · /, { tab: false })
    expect(askedOps('start')).toHaveLength(1)
    expect(radios()).toHaveLength(0)
    expectText(/Added to downloads/)
    expect(find(/^Search$/, { tab: true }).state.selected).toBe(true)
  })

  it('S13 a dismissed error comes back when the same failure happens again', async () => {
    await mount('idle', { failSearch: 'Could not reach RuTracker. Check your connection and try again.' })
    await search('bad moon rising')
    expect(alerts().map(textOf).join(' ')).toMatch(/Could not reach RuTracker/)
    await press('Dismiss')
    expect(alerts()).toHaveLength(0)
    await press('Search', { tab: false })
    expect(askedOps('searches')).toHaveLength(2)
    expect(alerts().map(textOf).join(' ')).toMatch(/Could not reach RuTracker/)
  })

  it('S14 the page paints no fill of its own, so the app scene gradient shows through', async () => {
    await mount('idle')
    // Every other route (Catalog, Train) is transparent over SceneBackgroundRoot;
    // an opaque fill here made this the one flat-black page in the app.
    const root = tree!.toJSON() as TestRenderer.ReactTestRendererJSON
    expect(Array.isArray(root)).toBe(false)
    const fill = StyleSheet.flatten(root.props.style)?.backgroundColor
    expect(fill === undefined || fill === 'transparent').toBe(true)
  })

  it("S15' the search card holds one field, the MP3 chip and the action; a release header ends in a chevron", async () => {
    await mount('find-searching')
    const ancestors = (n: ReactTestInstance): ReactTestInstance[] => {
      const out: ReactTestInstance[] = []
      for (let p = n.parent; p; p = p.parent) out.push(p)
      return out
    }
    // the card is the glass panel (26 radius, 16 padding) holding the field, the chip row and the action
    const panelOf = (n: ReactTestInstance): ReactTestInstance | undefined =>
      ancestors(n).find(a => flat(a).borderRadius === 26 && flat(a).padding === 16)
    const toolbar = tree!.root.findAll(n => host(n, 'View') && n.props.accessibilityRole === 'toolbar')
    expect(toolbar).toHaveLength(1)
    expect(toolbar[0].props.accessibilityLabel).toBe('Audio format')
    expect(flat(toolbar[0]).justifyContent).toBe('flex-end')
    // one text field, one chip, and neither of the old mode chips
    expect(tree!.root.findAll(n => typeof n.props.onChangeText === 'function' && host(n, 'TextInput'))).toHaveLength(1)
    const chips = findAllControls(/./, { tab: true }).filter(c => c.node.props.accessibilityRole === 'button')
    expect(chips.filter(c => ancestors(c.node).includes(toolbar[0])).map(c => c.text)).toEqual(['MP3 only'])
    for (const old of [/^Songs$/, /^Releases$/, /^Song title$/, /^Artist$/]) {
      expect(findAllControls(old)).toHaveLength(0)
      expect(fieldNodes(old)).toHaveLength(0)
    }
    const input = fieldNodes(FIELD)[0]
    const action = find(/^Search$/, { tab: false }).node
    expect(panelOf(toolbar[0])).toBeDefined()
    expect(panelOf(input)).toBe(panelOf(toolbar[0]))
    expect(panelOf(action)).toBe(panelOf(toolbar[0]))
    // a running search puts its progress in the same card, in the action's place
    await search()
    const stop = find(/Stop search/).node
    expect(panelOf(stop)).toBe(panelOf(toolbar[0]))
    engine.release()
    await settle()
    await advance(10)
    // the results: a release header carries the seeders in its meta line and a decorative chevron
    const header = find(browse(DISCOGRAPHY)).node
    expect(textOf(header)).toMatch(/ · Seeders: \d+/)
    expect(textOf(header)).not.toMatch(/\d\s*seeders/)
    const chevron = header.findAll(n => host(n, 'Text') && textOf(n) === '›')[0]
    expect(chevron).toBeDefined()
    expect(chevron.props.accessible).toBe(false)
    expect(chevron.props.importantForAccessibility).toBe('no')
  })

  it('S17 the picker footer holds only the action; its note stands in the page', async () => {
    await mount('picker')
    await search('Joe Cocker Unchain My Heart')
    await press(/^Browse the whole release: /)
    await act(async () => {
      radios()[3].props.onPress()
    })
    await settle()
    const footer = tree!.root.findAll(
      n => typeof n.type === 'function' && (n.type as { name?: string }).name === 'StickyActionFooter'
    )
    expect(footer).toHaveLength(1)
    // a note inside the translucent footer sat over the scrolled rows
    expect(textOf(footer[0])).toMatch(/^Add to queue · [\d.,]+ \S+$/)
    expectText(/Only this file downloads/)
  })

  it('S12 back inside the picker closes the picker, not the screen', async () => {
    await mount('picker')
    await search('Joe Cocker Unchain My Heart')
    await press(/^Browse the whole release: /)
    const [prevent, handler] = lastPreventRemove()
    expect(prevent).toBe(true)
    // the picker's way back leads to the results
    expect(findAllControls(/Back to results/, { byLabel: true }).length).toBeGreaterThan(0)
    await act(async () => {
      handler()
    })
    await settle()
    expect(onClose).not.toHaveBeenCalled()
    expect(radios()).toHaveLength(0)
    expectText(/^Matching files: \d+/)
  })
})

describe('torrent screen: result rows', () => {
  it('S18 versions of one song are told apart by album, context and parts, under one release title', async () => {
    await mount('find-versions')
    await findVersions()
    // rows with an album: [title, album, context, parts · track number · size]
    const rows = fileRows().filter(r => r[0] === 'Bad Moon Rising' && r.length === 4)
    const green = rows.filter(r => r.includes('1969 - Green River'))
    // four editions of the studio album, and the 40th anniversary box set
    expect(green.length).toBeGreaterThanOrEqual(5)
    const contexts = green.map(r => r[2])
    expect(contexts).toEqual(
      expect.arrayContaining([
        'ORIGINAL STUDIO ALBUMS',
        'REMASTERED STUDIO ALBUMS › 20-Bit K2, JAPAN',
        'REMASTERED STUDIO ALBUMS › DCC, 24Kt GOLD DISC',
        'REMASTERED STUDIO ALBUMS › HYBRID SACD, S. HOFFMAN & K. GRAY',
        'BOX SETS › 2009 - 40th Anniversary Edition, 7CD'
      ])
    )
    // the disc folder sits on the last line, with the track number and the size
    const box = rows.find(r => r.includes('2001 - C.C R. BOX, 20Bit K2 Super Coding Rem., 6CD') && /^CD 3 · 05 · /.test(r[3]))
    expect(box).toBeDefined()
    expect(box![2]).toBe('BOX SETS')
    // what tells two rows apart is everything but the size
    const signature = (row: string[], withContext: boolean): string =>
      [row[0], row[1], withContext ? row[2] : '', row[3].replace(/ · [^·]*$/, '')].join('|')
    const distinct = (withContext: boolean): number => new Set(rows.map(r => signature(r, withContext))).size
    expect(distinct(true)).toBe(rows.length)
    // control: without the context line the editions of one album collapse into identical rows
    expect(distinct(false)).toBeLessThan(rows.length)
    // the release title is on the card once and never on a row
    expect(cardTitles().filter(t => t.startsWith(CREEDENCE))).toHaveLength(1)
    for (const row of fileRows()) expect(row.some(line => line.startsWith(CREEDENCE))).toBe(false)
  })

  it('S19 a file with no album folder shows no album line and never the root folder', async () => {
    await mount('find-album')
    await search('Mad Dogs Englishmen')
    await press(/^Show all \d+ matching files/)
    const rows = fileRows()
    expect(rows).toHaveLength(16)
    for (const row of rows) {
      // the track and its detail only
      expect(row).toHaveLength(2)
      expect(row[1]).toMatch(/^\d\d · [\d.,]+ MB$/)
      expect(row.join(' ')).not.toContain('Mad Dogs & Englishmen (1970)')
    }
    expect(rows[0][0]).toBe('Honky Tonk Women')
  })

  it('S20 the release header opens the picker with no new site request, and back returns to the results', async () => {
    await mount('find-album')
    await search('Joe Cocker Unchain My Heart')
    const site = (): number =>
      engine.asked.filter(r => ['search', 'searches', 'files', 'filesMany'].includes(r.op)).length
    const before = site()
    expect(before).toBeGreaterThan(0)
    await press(browse('Joe Cocker - Unchain My Heart - 1987 (Rock, Blues), MP3, 320 kbps'))
    expect(radios()).toHaveLength(6)
    expect(site()).toBe(before)
    expect(lastPreventRemove()[0]).toBe(true)
    await act(async () => {
      lastPreventRemove()[1]()
    })
    await settle()
    expect(radios()).toHaveLength(0)
    expectText(/^Matching files: \d+/)
    expect(site()).toBe(before)
    expect(askedOps('start')).toHaveLength(0)
  })

  it('S21 more than six matches in a release: "Show all" expands in place', async () => {
    await mount('find-album')
    await search('Mad Dogs Englishmen')
    expect(addButtons()).toHaveLength(6)
    expectText('Matching files: 16')
    await press('Show all 16 matching files')
    expect(addButtons()).toHaveLength(16)
    expect(hasText('Show all 16 matching files')).toBe(false)
    // in place: the same single card, nothing else was asked of the site
    expect(cardTitles()).toHaveLength(1)
    expect(askedOps('filesMany')).toHaveLength(1)
  })

  it('S21b the whole list stops at 200 rows and says so', async () => {
    const release = { id: '6100100', title: 'Many files', size: 1, seeders: 3 }
    const matches: TorrentFindMatch[] = Array.from({ length: 250 }, (_, index) => ({
      release,
      file: { index, name: `${index}.mp3`, path: `Many/${index}.mp3`, size: 1_000_000 },
      exact: false,
      nameHits: 0,
      album: null,
      parts: [],
      context: [],
      track: `Track ${index}`,
      trackNo: null
    }))
    const session: TorrentFindSessionState = {
      query: 'many',
      format: 'mp3',
      matches,
      searching: false,
      error: null,
      progress: {
        checked: 1,
        known: 1,
        hasMore: false,
        stopped: false,
        stage: 'idle',
        reading: 0,
        unreadable: 0,
        scope: 'many',
        nextScope: null,
        titleQueries: 1
      }
    }
    await act(async () => {
      tree = TestRenderer.create(
        <FindResults find={session} onMore={() => {}} onOpen={() => {}} onAdd={() => {}} queued={new Set()} adding={new Set()} />
      )
    })
    expect(addButtons()).toHaveLength(6)
    await press('Show all 250 matching files')
    expect(addButtons()).toHaveLength(200)
    expectText('Showing the first 200 files. Add a word to narrow the search.')
  })

  it('S25 releases set aside after two failed reads are disclosed with their count', async () => {
    const release = { id: '6100100', title: 'Joe Cocker - Discography', size: 1, seeders: 3 }
    const session: TorrentFindSessionState = {
      query: 'cocker',
      format: 'mp3',
      matches: [
        {
          release,
          file: { index: 0, name: '01. Isolation.mp3', path: 'Joe Cocker/01. Isolation.mp3', size: 1_000_000 },
          exact: false,
          nameHits: 0,
          album: null,
          parts: [],
          context: [],
          track: 'Isolation',
          trackNo: '01'
        }
      ],
      searching: false,
      error: null,
      progress: {
        checked: 8,
        known: 10,
        hasMore: false,
        stopped: false,
        stage: 'idle',
        reading: 0,
        unreadable: 2,
        scope: 'cocker',
        nextScope: null,
        titleQueries: 1
      }
    }
    const render = async (unreadable: number): Promise<void> => {
      await act(async () => {
        tree = TestRenderer.create(
          <FindResults
            find={{ ...session, progress: { ...session.progress!, unreadable } }}
            onMore={() => {}}
            onOpen={() => {}}
            onAdd={() => {}}
            queued={new Set()}
            adding={new Set()}
          />
        )
      })
    }
    await render(2)
    expectText('Could not read 2 releases.')
    act(() => tree!.unmount())
    await render(0)
    expect(hasText(/Could not read/)).toBe(false)
  })

  it('S22 an exhausted scope names the next one on the pill, and the pill opens it', async () => {
    await mount('find-versions')
    await search('creedence bad moon rising')
    const pill = find(/^Also check the \d+ releases titled “creedence”$/)
    expect(pill.disabled).toBe(false)
    // a generic "more" would hide what is being asked of the site
    expect(findAllControls(/^Check more releases$/)).toHaveLength(0)
    const queries = (): string[] =>
      (askedOps('searches') as Array<{ queries: { query: string }[] }>).flatMap(r => r.queries.map(q => q.query))
    expect(queries()).toEqual(['creedence bad moon rising mp3', 'creedence bad mp3', 'creedence mp3'])
    const before = askedOps('filesMany').length
    await press(/^Also check the \d+ releases titled “creedence”$/)
    expect(askedOps('filesMany').length).toBeGreaterThan(before)
    expect(cardTitles().some(t => t.startsWith(CREEDENCE))).toBe(true)
  })

  it('S23 with a wave held open, "+" queues at once, Pause still works, and a second "+" works', async () => {
    await mount('find-results', { holdFilesAfter: 1 })
    await search()
    expectText(/Stop search/)
    const waves = askedOps('filesMany').length
    expect(waves).toBe(2)
    await press(/^Add to queue: /, { byLabel: true })
    expect(askedOps('start')).toHaveLength(1)
    // the flow is not busy: Pause on the Downloads tab works while the wave is still held
    await downloadsTab()
    await press(/^Pause queue$/, { byLabel: true })
    expect(askedOps('pause')).toHaveLength(1)
    await press(/^Search$/, { tab: true })
    await press(/^Add to queue: /, { byLabel: true })
    expect(askedOps('start')).toHaveLength(2)
    expect(askedOps('files')).toHaveLength(0)
    expect(askedOps('filesMany')).toHaveLength(waves)
    engine.open()
    await settle()
  })

  it('P6 the progress says what is being asked: titles, then a wave, then the bar', async () => {
    await mount('idle', { holdSearches: true, holdFilesAfter: 0 })
    await search()
    // title request in flight: a spinner line, the slow note after 5 s, and no bar
    expectText('Asking RuTracker for releases…')
    expect(progressBars()).toHaveLength(0)
    expect(hasText(/RuTracker can be slow to answer/)).toBe(false)
    await advance(5000)
    expectText(/RuTracker can be slow to answer/)
    expect(progressBars()).toHaveLength(0)
    engine.openSearches()
    await settle()
    // first wave in flight: its size, still no bar (nothing is countable yet)
    expectText('Reading the file lists of 5 releases…')
    expect(progressBars()).toHaveLength(0)
    engine.allowFiles(1)
    await settle()
    // first wave in: the bar moves in steps of a wave
    expectText('Reading the file lists of 5 releases…')
    const bar = progressBars()
    expect(bar).toHaveLength(1)
    expect(bar[0].props.accessibilityLabel).toBe('Checked 5 of 23 releases')
    expect(bar[0].props.accessibilityValue.now).toBe(Math.round((5 / 23) * 100))
    engine.open()
    await settle()
    expect(progressBars()).toHaveLength(0)
    expectText(/^Checked 10 of 23 releases found so far/)
  })
})

/** What the cards say when nothing was found: false claims while the site was blocking the search. */
const EMPTY_CLAIMS = /^No matching (MP3 )?files|^No release on RuTracker/
const MORE_LINKS = /^Check more releases$|^Also check the \d+ releases titled/
const BLOCKS = [
  { name: 'challenge', scenario: 'challenge' as const, error: CHECK_ERROR, banner: /wants to check it/, action: /^Open the check$/ },
  { name: 'expired', scenario: 'expired' as const, error: EXPIRED_ERROR, banner: /expired/i, action: /^Sign in again$/ }
]

describe('torrent screen: a search the site blocked', () => {
  it.each(BLOCKS)('S26 $name: the banner explains the stop and the card claims nothing was found', async ({ scenario, banner, action }) => {
    await mount(scenario)
    await search('Joe Cocker')
    expect(askedOps('searches')).toHaveLength(1)
    // the search never ran: only the banner speaks, and it offers the way through
    expect(allText()).toMatch(banner)
    expect(findAllControls(action)).toHaveLength(1)
    expect(hasText('No matching files in the releases checked so far.')).toBe(false)
    expect(hasText(EMPTY_CLAIMS)).toBe(false)
    expect(findAllControls(MORE_LINKS).map(c => c.text)).toEqual([])
    // the block goes, the search that stopped goes on, and the card speaks again
    await press(action)
    expect(askedOps('searches').length).toBeGreaterThanOrEqual(2)
    expectText(/^Matching files: \d+/)
    expect(hasText(banner)).toBe(false)
    expect(findAllControls(/^Check more releases$|^Also check the /).length).toBeGreaterThan(0)
  })

  it.each(BLOCKS)('S27 $name after the first wave: the files found stay, with their summary, and no way on is offered', async ({ error, banner, action }) => {
    await mount('find-results', { failFilesAfter: { after: 1, error } })
    await search()
    expect(askedOps('filesMany')).toHaveLength(2)
    expect(allText()).toMatch(banner)
    expect(findAllControls(action)).toHaveLength(1)
    // what the first wave found is still on screen, and the summary of it is honest
    expect(addButtons().length).toBeGreaterThan(0)
    expect(texts().some(t => /^Checked 5 of 23 releases found so far · Matching files: [1-9]\d*$/.test(t))).toBe(true)
    expect(hasText(EMPTY_CLAIMS)).toBe(false)
    expect(findAllControls(MORE_LINKS).map(c => c.text)).toEqual([])
    // the block goes: the wave that failed is read, and the pill for the next batch is back
    await press(action)
    expect(askedOps('filesMany').length).toBeGreaterThanOrEqual(3)
    // (the batch that goes on reads the wave that failed and the next: more than the first five are checked)
    const checked = texts().map(t => /^Checked (\d+) of 23 releases found so far/.exec(t)).find(Boolean)
    expect(Number(checked?.[1])).toBeGreaterThan(5)
    expect(findAllControls(MORE_LINKS).length).toBeGreaterThan(0)
    expect(hasText(banner)).toBe(false)
  })
})

describe('torrent screen: a failure that is not a block', () => {
  it('S28 a network failure claims nothing was found but keeps the retry: it can succeed, unlike the check or the lapsed session', async () => {
    await mount('idle', { failSearch: 'Could not reach RuTracker. Check your connection and try again.' })
    await search('Joe Cocker')
    expect(alerts().map(textOf).join(' ')).toMatch(/Could not reach RuTracker/)
    // half one: the search did not finish, so the card does not say it found nothing
    expect(hasText('No matching files in the releases checked so far.')).toBe(false)
    expect(hasText(EMPTY_CLAIMS)).toBe(false)
    // half two: the retry stays, and it is the same one the card offers after a finished batch
    expect(findAllControls(MORE_LINKS).map(c => c.text)).toEqual(['Check more releases'])
  })
})

describe('torrent screen: the session', () => {
  it('P1 a Cloudflare check is not an expired session: banner, Open the check, and the search goes on', async () => {
    await mount('challenge')
    // the check on opening already met it
    expectText(/wants to check it/)
    expect(alerts()).toHaveLength(0)
    expect(findAllControls(/Sign in again/)).toHaveLength(0)
    expect(findAllControls(/^Open the check$/)).toHaveLength(1)
    expect(dotColor()).not.toBe(nightStudioNativeTheme.danger)
    // a search meets the same page
    await search('Joe Cocker')
    expect(hasText(/expired/i)).toBe(false)
    expect(findAllControls(/Sign in again/)).toHaveLength(0)
    expect(findAllControls(/^Matching/)).toHaveLength(0)
    await press(/^Open the check$/)
    const connects = askedOps('connect') as Array<{ purpose?: string; title?: string }>
    expect(connects).toHaveLength(1)
    expect(connects[0]).toMatchObject({ purpose: 'check', title: 'RuTracker check' })
    // the check ended signed in: the banner is gone and the stopped search carried on
    expect(hasText(/wants to check it/)).toBe(false)
    expect(askedOps('searches').length).toBeGreaterThanOrEqual(2)
    expectText(/^Matching files: \d+/)
    expect(dotColor()).toBe(KIT.success)
  })

  it('P7 a check that ends unconfirmed says it was not finished and does not ask the site again', async () => {
    await mount('challenge-unfinished')
    expectText(/wants to check it/)
    await search('Joe Cocker')
    // the title request met the check; nothing was found or read
    const asked = (): number => askedOps('searches').length + askedOps('filesMany').length
    const before = asked()
    expect(askedOps('searches')).toHaveLength(1)
    expect(askedOps('filesMany')).toHaveLength(0)
    expect(findAllControls(/^Open the check$/)).toHaveLength(1)
    await press(/^Open the check$/)
    // the sheet closed on a page that proves nothing: the fixture's check answers "unknown"
    const connects = askedOps('connect') as Array<{ purpose?: string }>
    expect(connects).toHaveLength(1)
    expect(connects[0].purpose).toBe('check')
    // the stopped search is not asked again: no title request, no file lists, nothing searching
    expect(asked()).toBe(before)
    expectText('The check was not finished. Open it again when you are ready.')
    expect(hasText(/^Matching files: \d+/)).toBe(false)
    expect(hasText(/Stop search/)).toBe(false)
    // the dot is not green on an unproven session, and a session that was never lost is not "signed out"
    expect(dotColor()).toBe(nightStudioNativeTheme.dim)
    expect(accountButton().label).toBe('RuTracker account, session not confirmed')
    expect(findAllControls(/Sign in again/)).toHaveLength(0)
    // the way back to the check stays on the banner, which no longer claims the site is asking for it
    expect(hasText(/wants to check it/)).toBe(false)
    expect(findAllControls(/^Open the check$/)).toHaveLength(1)
    // it can be tried again: a second check is a second sheet, still without a search
    await press(/^Open the check$/)
    expect(askedOps('connect')).toHaveLength(2)
    expectText('The check was not finished. Open it again when you are ready.')
    expect(asked()).toBe(before)
    await advance(60 * 1000)
    expect(asked()).toBe(before)
    // a new search is a new request: it meets the check again and the banner says what it is now
    await press('Search', { tab: false })
    expect(askedOps('searches')).toHaveLength(2)
    expectText(/wants to check it/)
    expect(hasText(/The check was not finished/)).toBe(false)
  })

  it('P8 a check that ends signed out is a finished check: the sign-in card leads, and signing in resumes the stopped search', async () => {
    await mount('challenge-signed-out')
    await search('Joe Cocker')
    const searches = askedOps('searches').length
    expect(searches).toBe(1)
    await press(/^Open the check$/)
    const connects = askedOps('connect') as Array<{ purpose?: string }>
    expect(connects).toHaveLength(1)
    expect(connects[0].purpose).toBe('check')
    // the check ran to its end: the page said the cookie had lapsed, so the next step is signing in
    expect(hasText(/The check was not finished/)).toBe(false)
    expect(findAllControls(/^Open the check$/)).toHaveLength(0)
    expect(hasText(/wants to check it/)).toBe(false)
    expectText('Sign in to RuTracker')
    expect(fieldNodes(FIELD)).toHaveLength(0)
    expect(dotColor()).toBe(nightStudioNativeTheme.danger)
    expect(askedOps('searches')).toHaveLength(searches)
    // signing in from that card carries the search that stopped on
    await press('Sign in to RuTracker', { tab: false })
    expect((askedOps('connect') as Array<{ purpose?: string }>).map(c => c.purpose)).toEqual(['check', 'signIn'])
    expect(askedOps('searches').length).toBeGreaterThan(searches)
    expectText(/^Matching files: \d+/)
    expect(fieldNodes(FIELD)).toHaveLength(1)
    expect(dotColor()).toBe(KIT.success)
    expect(hasText(/The check was not finished|wants to check it/)).toBe(false)
  })

  it('P8b the remembered resume is used once: a later sign-in asks no search', async () => {
    await mount('challenge-signed-out')
    await search('Joe Cocker')
    await press(/^Open the check$/)
    await press('Sign in to RuTracker', { tab: false })
    const site = (): number => askedOps('searches').length + askedOps('filesMany').length
    const after = site()
    expect(askedOps('searches').length).toBeGreaterThanOrEqual(2)
    // nothing is stopped now: signing in again from the account page resumes nothing
    await press(/account/i)
    await press(/Sign in again/)
    expect(askedOps('connect')).toHaveLength(3)
    expect(site()).toBe(after)
  })

  it('P2 the dot waits for a page: dim while the check is held, green after; one check on open', async () => {
    await mount('idle', { holdVerify: true })
    expect(askedOps('verify')).toHaveLength(1)
    expect(dotColor()).toBe(nightStudioNativeTheme.dim)
    expect(accountButton().label).toBe('RuTracker account, checking the session')
    engine.openVerify()
    await settle()
    expect(dotColor()).toBe(KIT.success)
    expect(accountButton().label).toBe('RuTracker account, signed in')
    expect(askedOps('verify')).toHaveLength(1)
  })

  it('P3 a check that finds the session signed out puts the sign-in card in the search card\'s place', async () => {
    await mount('verify-signed-out')
    expect(askedOps('verify')).toHaveLength(1)
    expectText('Sign in to RuTracker')
    expect(fieldNodes(FIELD)).toHaveLength(0)
    expect(findAllControls(/^Search$/, { tab: false })).toHaveLength(0)
    expect(dotColor()).toBe(nightStudioNativeTheme.danger)
    expect(accountButton().label).toBe('RuTracker account, signed out')
  })

  it('P4 an unconfirmed session: dim dot, no banner, and the first answer turns it green', async () => {
    await mount('unconfirmed')
    expect(dotColor()).toBe(nightStudioNativeTheme.dim)
    expect(accountButton().label).toBe('RuTracker account, session not confirmed')
    expect(alerts()).toHaveLength(0)
    expect(findAllControls(/Sign in again|Open the check/)).toHaveLength(0)
    expect(fieldNodes(FIELD)).toHaveLength(1)
    await search('Joe Cocker')
    expectText(/^Matching files: \d+/)
    expect(dotColor()).toBe(KIT.success)
    // the account page says the session was not confirmed, until something proved it
    await press(/account/i)
    expectText('Connected to RuTracker')
    expect(hasText('RuTracker session not confirmed')).toBe(false)
  })

  it('P4b the account page of an unconfirmed session says so', async () => {
    await mount('unconfirmed')
    await press(/account/i)
    expectText('RuTracker session not confirmed')
    expect(hasText('Connected to RuTracker')).toBe(false)
  })

  it('P5 keep-alive: quiet checks only when no request proved the session for ten minutes', async () => {
    const quiet = (): TorrentRequest[] => askedOps('verify').filter(r => (r as { quiet?: boolean }).quiet === true)
    // a foreground return soon after the check on opening asks nothing
    await mount('idle')
    expect(askedOps('verify')).toHaveLength(1)
    expect(quiet()).toHaveLength(0)
    await advance(9 * 60 * 1000)
    await act(async () => {
      appStateHandler!('active')
    })
    await settle()
    expect(quiet()).toHaveLength(0)
    // a background state is not a return
    await act(async () => {
      appStateHandler!('background')
    })
    await settle()
    expect(quiet()).toHaveLength(0)
    // ten minutes without a proof: the return asks, quietly
    jest.setSystemTime(Date.now() + 11 * 60 * 1000)
    await act(async () => {
      appStateHandler!('active')
    })
    await settle()
    expect(quiet()).toHaveLength(1)
    expect(askedOps('verify')).toHaveLength(2)
    // and so does the timer
    act(() => tree!.unmount())
    tree = null
    jest.restoreAllMocks()
    await mount('idle')
    await advance(10 * 60 * 1000)
    expect(quiet()).toHaveLength(1)
  })

  it('P5e the timer keeps its cadence when the opening check takes seconds to answer', async () => {
    const quiet = (): TorrentRequest[] => askedOps('verify').filter(r => (r as { quiet?: boolean }).quiet === true)
    // the proof lands a few seconds after the timer starts: a timer exactly as long as the
    // threshold would see 9 min 57 s on its first tick, skip, and not look again for 10 minutes
    await mount('idle', { holdVerify: true })
    await advance(3000)
    engine.openVerify()
    await settle()
    expect(quiet()).toHaveLength(0)
    await advance(11 * 60 * 1000)
    expect(quiet()).toHaveLength(1)
    // the quiet check proved the session too: the next one is ten minutes after it, not sooner
    await advance(5 * 60 * 1000)
    expect(quiet()).toHaveLength(1)
    await advance(6 * 60 * 1000)
    expect(quiet()).toHaveLength(2)
  })

  it('P5f an opening check that answers after several polls is not superseded by a quiet one', async () => {
    const quiet = (): TorrentRequest[] => askedOps('verify').filter(r => (r as { quiet?: boolean }).quiet === true)
    await mount('verify-signed-out', { holdVerify: true })
    expect(askedOps('verify')).toHaveLength(1)
    expect(accountButton().label).toBe('RuTracker account, checking the session')
    // eleven polls and one threshold pass while the opening check is still out
    await advance(11 * 60 * 1000)
    expect(quiet()).toHaveLength(0)
    expect(askedOps('verify')).toHaveLength(1)
    expect(accountButton().label).toBe('RuTracker account, checking the session')
    engine.openVerify()
    await settle()
    // its answer stands: the session is gone, and the sign-in card leads
    expectText('Sign in to RuTracker')
    expect(accountButton().label).toBe('RuTracker account, signed out')
    expect(dotColor()).toBe(nightStudioNativeTheme.danger)
    expect(askedOps('verify')).toHaveLength(1)
  })

  it('P5g a session no request has proved yet is first re-asked ten minutes after opening, not at the first poll', async () => {
    const quiet = (): TorrentRequest[] => askedOps('verify').filter(r => (r as { quiet?: boolean }).quiet === true)
    await mount('unconfirmed')
    expect(askedOps('verify')).toHaveLength(1)
    await advance(9 * 60 * 1000)
    expect(quiet()).toHaveLength(0)
    await advance(2 * 60 * 1000)
    expect(quiet()).toHaveLength(1)
  })

  it('P5b a search within ten minutes counts as a visit: the timer asks nothing', async () => {
    await mount('idle')
    await advance(9 * 60 * 1000)
    await search('Joe Cocker')
    await advance(2 * 60 * 1000)
    expect(askedOps('verify')).toHaveLength(1)
    jest.setSystemTime(Date.now() + 5 * 60 * 1000)
    await act(async () => {
      appStateHandler!('active')
    })
    await settle()
    expect(askedOps('verify')).toHaveLength(1)
  })

  it('P5c with no sign-in there is nothing to keep alive', async () => {
    await mount('signed-out')
    jest.setSystemTime(Date.now() + 11 * 60 * 1000)
    await act(async () => {
      appStateHandler!('active')
    })
    await advance(10 * 60 * 1000)
    expect(askedOps('verify')).toHaveLength(0)
  })

  it('P5d a quiet check that is still held does not delay a search', async () => {
    await mount('idle', { holdQuietVerify: true })
    jest.setSystemTime(Date.now() + 11 * 60 * 1000)
    await act(async () => {
      appStateHandler!('active')
    })
    await settle()
    expect(askedOps('verify').filter(r => (r as { quiet?: boolean }).quiet === true)).toHaveLength(1)
    await search('Joe Cocker')
    expect(askedOps('searches')).toHaveLength(1)
    expectText(/^Matching files: \d+/)
    engine.openVerify()
    await settle()
  })
})

describe('torrent screen: guards that hold before and after', () => {
  const importFirst = async (): Promise<void> => {
    await downloadsTab()
    await press(/^Add song/)
  }

  it('G1 importing locks removal and hands the file over after unlocking', async () => {
    await mount('importing')
    await importFirst()
    expect(lastPreventRemove()[0]).toBe(true)
    expect(mockNav.setOptions).toHaveBeenCalledWith({ gestureEnabled: false })
    await press(/[Ll]ibrary/, { force: true })
    expect(onClose).not.toHaveBeenCalled()
    expect(onImport).not.toHaveBeenCalled()
    engine.release()
    await settle()
    await advance(10)
    expect(onImport).toHaveBeenCalledTimes(1)
    expect(onImport.mock.calls[0][0]).toEqual(
      expect.objectContaining({ name: expect.stringMatching(/\.mp3$/), path: expect.any(String) })
    )
    const unlocks = mockNav.setOptions.mock.calls
      .map((c, i) => ({ opts: c[0], order: mockNav.setOptions.mock.invocationCallOrder[i] }))
      .filter(c => c.opts.gestureEnabled === true)
    expect(unlocks.length).toBeGreaterThan(0)
    expect(Math.max(...unlocks.map(u => u.order))).toBeLessThan(onImport.mock.invocationCallOrder[0])
    expect(lastPreventRemove()[0]).toBe(false)
  })

  it('G2 a failed copy unlocks the screen and imports nothing', async () => {
    await mount('importing', { failConsume: true })
    await importFirst()
    engine.release()
    await settle()
    await advance(10)
    expect(onImport).not.toHaveBeenCalled()
    expect(lastPreventRemove()[0]).toBe(false)
    expect(mockNav.setOptions).toHaveBeenLastCalledWith({ gestureEnabled: true })
    await press(/[Ll]ibrary/)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('G3 opening a release, selecting and adding dismiss the keyboard; results stay tappable', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
    await mount('picker')
    const scroll = tree!.root.findByType(ScrollView)
    expect(scroll.props.keyboardShouldPersistTaps).toBe('handled')
    expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(true)
    await search('Joe Cocker Unchain My Heart')
    dismiss.mockClear()
    await press(/^Browse the whole release: /)
    expect(dismiss).toHaveBeenCalled()
    dismiss.mockClear()
    const radio = radios()[2]
    await act(async () => {
      radio.props.onPress()
    })
    expect(dismiss).toHaveBeenCalled()
  })

  it('G3b pressing "+" on a match dismisses the keyboard', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
    await mount('find-results')
    await search()
    dismiss.mockClear()
    await press(/^Add to queue/)
    expect(dismiss).toHaveBeenCalled()
  })

  it("G4' MP3 is the default and toggling clears results but keeps the typed text", async () => {
    await mount('idle')
    await search('Joe Cocker')
    expectText(/^Matching files: \d+/)
    const chip = find(/MP3/, { tab: true })
    expect(chip.state.selected).toBe(true)
    await press(/MP3/, { tab: true })
    expect(find(/MP3/, { tab: true }).state.selected).toBe(false)
    expect(hasText(/^Matching files: \d+/)).toBe(false)
    expect(fieldValue(FIELD)).toBe('Joe Cocker')
    await press(/MP3/, { tab: true })
    expect(find(/MP3/, { tab: true }).state.selected).toBe(true)
  })

  it('G7 the keyboard Search key sends no empty search and does not restart a running one', async () => {
    const submit = async (label: Matcher): Promise<void> => {
      const field = tree!.root.findAll(
        n => typeof n.props.onSubmitEditing === 'function' && ok(n.props.accessibilityLabel, label)
      )[0]
      if (!field) throw new Error(`No submittable field labelled ${String(label)}`)
      await act(async () => {
        field.props.onSubmitEditing()
      })
      await settle()
    }
    // as S4: matches found, the search still running on a held wave
    await mount('find-results', { holdFilesAfter: 1 })
    await search()
    expectText(/Stop search/)
    // a restart would clear the matches found so far
    const adds = addButtons().length
    expect(adds).toBeGreaterThan(0)
    const asked = askedOps('searches').length
    await submit(FIELD)
    expectText(/Stop search/)
    expect(askedOps('searches')).toHaveLength(asked)
    expect(addButtons()).toHaveLength(adds)
    engine.open()
    await settle()

    await type(FIELD, '   ')
    const before = askedOps('searches').length
    await submit(FIELD)
    expect(askedOps('searches')).toHaveLength(before)
  })

  it('G6 removing a finished file asks first; cancelling a waiting one does not', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
    await mount('ready')
    await downloadsTab()
    const jobs = await realCreateQueue()
    const finished = jobs.find(j => j.state === 'complete')
    await press(new RegExp('^Remove download: ' + finished.name.replace(/[.()]/g, '\\$&')), { byLabel: true })
    expect(alert).toHaveBeenCalledTimes(1)
    expect(askedOps('remove')).toHaveLength(0)
    const buttons = alert.mock.calls[0][2] as Array<{ text: string; style?: string; onPress?: () => void }>
    const confirm = buttons.find(b => b.style === 'destructive')!
    await act(async () => {
      confirm.onPress!()
    })
    await settle()
    expect(askedOps('remove')).toHaveLength(1)
    alert.mockClear()
    await press(/^Cancel download: /, { byLabel: true })
    expect(alert).not.toHaveBeenCalled()
    expect(askedOps('remove')).toHaveLength(2)
  })
})
