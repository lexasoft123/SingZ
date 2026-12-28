// @vitest-environment jsdom
/*
 * Where a person finds song downloads. The complaint this pins: "How can I
 * download torrents from Desktop? I do not see any button there." — the only
 * door was a hard-coded English pill on the drop screen, so with a song open
 * (or in Training, or in any language but English) there was nothing to click.
 */
import { resolve } from 'node:path'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadLocale, setLocale, t } from '../../src/shared/i18n'
import { TorrentButton, torrentSummaryText } from '../../src/renderer/src/components/TorrentButton'
import DropScreen from '../../src/renderer/src/components/DropScreen'
import { summarizeTorrentQueue, type TorrentQueueSummary } from '../../src/renderer/src/torrent-queue'
import { ru } from '../../src/shared/i18n/ru'
import { readSourceWithEnglish } from './i18n-source'
import type { TorrentJob } from '../../src/shared/torrent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const idle = summarizeTorrentQueue(null)
const job = (patch: Partial<TorrentJob>): TorrentJob => ({
  release: '1', index: 0, name: 'Sonne.mp3', size: 1000, done: 0, speed: 0, state: 'queued', ...patch
})
const summary = (jobs: TorrentJob[], paused = false): TorrentQueueSummary =>
  summarizeTorrentQueue({ paused, downloads: jobs })

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setLocale('en')
  delete (window as { singz?: unknown }).singz
})
const render = (node: React.ReactElement): void => act(() => root.render(node))

describe('the titlebar button', () => {
  it('is a clearly labelled "Get songs" button that opens the search', () => {
    const onOpen = vi.fn()
    render(createElement(TorrentButton, { summary: idle, onOpen }))
    const button = host.querySelector('button')!
    expect(button.textContent).toBe('Get songs')
    expect(button.title).toBe('Find a song and download it from RuTracker')
    // its name survives the label being hidden in a narrow window (the name would
    // otherwise become the long tooltip, and screen readers and tests look for "Get songs")
    expect(button.getAttribute('aria-label')).toBe('Get songs')
    act(() => button.click())
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('search')
  })

  it('shows a running download as a badge and a progress bar, and opens Downloads', () => {
    const onOpen = vi.fn()
    render(createElement(TorrentButton, {
      summary: summary([job({ state: 'downloading', done: 420 })]),
      onOpen
    }))
    const button = host.querySelector('button')!
    expect(button.textContent).toBe('Downloads42%')
    expect(button.getAttribute('aria-label')).toBe('Downloading “Sonne.mp3” — 42%')
    expect((host.querySelector('.torrent-btn-bar') as HTMLElement).style.width).toBe('42%')
    expect(button.dataset.state).toBe('downloading')
    act(() => button.click())
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('downloads')
  })

  it.each([
    ['paused', summary([job({ state: 'paused', done: 100 })], true), 'Downloads are paused', 'Paused'],
    ['ready', summary([job({ state: 'complete' }), job({ release: '2', state: 'complete' })]), 'Downloaded songs ready to open: 2', '2'],
    ['attention', summary([job({ state: 'error' })]), 'A download needs attention', '!']
  ] as const)('says %s in words for assistive tech and as a short badge', (kind, s, text, badge) => {
    const onOpen = vi.fn()
    render(createElement(TorrentButton, { summary: s, onOpen }))
    const button = host.querySelector('button')!
    expect(button.dataset.state).toBe(kind)
    expect(torrentSummaryText(s)).toBe(text)
    expect(button.getAttribute('aria-label')).toBe(text)
    expect(host.querySelector('.torrent-btn-badge')!.textContent).toBe(badge)
    act(() => button.click())
    expect(onOpen).toHaveBeenCalledWith('downloads')
  })

  it('speaks the chosen language instead of a hard-coded English label', async () => {
    await loadLocale('ru')
    setLocale('ru')
    render(createElement(TorrentButton, { summary: idle, onOpen: vi.fn() }))
    const label = host.querySelector('.torrent-btn-label')!.textContent
    expect(label).toBe(ru['app.titlebar.getSongs'])
    expect(label).not.toBe('Get songs')
    expect(t('app.titlebar.downloads')).toBe(ru['app.titlebar.downloads'])
  })
})

describe('the drop screen button', () => {
  const stubApi = (): void => {
    window.singz = {
      onGdriveState: () => () => {},
      onGdriveProgress: () => () => {},
      listProjects: async () => ({ root: '/library', projects: [] }),
      gdriveStatus: async () => ({ configured: false, signedIn: false })
    } as unknown as typeof window.singz
  }
  const props = (patch: Record<string, unknown>) => ({
    gdriveIcon: '', loading: false, onBrowse: vi.fn(), onTorrent: vi.fn(), onOpenProject: vi.fn(),
    onManageStorage: vi.fn(), onShowLog: vi.fn(), ...patch
  })
  const find = (text: string): HTMLButtonElement | undefined =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === text)

  it.each([['empty drop screen', {}], ['catalog over an open song', { openName: 'Sonne' }]])(
    'offers the downloader on the %s and fires onTorrent',
    async (_name, extra) => {
      stubApi()
      const p = props(extra)
      render(createElement(DropScreen, p as never))
      await act(async () => { await Promise.resolve() })
      const button = find('Download from RuTracker…')
      expect(button, 'a labelled download button').toBeDefined()
      expect(find('Search RuTracker')).toBeUndefined()
      act(() => button!.click())
      expect(p.onTorrent).toHaveBeenCalledOnce()
      expect(p.onBrowse).not.toHaveBeenCalled()
    }
  )

  it('translates the button instead of printing English in every language', async () => {
    stubApi()
    await loadLocale('ru')
    setLocale('ru')
    render(createElement(DropScreen, props({}) as never))
    await act(async () => { await Promise.resolve() })
    expect(find(ru['library.dropScreen.getSongs'])).toBeDefined()
    expect(find('Download from RuTracker…')).toBeUndefined()
  })
})

describe('where the app mounts it', () => {
  const app = readSourceWithEnglish(resolve(__dirname, '../../src/renderer/src/App.tsx'))
  const header = app.slice(app.indexOf('<header className="titlebar">'), app.indexOf('</header>'))

  it('puts the button in the titlebar, outside every screen and song-state condition', () => {
    const at = header.search(/<TorrentEntry\b/)
    expect(at, 'the titlebar renders <TorrentEntry>').toBeGreaterThan(0)
    // Not tucked inside the Catalog button's `phase === 'ready'` block or any
    // other `{cond && …}`: every brace opened before it has been closed.
    const before = header.slice(0, at)
    expect((before.match(/\{/g) ?? []).length, 'no open JSX expression around the button').toBe((before.match(/\}/g) ?? []).length)
    expect(header.slice(at, header.indexOf('/>', at))).not.toMatch(/phase|song|appSection/)
  })

  it('opens the dialog on the right screen from every entry point', () => {
    expect(app).toContain('onOpen={setShowTorrent}')
    expect(app).toContain("onTorrent={() => setShowTorrent('search')}")
    expect(app).toContain('initialView={showTorrent}')
  })

  it('keeps the drop screen free of hard-coded English', () => {
    const drop = readSourceWithEnglish(resolve(__dirname, '../../src/renderer/src/components/DropScreen.tsx'))
    expect(drop).not.toContain('Search RuTracker')
    expect(drop).toContain("t('library.dropScreen.getSongs'")
  })
})
