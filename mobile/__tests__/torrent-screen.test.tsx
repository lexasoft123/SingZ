/**
 * Screen-level regressions for the phone's RuTracker screen.
 *
 * The same file can be pointed at the previous screen (TORRENT_OLD_SCREEN=1): the engine is then
 * injected through jest.mock('../src/torrent') because the old screen has no fixture seam. Every
 * query goes by accessibilityRole/Label/State and rendered text, and every lookup THROWS when it
 * finds nothing, so a missing control fails the test instead of passing it vacuously.
 */
import React from 'react'
import TestRenderer, { act, type ReactTestInstance } from 'react-test-renderer'
import { Alert, Keyboard, ScrollView, StyleSheet } from 'react-native'
import type { TorrentRequest, TorrentResult, TorrentTransport } from '../../src/shared/torrent'
import { serializeSiteRequests } from '../../src/shared/torrent-song-session'
import { i18nSetLocale } from '../src/gen/training-lib'
import { TEST } from '../src/ui/testhooks'
import * as fixtureModule from '../src/ui/TorrentFixture'
import type { TorrentFixtureScenario, TorrentFixtureTransport } from '../src/ui/TorrentFixture'

const OLD = process.env.TORRENT_OLD_SCREEN === '1'

const mockNav = { setOptions: jest.fn() }
const mockPreventRemove = jest.fn()
const mockTransport: { current: TorrentTransport | null } = { current: null }

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => mockNav,
  usePreventRemove: (...args: unknown[]) => mockPreventRemove(...args)
}))
// Old-screen mode: the engine arrives through the module the old screen already imports.
jest.mock('../src/torrent', () => {
  const actual = jest.requireActual('../src/torrent')
  const viaHolder = (request: TorrentRequest): Promise<TorrentResult> =>
    mockTransport.current!(request)
  return { ...actual, torrentRequest: viaHolder, torrentTransport: viaHolder }
})

const realCreate = fixtureModule.createFixtureTransport

// Loaded with the file, not inside the first test's mount(): a cold transform of the
// screen's module tree counted against S1's 5 s timeout and exceeded it on CI (2.1 s
// even on a fast Mac with --no-cache). The mocks above are hoisted, so they still apply.
const Screen = require('../src/ui/TorrentScreen').default as React.ComponentType<{
  onClose: () => void
  onImport: (file: unknown) => void
}>

interface EngineOptions {
  /** Let this many `files` requests through, then hold the next one until open(). */
  holdFilesAfter?: number
  failConsume?: boolean
  /** Answer every site search with this error. */
  failSearch?: string
}
type Engine = TorrentFixtureTransport & { open(): void }

/** The fixture's own transport, plus the gates a screen test needs (see § 10.2 deviation notes). */
function makeEngine(scenario: TorrentFixtureScenario, opts: EngineOptions = {}): Engine {
  const real = realCreate(scenario)
  const asked: TorrentRequest[] = []
  let files = 0
  let opened = false
  const waiting: Array<() => void> = []
  const engine = (async (request: TorrentRequest): Promise<TorrentResult> => {
    asked.push({ ...request })
    if (request.op === 'files' && opts.holdFilesAfter !== undefined && !opened) {
      files += 1
      if (files > opts.holdFilesAfter) await new Promise<void>(resolve => waiting.push(resolve))
    }
    if (request.op === 'search' && opts.failSearch) return { ok: false, error: opts.failSearch }
    if (request.op === 'consume' && opts.failConsume) {
      await real(request).catch(() => undefined)
      return { ok: false, error: 'The copy failed.' }
    }
    return real(request)
  }) as Engine
  engine.asked = asked
  engine.release = () => real.release()
  engine.open = () => {
    opened = true
    waiting.splice(0).forEach(resolve => resolve())
  }
  return engine
}

let tree: TestRenderer.ReactTestRenderer | null = null
let engine!: Engine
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
  if (OLD) mockTransport.current = serializeSiteRequests(engine)
  else {
    TEST!.torrentFixture = scenario
    jest.spyOn(fixtureModule, 'createFixtureTransport').mockImplementation(() => engine)
  }
  TEST!.torrentFixtureScript = false
  await act(async () => {
    tree = TestRenderer.create(<Screen onClose={onClose} onImport={onImport} />)
  })
  await settle()
  // The old screen opens on Downloads whenever a job is active; the new one always opens on Search.
  if (OLD && findAllControls(/^Find songs$/).length) await press(/^Find songs$/)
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
async function type(label: Matcher, value: string): Promise<void> {
  const field = tree!.root.findAll(
    n => typeof n.props.onChangeText === 'function' && ok(n.props.accessibilityLabel, label)
  )[0]
  if (!field) throw new Error(`No text field labelled ${String(label)}`)
  await act(async () => {
    field.props.onChangeText(value)
  })
  await settle()
}
function fieldValue(label: Matcher): string {
  const field = tree!.root.findAll(
    n => typeof n.props.onChangeText === 'function' && ok(n.props.accessibilityLabel, label)
  )[0]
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
const mountAs = mount
const exact = (title: string): RegExp =>
  new RegExp('^' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '')

// ---------------------------------------------------------------- flows through the UI

async function findSong(artist = 'Joe Cocker', title = 'First We Take Manhattan'): Promise<void> {
  await type('Artist', artist)
  await type('Song title', title)
  await press('Find song')
}
async function searchReleases(query = 'creedence clearwater revival'): Promise<void> {
  await press('Releases')
  await type('Artist or song title', query)
  await press('Search', { tab: false })
}
const downloadsTab = (): Promise<void> => press(/^Downloads/)

const MATCH = 'Joe Cocker - First We Take Manhattan.mp3'
const firstReleaseTitle = 'Joe Cocker - Discography (1969-2012) [MP3, 320 kbps]'

describe('torrent screen: regressions (red on the old screen)', () => {
  it('S1 an expired session shows the reason with a sign-in action that recovers', async () => {
    await mountAs('expired')
    await searchReleases('bad moon rising')
    expect(alerts().length).toBeGreaterThan(0)
    expect(alerts().map(textOf).join(' ')).toMatch(/expired/i)
    await press(/Sign in again/)
    expect(askedOps('connect')).toHaveLength(1)
    await press('Search', { tab: false })
    expectText(firstReleaseTitle)
  })

  it('S2 the account page offers Sign in again while connected', async () => {
    await mountAs('idle')
    await press(/account/i)
    expect(findAllControls(/Sign in again/).length).toBeGreaterThan(0)
  })

  it('S3 Downloads stays usable and polling during a Songs search', async () => {
    await mountAs('songs-searching')
    await findSong()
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

  it('S4 adding a match during the search waits for the site slot, then starts it', async () => {
    // songs-results data, with the 4th site request held: two matches exist, the search is still running
    await mountAs('songs-results', { holdFilesAfter: 3 })
    await findSong()
    expectText(/Stop search/)
    const adds = findAllControls(/^Add to queue: /, { byLabel: true })
    expect(adds.length).toBeGreaterThan(0)
    expect(adds[0].disabled).toBe(false)
    await press(/^Add to queue: /, { byLabel: true })
    expect(askedOps('start')).toHaveLength(0)
    expectText(/Stop search/)
    engine.open()
    await settle()
    await advance(10)
    const starts = askedOps('start') as Array<{ op: 'start'; release: string; index: number }>
    expect(starts).toHaveLength(1)
    // the first match (list position 0) is already queued, so "+" belongs to the match in position 2
    expect(starts[0].release).toBe('6100114')
  })

  it('S5 a queued match shows "In your downloads" and no add button', async () => {
    await mountAs('songs-results')
    await findSong()
    expectText('In your downloads')
    const adds = findAllControls(new RegExp('^Add to queue: ' + MATCH.replace(/[.()]/g, '\\$&')), {
      byLabel: true
    })
    expect(adds).toHaveLength(1)
  })

  it('S6 exactly one tab is selected and it flips on press', async () => {
    await mountAs('idle')
    const state = (m: Matcher): boolean | undefined => find(m, { tab: true }).state.selected
    expect([state(/^Search$/), state(/^Downloads/)].filter(v => v === true)).toHaveLength(1)
    expect(state(/^Search$/)).toBe(true)
    await downloadsTab()
    expect(state(/^Search$/)).toBe(false)
    expect(state(/^Downloads/)).toBe(true)
  })

  it('S7 no result counters or sort caption before a search', async () => {
    await mountAs('idle')
    const bad = /\d+ releases|Releases: \d|seeders first/i
    expect(allText()).not.toMatch(bad)
    await press('Releases')
    expect(allText()).not.toMatch(bad)
    expectText(/Artist or song title|Search/) // the release form really rendered
  })

  it('S8 queued rows carry a progress bar with their percent', async () => {
    await mountAs('queue')
    await downloadsTab()
    const bars = tree!.root.findAll(n => n.props.accessibilityRole === 'progressbar' && n.props.accessibilityValue)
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
    await mountAs('ready')
    await downloadsTab()
    const jobs = await realCreateQueue()
    const names: string[] = jobs.map(j => j.name)
    const adds = findAllControls(/^Add song/, { byLabel: true })
    expect(adds.length).toBe(2)
    for (const c of adds) {
      expect(names.some(n => c.label!.includes(n))).toBe(true)
      expect(names.some(n => c.text.includes(n))).toBe(false)
    }
    // songs-results: the "+" action
    act(() => tree!.unmount())
    jest.restoreAllMocks()
    await mountAs('songs-results')
    await findSong()
    const plus = findAllControls(/^Add to queue: /, { byLabel: true })
    expect(plus.length).toBeGreaterThan(0)
    for (const c of plus) expect(c.text).not.toContain('.mp3')
  })

  it('S10 Russian: every visible string is translated', async () => {
    const scenarios: Array<{ scenario: TorrentFixtureScenario; go?: () => Promise<void> }> = [
      { scenario: 'idle' },
      { scenario: 'songs-results', go: () => findSong() },
      { scenario: 'queue', go: downloadsTab },
      { scenario: 'ready', go: downloadsTab },
      { scenario: 'signed-out' }
    ]
    for (const { scenario, go } of scenarios) {
      await mountAs(scenario)
      if (go) await go()
      // fixture data (file and release names) is not interface copy
      const probe = realCreate(scenario)
      await probe({ op: 'connect' })
      const names = new Set<string>(['Joe Cocker', 'First We Take Manhattan'])
      const search = (await probe({ op: 'search', query: 'x', offset: 0, mode: 'release' })) as any
      for (const r of search.data.releases) {
        names.add(r.title)
        const f = (await probe({ op: 'files', release: r.id })) as any
        for (const file of f.data.files) names.add(file.name).add(file.path)
        names.add(f.data.name)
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
    await mountAs('picker')
    await searchReleases()
    await press(exact(firstReleaseTitle))
    const list = radios()
    expect(list.length).toBe(20)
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
    await mountAs('idle', { failSearch: 'Could not reach RuTracker. Check your connection and try again.' })
    await searchReleases('bad moon rising')
    expect(alerts().map(textOf).join(' ')).toMatch(/Could not reach RuTracker/)
    await press('Dismiss')
    expect(alerts()).toHaveLength(0)
    await press('Search', { tab: false })
    expect(askedOps('search')).toHaveLength(2)
    expect(alerts().map(textOf).join(' ')).toMatch(/Could not reach RuTracker/)
  })

  it('S14 the page paints no fill of its own, so the app scene gradient shows through', async () => {
    await mountAs('idle')
    // Every other route (Catalog, Train) is transparent over SceneBackgroundRoot;
    // an opaque fill here made this the one flat-black page in the app.
    const root = tree!.toJSON() as TestRenderer.ReactTestRendererJSON
    expect(Array.isArray(root)).toBe(false)
    const fill = StyleSheet.flatten(root.props.style)?.backgroundColor
    expect(fill === undefined || fill === 'transparent').toBe(true)
  })

  it('S15 the search controls sit in one card and a release row ends in a chevron, not a seeders stat', async () => {
    await mountAs('idle')
    const flat = (n: ReactTestInstance): Record<string, unknown> =>
      (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>
    const ancestors = (n: ReactTestInstance): ReactTestInstance[] => {
      const out: ReactTestInstance[] = []
      for (let p = n.parent; p; p = p.parent) out.push(p)
      return out
    }
    // the card is the glass panel (26 radius, 16 padding) holding chips, fields and the action
    const panelOf = (n: ReactTestInstance): ReactTestInstance | undefined =>
      ancestors(n).find(a => flat(a).borderRadius === 26 && flat(a).padding === 16)
    const inPanel = (): void => {
      const toolbar = tree!.root.findAll(n => n.props.accessibilityRole === 'toolbar')[0]
      const input = tree!.root.findAll(n => typeof n.props.onChangeText === 'function')[0]
      const action = find(/^Find song$|^Search$/, { tab: false }).node
      expect(panelOf(toolbar)).toBeDefined()
      expect(panelOf(input)).toBe(panelOf(toolbar))
      expect(panelOf(action)).toBe(panelOf(toolbar))
    }
    inPanel()
    await press('Releases')
    inPanel()
    await type('Artist or song title', 'creedence clearwater revival')
    await press('Search', { tab: false })
    const release = find(exact(firstReleaseTitle)).node
    const rowText = textOf(release)
    // seeders move into the meta line, like the song rows
    expect(rowText).toMatch(/ · Seeders: \d+/)
    // the old trailing stat read "480" over "seeders" (text "480seeders")
    expect(rowText).not.toMatch(/\d\s*seeders/)
    // the trailing control is the decorative chevron
    const chevron = release.findAll(n => (n.type as unknown) === 'Text' && textOf(n) === '\u203A')[0]
    expect(chevron).toBeDefined()
    expect(chevron.props.accessible).toBe(false)
    expect(chevron.props.importantForAccessibility).toBe('no')
  })

  it('S16 the chip row survives a mode switch, wraps, and the running search stays in the card', async () => {
    await mountAs('songs-results', { holdFilesAfter: 3 })
    const toolbar = (): ReactTestInstance =>
      tree!.root.findAll(n => typeof n.type === 'string' && n.props.accessibilityRole === 'toolbar')[0]
    const flat = (n: ReactTestInstance): Record<string, unknown> =>
      (StyleSheet.flatten(n.props.style) ?? {}) as Record<string, unknown>
    // long labels (es-419, pt-BR, fil) must wrap inside the card, not overhang it
    expect(flat(toolbar()).flexWrap).toBe('wrap')
    // switching mode swaps only the form: the toolbar updates in place. A fiber
    // that is neither the old one nor its alternate means React remounted it
    // (and a screen reader lost its focus on the chip just pressed).
    type Fiber = { alternate: Fiber | null }
    const fiber = (): Fiber => (toolbar() as unknown as { _fiber: Fiber })._fiber
    const same = (a: Fiber, b: Fiber): boolean => a === b || a.alternate === b
    const before = fiber()
    expect(before).toBeTruthy()
    await press('Releases')
    expect(same(fiber(), before)).toBe(true)
    await press('Songs')
    expect(same(fiber(), before)).toBe(true)
    // while a search runs, its progress takes the action's place in the same card
    await findSong()
    const stop = find(/Stop search/).node
    const panelOf = (n: ReactTestInstance): ReactTestInstance | undefined => {
      for (let p = n.parent; p; p = p.parent)
        if (flat(p).borderRadius === 26 && flat(p).padding === 16) return p
      return undefined
    }
    expect(panelOf(stop)).toBeDefined()
    expect(panelOf(stop)).toBe(panelOf(toolbar()))
    engine.open()
    await settle()
  })

  it('S17 the picker footer holds only the action; its note stands in the page', async () => {
    await mountAs('picker')
    await searchReleases()
    await press(exact(firstReleaseTitle))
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
    await mountAs('picker')
    await searchReleases()
    await press(exact(firstReleaseTitle))
    const [prevent, handler] = lastPreventRemove()
    expect(prevent).toBe(true)
    await act(async () => {
      handler()
    })
    await settle()
    expect(onClose).not.toHaveBeenCalled()
    expect(radios()).toHaveLength(0)
    expectText(firstReleaseTitle)
  })
})

describe('torrent screen: guards that hold before and after', () => {
  const importFirst = async (): Promise<void> => {
    await downloadsTab()
    await press(/^Add song/)
  }

  it('G1 importing locks removal and hands the file over after unlocking', async () => {
    await mountAs('importing')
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
    await mountAs('importing', { failConsume: true })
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

  it('G3 choosing, selecting and adding dismiss the keyboard; results stay tappable', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
    await mountAs('picker')
    const scroll = tree!.root.findByType(ScrollView)
    expect(scroll.props.keyboardShouldPersistTaps).toBe('handled')
    expect(scroll.props.automaticallyAdjustKeyboardInsets).toBe(true)
    await searchReleases()
    dismiss.mockClear()
    await press(exact(firstReleaseTitle))
    expect(dismiss).toHaveBeenCalled()
    dismiss.mockClear()
    const radio = radios()[2]
    await act(async () => {
      radio.props.onPress()
    })
    expect(dismiss).toHaveBeenCalled()
  })

  it('G3b pressing "+" on a match dismisses the keyboard (the old screen never did)', async () => {
    const dismiss = jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {})
    await mountAs('songs-results')
    await findSong()
    dismiss.mockClear()
    await press(/^Add to queue/)
    expect(dismiss).toHaveBeenCalled()
  })

  it('G4 MP3 is the default and toggling clears results but keeps the typed text', async () => {
    await mountAs('releases')
    await searchReleases('creedence')
    expectText(firstReleaseTitle)
    const chip = find(/MP3/, { tab: true })
    expect(chip.state.selected).toBe(true)
    await press(/MP3/, { tab: true })
    expect(find(/MP3/, { tab: true }).state.selected).toBe(false)
    expect(hasText(firstReleaseTitle)).toBe(false)
    expect(fieldValue('Artist or song title')).toBe('creedence')
    await press(/MP3/, { tab: true })
    expect(find(/MP3/, { tab: true }).state.selected).toBe(true)
  })

  it('G5 releases are listed by descending seeders and never mention leechers', async () => {
    await mountAs('releases')
    await searchReleases()
    const probe = realCreate('releases')
    const found = (await probe({ op: 'search', query: 'x', offset: 0, mode: 'release' })) as any
    const releases: Array<{ title: string; seeders: number }> = found.data.releases
    for (let i = 1; i < releases.length; i++) expect(releases[i].seeders).toBeLessThanOrEqual(releases[i - 1].seeders)
    const order = texts()
    let last = -1
    let shown = 0
    for (const r of releases) {
      const at = order.indexOf(r.title)
      if (at === -1) continue
      shown++
      expect(at).toBeGreaterThan(last)
      last = at
    }
    expect(shown).toBeGreaterThan(10)
    expect([...texts(), ...a11yStrings()].join('\n')).not.toMatch(/leech/i)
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
    // as S4: matches found, the search still running on a held file list
    await mountAs('songs-results', { holdFilesAfter: 3 })
    await findSong()
    expectText(/Stop search/)
    // a restart would clear the matches found so far (its request waits behind
    // the held one, so the engine alone cannot see it)
    const adds = findAllControls(/^Add to queue: /, { byLabel: true }).length
    expect(adds).toBeGreaterThan(0)
    await submit('Song title')
    expectText(/Stop search/)
    expect(findAllControls(/^Add to queue: /, { byLabel: true })).toHaveLength(adds)
    engine.open()
    await settle()

    await press('Releases')
    await type('Artist or song title', '   ')
    const before = askedOps('search').length
    await submit('Artist or song title')
    expect(askedOps('search')).toHaveLength(before)
  })

  it('G6 removing a finished file asks first; cancelling a waiting one does not', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {})
    await mountAs('ready')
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
