// @vitest-environment jsdom
/*
 * The download dialog, driven the way a person drives it, against a fake
 * engine behind window.singz.torrentRequest: what is on screen at each state
 * (queue visible on every screen, sign-in needed, expired session, nothing
 * found yet), where the cursor lands, and that words come from the dictionary.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { loadLocale, setLocale } from '../../src/shared/i18n'
import TorrentDialog from '../../src/renderer/src/components/TorrentDialog'
import { loadTorrentStrings } from '../../src/renderer/src/components/torrent-strings'
import { torrentQueue } from '../../src/renderer/src/torrent-queue'
import { KNOWN_TORRENT_ERRORS } from '../../src/renderer/src/components/torrent-errors'
import { matchTorrentError } from '../../src/shared/torrent-errors'
import { ru } from '../../src/shared/i18n/ru'
import { torrent as ruTorrent } from '../../src/shared/i18n/ru/torrent'
import { torrent as enTorrent } from '../../src/shared/i18n/en/torrent'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  RUTRACKER_CHALLENGE_MESSAGE,
  RUTRACKER_EXPIRED_MESSAGE,
  RUTRACKER_WAIT_CHALLENGE,
  RUTRACKER_WAIT_LOADING,
  type TorrentImport,
  type TorrentJob,
  type TorrentQueue,
  type TorrentRequest,
  type TorrentResult
} from '../../src/shared/torrent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const job = (patch: Partial<TorrentJob> = {}): TorrentJob => ({
  release: '5859639', index: 1582, name: 'First We Take Manhattan.mp3', size: 8957887, done: 0, speed: 0, state: 'queued', ...patch
})
const ok = (data: unknown): TorrentResult => ({ ok: true, data })

interface Engine {
  connected: boolean
  queue: TorrentQueue
  /** Replies per op, overriding the defaults. */
  reply: Partial<Record<TorrentRequest['op'], (r: TorrentRequest) => TorrentResult>>
  asked: TorrentRequest[]
}
let engine: Engine
let host: HTMLDivElement
let root: Root
let onClose: Mock<() => void>
let onImport: Mock<(file: TorrentImport) => void>

beforeEach(() => {
  engine = { connected: true, queue: { paused: false, downloads: [] }, reply: {}, asked: [] }
  window.singz = {
    torrentRequest: async (r: TorrentRequest) => {
      engine.asked.push(r)
      const custom = engine.reply[r.op]
      if (custom) return custom(r)
      switch (r.op) {
        case 'status': return ok(null)
        case 'queue': return ok(engine.queue)
        case 'account': return ok({ connected: engine.connected })
        case 'connect': return ok({ connected: engine.connected })
        case 'remove': {
          const gone = r as { release: string; index: number }
          engine.queue = { ...engine.queue, downloads: engine.queue.downloads.filter((j) => !(j.release === gone.release && j.index === gone.index)) }
          return ok(null)
        }
        case 'consume': return ok({ path: '/imports/x/First We Take Manhattan.mp3', name: 'First We Take Manhattan.mp3', size: 8957887 })
        default: return ok(null)
      }
    }
  } as unknown as typeof window.singz
  torrentQueue.publish({ paused: false, downloads: [] }) // the app-wide store outlives a test
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onClose = vi.fn<() => void>()
  onImport = vi.fn<(file: TorrentImport) => void>()
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.className = ''
  setLocale('en')
  delete (window as { singz?: unknown }).singz
})

const open = async (initialView?: 'search' | 'downloads'): Promise<void> => {
  await act(async () => {
    root.render(createElement(TorrentDialog, { onClose, onImport, initialView }))
  })
  await vi.waitFor(() => expect(host.querySelector('[role="status"].torrent-busy')).toBeNull())
}
const buttons = (): HTMLButtonElement[] => [...document.querySelectorAll('button')]
const button = (text: string): HTMLButtonElement | undefined => buttons().find((b) => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)
const heading = (): string => document.querySelector('.torrent-heading h2')!.textContent ?? ''
const type = async (input: HTMLInputElement, value: string): Promise<void> => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('first screen', () => {
  it('opens on a song search with the cursor already in the Artist field', async () => {
    await open()
    expect(heading()).toBe('Find a song')
    const artist = document.querySelector<HTMLInputElement>('input[aria-label="Artist"]')!
    expect(document.activeElement).toBe(artist)
  })

  it('asks a signed-out person to sign in, with the sign-in button focused and the password reassurance in words', async () => {
    engine.connected = false
    await open()
    expect(heading()).toBe('RuTracker account')
    const signIn = button('Sign in to RuTracker')!
    expect(signIn).toBeDefined()
    expect(document.activeElement).toBe(signIn)
    expect(document.body.textContent).toContain('Your password stays with the site.')
  })

  it('says so when the sign-in window was closed without signing in', async () => {
    engine.connected = false
    await open()
    await act(async () => { button('Sign in to RuTracker')!.click() })
    await vi.waitFor(() => expect(document.body.textContent).toContain('Sign-in was not finished.'))
    expect(engine.asked.filter((r) => r.op === 'connect')).toHaveLength(1)
  })

  it('opens straight on Downloads when the person came in through the queue button', async () => {
    engine.queue = { paused: false, downloads: [job({ state: 'complete', done: 8957887 })] }
    await open('downloads')
    expect(heading()).toBe('Your downloads')
  })

  it('puts the cursor back on whatever opened it', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    await open()
    expect(document.activeElement).not.toBe(opener)
    act(() => root.unmount())
    expect(document.activeElement).toBe(opener)
    opener.remove()
    root = createRoot(host)
  })
})

describe('the queue is visible without leaving the search', () => {
  it('shows what is downloading, with progress, above the search and opens Downloads from there', async () => {
    engine.queue = { paused: false, downloads: [job({ state: 'downloading', done: 3763312, speed: 1_200_000 })] }
    await open()
    const strip = document.querySelector('.torrent-strip')!
    expect(strip.textContent).toContain('Downloading “First We Take Manhattan.mp3” — 42%')
    expect((strip.querySelector('progress') as HTMLProgressElement).value).toBe(42)
    await act(async () => { button('View downloads')!.click() })
    expect(heading()).toBe('Your downloads')
    expect(document.querySelector('.torrent-strip')).toBeNull() // not twice on the Downloads screen
    const item = document.querySelector('.torrent-download-item')!
    expect(item.textContent).toContain('42% of 9.0 MB · 1.2 MB/s')
    expect((item.querySelector('progress') as HTMLProgressElement).value).toBe(42)
    expect(button('Cancel download: First We Take Manhattan.mp3')).toBeDefined()
  })

  it('stays out of the way when the queue is empty', async () => {
    await open()
    expect(document.querySelector('.torrent-strip')).toBeNull()
    await act(async () => { button('Downloads')!.click() })
    expect(document.body.textContent).toContain('No downloads yet. Find a song and add it to the queue.')
    expect(document.body.textContent).not.toContain('Ready to open · 0')
  })

  it('never prints NaN for a song whose size is not known yet', async () => {
    engine.queue = { paused: false, downloads: [job({ state: 'downloading', size: 0, done: 0 })] }
    await open('downloads')
    expect(document.body.textContent).not.toContain('NaN')
  })

  it('pushes its own queue to the titlebar button the moment something is added', async () => {
    expect(torrentQueue.getSummary().kind).toBe('idle')
    const publish = vi.spyOn(torrentQueue, 'publish')
    engine.queue = { paused: false, downloads: [job({ state: 'queued' })] }
    await open()
    expect(publish).toHaveBeenCalled()
    expect(torrentQueue.getSummary().kind).toBe('downloading')
  })

  it('never publishes its empty placeholder queue over a non-empty one while the real reply is pending', async () => {
    // The real engine answers `status` with a job whenever the queue is not
    // empty; the flow then clears busy BEFORE it has fetched the queue.
    const running = job({ state: 'downloading', done: 1000 })
    engine.queue = { paused: false, downloads: [running] }
    engine.reply.status = () => ok(running)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    engine.reply.queue = () => ok(engine.queue)
    const answer = window.singz.torrentRequest
    window.singz = {
      torrentRequest: async (r: TorrentRequest) => {
        if (r.op === 'queue') await gate
        return answer(r)
      }
    } as unknown as typeof window.singz
    torrentQueue.publish(engine.queue) // the store already knows the download
    const publish = vi.spyOn(torrentQueue, 'publish')
    publish.mockClear() // an earlier test's spy on the same method keeps its calls
    await act(async () => { root.render(createElement(TorrentDialog, { onClose, onImport })) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(publish.mock.calls.every(([queue]) => queue.downloads.length > 0)).toBe(true)
    expect(torrentQueue.getSummary().kind).toBe('downloading')
    release()
    await vi.waitFor(() => expect(host.querySelector('[role="status"].torrent-busy')).toBeNull())
    expect(torrentQueue.getSummary().kind).toBe('downloading')
  })
})

describe('finished songs', () => {
  const ready = job({ state: 'complete', done: 8957887 })
  it('offers Open in SingZ and Remove, and hands the opened file to the app', async () => {
    engine.queue = { paused: false, downloads: [ready] }
    await open('downloads')
    expect(document.body.textContent).toContain('Ready to open · 1')
    expect(document.body.textContent).toContain('save it from the player to keep it in your library')
    const openButton = button('Open First We Take Manhattan.mp3 in SingZ')!
    expect(openButton.textContent).toBe('Open in SingZ')
    expect(document.activeElement).toBe(openButton)
    await act(async () => { openButton.click() })
    await vi.waitFor(() => expect(onImport).toHaveBeenCalledOnce())
    expect(onImport.mock.calls[0][0]).toMatchObject({ path: '/imports/x/First We Take Manhattan.mp3' })
    expect(engine.asked).toContainEqual({ op: 'consume', release: '5859639', index: 1582 })
  })

  it('removes only the chosen download', async () => {
    engine.queue = { paused: false, downloads: [ready, job({ release: '77', index: 3, name: 'Other.mp3', state: 'complete', done: 8957887 })] }
    await open('downloads')
    await act(async () => { button('Remove download: Other.mp3')!.click() })
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Other.mp3'))
    expect(document.body.textContent).toContain('First We Take Manhattan.mp3')
  })
})

describe('when something goes wrong', () => {
  const searchFor = async (artist: string, title: string): Promise<void> => {
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Artist"]')!, artist)
    await type(document.querySelector<HTMLInputElement>('input[aria-label="Song title"]')!, title)
    await act(async () => { button('Find song')!.click() })
  }
  it('explains an expired session in plain words and offers to sign in again', async () => {
    engine.reply.search = () => ({ ok: false, error: 'Your RuTracker session has expired. Sign in again.' })
    await open()
    await searchFor('Joe Cocker', 'First We Take Manhattan')
    await vi.waitFor(() => expect(document.querySelector('[role="alert"].torrent-error')).not.toBeNull())
    const alert = document.querySelector('[role="alert"].torrent-error')!
    expect(alert.textContent).toContain('Your RuTracker session has expired. Sign in again to keep downloading.')
    expect(alert.textContent).not.toContain('Something went wrong')
    await act(async () => { alert.querySelector('button')!.click() })
    expect(engine.asked.filter((r) => r.op === 'connect')).toHaveLength(1)
  })

  it('says RuTracker wants to check, and offers no sign-in, when a challenge stopped the search (C8)', async () => {
    engine.reply.search = () => ({ ok: false, error: RUTRACKER_CHALLENGE_MESSAGE })
    await open()
    await searchFor('Joe Cocker', 'First We Take Manhattan')
    await vi.waitFor(() => expect(document.querySelector('[role="alert"].torrent-error')).not.toBeNull())
    const alert = document.querySelector('[role="alert"].torrent-error')!
    expect(alert.textContent).toContain(enTorrent['torrent.error.challenge'])
    expect(alert.textContent).not.toContain('Sign in again')
    expect(alert.textContent).not.toContain('Something went wrong')
    expect(alert.querySelector('button')).toBeNull()
    expect(engine.asked.filter((r) => r.op === 'connect')).toHaveLength(0)
  })

  it('keeps an unknown technical message, under a sentence in the reader\'s language', async () => {
    engine.reply.search = () => ({ ok: false, error: 'Cannot read the saved download queue' })
    await open()
    await searchFor('Joe Cocker', 'Sonne')
    await vi.waitFor(() => expect(document.querySelector('.torrent-error')).not.toBeNull())
    expect(document.querySelector('.torrent-error')!.textContent).toBe('Something went wrong: Cannot read the saved download queue')
  })

  it('does not offer to add a song that is already in the downloads', async () => {
    engine.queue = { paused: false, downloads: [job({ state: 'queued' })] }
    engine.reply.search = () => ok({ releases: [{ id: '5859639', title: 'No Ordinary World', size: 1, seeders: 9 }], nextOffset: 50, hasMore: false })
    engine.reply.files = () => ok({ name: 'No Ordinary World', total: 1, files: [{ index: 1582, name: 'First We Take Manhattan.mp3', path: 'x/First We Take Manhattan.mp3', size: 8957887 }] })
    engine.reply.start = () => ok(job())
    await open()
    await searchFor('Joe Cocker', 'First We Take Manhattan')
    await vi.waitFor(() => expect(document.querySelector('.torrent-song-search article')).not.toBeNull())
    const card = document.querySelector('.torrent-song-search article')!
    const add = card.querySelector('button')!
    expect(add.textContent).toBe('In your downloads')
    expect(add.disabled).toBe(true)
  })
})

describe('the switches', () => {
  it('are real toggle buttons that say which one is on', async () => {
    await open()
    const songs = button('Songs')!
    const releases = button('Releases')!
    expect(songs.getAttribute('aria-pressed')).toBe('true')
    expect(releases.getAttribute('aria-pressed')).toBe('false')
    expect(button('MP3')!.getAttribute('aria-pressed')).toBe('false')
    expect(button('All formats')!.getAttribute('aria-pressed')).toBe('true')
    expect(songs.closest('[role="group"]')!.getAttribute('aria-label')).toBe('Search type')
    await act(async () => { releases.click() })
    expect(button('Releases')!.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('input[aria-label="Artist or song title"]')).toBe(document.activeElement)
  })
})

describe('language', () => {
  it('speaks Russian from the title to the buttons, with no English left over', async () => {
    await loadLocale('ru') // the app's own strings (the Close button), as App loads them at launch
    await loadTorrentStrings('ru')
    setLocale('ru')
    engine.queue = { paused: false, downloads: [job({ state: 'downloading', done: 100, speed: 1000 })] }
    await open()
    expect(heading()).toBe(ruTorrent['torrent.dialog.titleSearch'])
    expect(document.querySelector('.torrent-eyebrow')!.textContent).toBe(ruTorrent['torrent.dialog.eyebrow'])
    expect(button(ruTorrent['torrent.dialog.viewDownloads'])).toBeDefined()
    expect(document.querySelector('input[aria-label]')!.getAttribute('aria-label')).toBe(ruTorrent['torrent.song.artistLabel'])
    expect(document.querySelector('button[aria-label]')).not.toBeNull()
    for (const english of ['Find a song', 'Downloads', 'View downloads', 'Find song', 'Songs', 'Releases', 'All formats', 'Sign in']) {
      expect(document.body.textContent, english).not.toContain(english)
    }
    expect(buttons().find((b) => b.getAttribute('aria-label') === ru['library.common.close'])).toBeDefined()
  })
})

describe('the error table the site scripts are pinned to (C8)', () => {
  const source = readFileSync(resolve(__dirname, '../../src/shared/torrent.ts'), 'utf8')

  it('maps the challenge message to the check, and the expired session to signing in again', () => {
    expect(matchTorrentError(RUTRACKER_CHALLENGE_MESSAGE)).toEqual({ key: 'torrent.error.challenge', signIn: false, action: 'check' })
    expect(matchTorrentError(RUTRACKER_EXPIRED_MESSAGE)).toEqual({ key: 'torrent.error.sessionExpired', signIn: true, action: 'signIn' })
    expect(matchTorrentError('RuTracker returned an unfamiliar search page. Try again later.')).toMatchObject({ key: 'torrent.error.unfamiliarPage', signIn: false, action: null })
    expect(matchTorrentError('RuTracker returned a page instead of the torrent file. Try again later.')).toMatchObject({ key: 'torrent.error.unfamiliarPage', action: null })
    expect(matchTorrentError('Something nobody wrote down')).toBeNull()
  })

  it('knows the words of both wait sentinels, so a site browser that gives up shows a sentence, not JSON', () => {
    for (const sentinel of [RUTRACKER_WAIT_LOADING, RUTRACKER_WAIT_CHALLENGE]) {
      const { error } = JSON.parse(sentinel) as { error: string }
      expect(matchTorrentError(error), error).not.toBeNull()
    }
  })

  it('has no entry for a message the scripts no longer raise', () => {
    expect(matchTorrentError('Your RuTracker session may have expired. Sign in again.')).toBeNull()
    expect(matchTorrentError('RuTracker did not return the torrent file. Sign in again or try later.')).toBeNull()
    expect(source).not.toContain('may have expired')
    expect(source).not.toContain('did not return the torrent file')
  })

  it('pins every message the shared scripts raise to a literal that is still in the source', () => {
    const raised = KNOWN_TORRENT_ERRORS.filter((e) => /RuTracker/.test(e.match) && !e.prefix).map((e) => e.match)
    for (const message of raised.filter((m) => !/Could not load RuTracker|redirected to another site\. The request/.test(m)))
      expect(source, message).toContain(message)
    expect(Object.keys(enTorrent)).toEqual(expect.arrayContaining(KNOWN_TORRENT_ERRORS.map((e) => e.key)))
  })
})
