import { app, BrowserWindow, ipcMain, session } from 'electron'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, copyFile, stat, rm } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import {
  RUTRACKER_ORIGIN,
  RUTRACKER_GATE_URL,
  RUTRACKER_HELD_SCRIPT,
  RUTRACKER_PAGE_SCRIPT,
  RUTRACKER_SEARCHES_BODY,
  RUTRACKER_FILES_BODY,
  RUTRACKER_VERIFY_BODY,
  ruTrackerSearchURL,
  hasRuTrackerSession,
  validTorrentRequest,
  type TorrentRequest,
  type TorrentConnectPurpose,
  type TorrentConnectData,
  type TorrentSiteState,
  type TorrentSearchesData,
  type TorrentFilesManyData,
  type TorrentFiles,
  type TorrentResult
} from '../shared/torrent'
import { allowFile } from './media'
import { searchTorrentFilenames } from '../shared/torrent-filenames'
import { log } from './log'
import {
  ask,
  assembleFiles,
  bounded,
  pageScripts,
  sheetShouldClose,
  sheetResultState,
  navigationStartListener,
  siteScripts,
  sheetStartup,
  navigationFailListener,
  verifyRoute,
  type SitePage
} from './torrent-site-wait'

interface Addon {
  sourceStamp: string
  request(root: string, op: string, release: string, index: number, bytes?: Buffer): Promise<string>
  shutdown(root: string): void
}
let addon: Addon | null = null
let siteWindow: BrowserWindow | null = null
let serial: Promise<unknown> = Promise.resolve()
const require = createRequire(import.meta.url)
const partition = 'persist:singz-rutracker'
/** A sign-in or check sheet with no new page for this long is closed as unfinished. */
const SHEET_IDLE_MS = 5 * 60 * 1000
/** No sheet stays open longer than this, even on a page that keeps reloading itself. */
const SHEET_MAX_MS = 30 * 60 * 1000
function root(): string {
  return join(app.getPath('userData'), 'torrent-downloads')
}
function native(): Addon {
  if (addon) return addon
  const path = app.isPackaged
    ? join(process.resourcesPath, 'engines', 'singz-torrent.node')
    : join(
        app.getAppPath(),
        'vendor',
        'torrent',
        process.platform + '-' + process.arch,
        'singz-torrent.node'
      )
  if (!existsSync(path))
    throw new Error(
      'Torrent engine is not installed. Build it with scripts/vendor-torrent.py and scripts/build-torrent-addon.cjs.'
    )
  const candidate = require(path) as Addon
  if (!app.isPackaged) {
    const expected = createHash('sha256')
      .update(readFileSync(join(app.getAppPath(), 'native/torrent/torrent_engine.cpp')))
      .digest('hex')
    if (candidate.sourceStamp !== expected)
      throw new Error(
        'The torrent addon is stale. Rebuild it with scripts/build-torrent-addon.cjs.'
      )
  }
  addon = candidate
  return candidate
}
function trusted(url: string): boolean {
  try {
    const u = new URL(url)
    return u.origin === RUTRACKER_ORIGIN
  } catch {
    return false
  }
}
function createSite(visible = false, parent?: BrowserWindow): BrowserWindow {
  const win = new BrowserWindow({
    width: 900,
    height: 740,
    show: visible,
    autoHideMenuBar: true,
    title: 'Sign in to RuTracker',
    ...(parent ? { parent, modal: true } : {}),
    webPreferences: {
      partition,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, url) => {
    if (!trusted(url)) event.preventDefault()
  })
  win.webContents.on('will-redirect', (event, url) => {
    if (!trusted(url)) event.preventDefault()
  })
  return win
}
function driver(win: BrowserWindow): SitePage {
  const wc = win.webContents
  return {
    ...pageScripts(wc),
    navigate: (url) => {
      if (win.isDestroyed()) throw new Error('Site window closed')
      void win.loadURL(url).catch(() => {})
    },
    stop: () => {
      if (!wc.isDestroyed()) wc.stop()
    },
    onFail: (cb) => {
      const listener = navigationFailListener(cb)
      wc.on('did-fail-load', listener)
      return () => {
        wc.removeListener('did-fail-load', listener)
      }
    },
    onCommit: (cb) => {
      wc.on('dom-ready', cb)
      return () => {
        wc.removeListener('dom-ready', cb)
      }
    },
    onNavigationStart: (cb) => {
      const listener = navigationStartListener(cb)
      wc.on('did-start-navigation', listener)
      return () => {
        wc.removeListener('did-start-navigation', listener)
      }
    }
  }
}
function site(): BrowserWindow {
  if (!siteWindow || siteWindow.isDestroyed()) siteWindow = createSite()
  return siteWindow
}
async function siteAsk(
  body: string,
  args: Record<string, unknown>,
  quiet = false,
  anchorAnswer = false
): Promise<TorrentResult> {
  const win = site()
  const selected = siteScripts(anchorAnswer)
  const result = await ask(
    driver(win),
    selected.url,
    RUTRACKER_HELD_SCRIPT,
    selected.anchor,
    body,
    args,
    quiet,
    anchorAnswer
  )
  return JSON.parse(result) as TorrentResult
}
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = serial.then(work, work)
  serial = next.catch(() => {})
  return next
}
async function connect(
  parent?: BrowserWindow,
  purpose: TorrentConnectPurpose = 'signIn',
  title?: string
): Promise<TorrentConnectData> {
  // Reuse the hidden page for a check so the challenge remains visible.
  const win = purpose === 'check' ? site() : createSite(false, parent)
  const wc = win.webContents
  if (!win.isDestroyed()) {
    if (title) win.setTitle(title.slice(0, 80))
    win.show()
  }
  return new Promise((resolve) => {
    let done = false
    let state: TorrentSiteState = 'unknown'
    let passed = false
    let committed = false
    let evaluating = false
    let timer: ReturnType<typeof setInterval>
    const finish = (): void => {
      if (done) return
      done = true
      clearInterval(timer)
      clearTimeout(deadline)
      clearTimeout(ceiling)
      try {
        wc.removeListener('dom-ready', onReady)
        wc.removeListener('did-fail-load', onFail)
        if (!win.isDestroyed()) {
          win.removeListener('closed', finish)
          if (win === siteWindow) win.hide()
          else win.close()
        }
      } catch {
        /* window may already be destroyed */
      } finally {
        const resultState = sheetResultState(purpose, state, passed) as TorrentSiteState
        resolve({ connected: resultState === 'signed-in', state: resultState, blocked: [] })
      }
    }
    const poll = async (): Promise<void> => {
      if (!committed || done || evaluating || win.isDestroyed()) return
      evaluating = true
      try {
        const page = JSON.parse(
          await bounded(pageScripts(wc).evaluate(RUTRACKER_PAGE_SCRIPT), 3000)
        ) as {
          state: TorrentSiteState
          passed?: boolean
          marks?: { stale?: boolean; loading?: boolean }
        }
        if (page.marks?.stale) return
        state = page.state
        passed = page.passed === true
        if (!page.marks?.loading && sheetShouldClose(purpose, state, passed)) finish()
      } catch {
        /* navigation in progress */
      } finally {
        evaluating = false
      }
    }
    const onReady = (): void => {
      committed = true
      arm()
      void poll()
    }
    const onFail = navigationFailListener(() => {
      state = 'unknown'
      passed = false
      finish()
    })
    // Closes a sheet nobody is using: five minutes with no new page. The clock
    // restarts on every page rather than counting from when the sheet opened, so
    // a slow password or check is timed per page; the ceiling still ends a page
    // that keeps reloading itself, which would otherwise hold the serial slot.
    let deadline: ReturnType<typeof setTimeout> | undefined
    const ceiling = setTimeout(() => {
      state = 'unknown'
      passed = false
      finish()
    }, SHEET_MAX_MS)
    const arm = (): void => {
      clearTimeout(deadline)
      deadline = setTimeout(() => {
        state = 'unknown'
        passed = false
        finish()
      }, SHEET_IDLE_MS)
    }
    arm()
    if (!win.isDestroyed()) win.on('closed', finish)
    wc.on('dom-ready', onReady)
    wc.on('did-fail-load', onFail)
    timer = setInterval(() => {
      void poll()
    }, 500)
    void (async () => {
      let page: { state: string; marks?: { stale?: boolean } } | undefined
      if (purpose === 'check') {
        try {
          page = JSON.parse(
            await bounded(pageScripts(wc).evaluate(RUTRACKER_PAGE_SCRIPT), 3000)
          ) as { state: string; marks?: { stale?: boolean } }
        } catch {
          /* blank page */
        }
      }
      const { target, committed: keep } = sheetStartup(
        purpose,
        page,
        RUTRACKER_GATE_URL,
        RUTRACKER_ORIGIN + '/forum/login.php'
      )
      committed = keep
      if (!target) {
        void poll()
        return
      }
      committed = false
      try {
        await bounded(pageScripts(wc).stamp(), 3000)
      } catch {
        /* blank page */
      }
      if (!win.isDestroyed() && !done) void win.loadURL(target).catch(() => {})
    })().catch(() => {
      state = 'unknown'
      passed = false
      finish()
    })
  })
}

type FileBodyResult = { topic: string; b64?: string; error?: string }
async function inspectMany(releases: string[]): Promise<TorrentResult<TorrentFilesManyData>> {
  const response = await siteAsk(RUTRACKER_FILES_BODY, { topics: releases })
  if (!response.ok) return response
  const items = (response.data as { results: FileBodyResult[] }).results
  const results = await assembleFiles(
    items,
    async (topic, bytes) =>
      JSON.parse(
        await native().request(root(), 'inspect', topic, -1, Buffer.from(bytes))
      ) as TorrentResult<TorrentFiles>
  )
  return { ok: true, data: { results } }
}

async function request(input: TorrentRequest, parent?: BrowserWindow): Promise<TorrentResult> {
  try {
    if (input.op === 'search' && input.mode === 'filename')
      return {
        ok: true,
        data: await searchTorrentFilenames(input.query, input.offset)
      }
    if (input.op === 'connect')
      return {
        ok: true,
        data: await enqueue(() => connect(parent, input.purpose, input.title))
      }
    if (input.op === 'account') {
      const cookies = await session
        .fromPartition(partition)
        .cookies.get({ url: RUTRACKER_ORIGIN + '/forum/' })
      return {
        ok: true,
        data: {
          connected: hasRuTrackerSession(cookies)
        }
      }
    }
    if (input.op === 'logout') {
      await enqueue(async () => {
        if (siteWindow && !siteWindow.isDestroyed()) siteWindow.close()
        siteWindow = null
        await session
          .fromPartition(partition)
          .clearStorageData({ storages: ['cookies', 'localstorage'] })
      })
      return { ok: true, data: { connected: false } }
    }
    if (input.op === 'verify') {
      const work = (): Promise<TorrentResult> =>
        siteAsk(RUTRACKER_VERIFY_BODY, {}, input.quiet, true)
      return verifyRoute(input.quiet, work, enqueue)
    }
    if (input.op === 'search' || input.op === 'searches') {
      const queries = input.op === 'search' ? [input] : input.queries
      const result = await enqueue(() =>
        siteAsk(RUTRACKER_SEARCHES_BODY, {
          urls: queries.map((q) => ruTrackerSearchURL(q.query, q.offset))
        })
      )
      if (!result.ok || input.op === 'searches') return result
      return (result.data as TorrentSearchesData).results[0]
    }
    if (input.op === 'files' || input.op === 'filesMany') {
      const result = await enqueue(() =>
        inspectMany(input.op === 'files' ? [input.release] : input.releases)
      )
      if (!result.ok || input.op === 'filesMany') return result
      const item = result.data.results[0]
      return item.ok ? { ok: true, data: item.data } : { ok: false, error: item.error }
    }
    const op = input.op
    const release = 'release' in input ? (input.release ?? '') : ''
    const index = 'index' in input ? (input.index ?? -1) : -1
    const result = JSON.parse(await native().request(root(), op, release, index)) as TorrentResult
    if (result.ok && input.op === 'consume') {
      const file = result.data as { path: string; name: string; size: number }
      const directory = join(app.getPath('userData'), 'torrent-imports', randomUUID())
      try {
        await mkdir(directory, { recursive: true })
        const path = join(directory, file.name)
        await copyFile(file.path, path)
        if ((await stat(path)).size !== file.size) throw new Error('Import copy is incomplete')
        allowFile(path)
        return { ok: true, data: { ...file, path } }
      } catch (error) {
        await rm(directory, { recursive: true, force: true })
        throw error
      }
    }
    if (['start', 'pause', 'resume', 'cancel', 'consume'].includes(input.op))
      log(
        'torrent',
        input.op + (result.ok ? ' completed' : ' failed'),
        result.ok ? 'info' : 'error'
      )
    return result
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Torrent operation failed'
    }
  }
}
export function registerTorrent(): void {
  // Copies abandoned by a quit/crash are disposable: verified originals live
  // independently in the persistent download collection until explicit removal.
  try {
    rmSync(join(app.getPath('userData'), 'torrent-imports'), {
      recursive: true,
      force: true
    })
  } catch {
    log('torrent', 'Could not clear old import copies', 'warn')
  }
  // Cancel browser-triggered downloads. Metadata is fetched explicitly above;
  // all song payloads belong to the C++ job, never Electron's Downloads folder.
  const siteSession = session.fromPartition(partition)
  siteSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  siteSession.setPermissionCheckHandler(() => false)
  siteSession.setDevicePermissionHandler(() => false)
  siteSession.on('will-download', (event) => event.preventDefault())
  ipcMain.handle('torrent:request', (event, input: unknown) => {
    if (!validTorrentRequest(input)) return { ok: false, error: 'Invalid torrent request' }
    return request(input, BrowserWindow.fromWebContents(event.sender) ?? undefined)
  })
}
export function shutdownTorrent(): void {
  if (siteWindow && !siteWindow.isDestroyed()) siteWindow.close()
  addon?.shutdown(root())
  try {
    rmSync(join(app.getPath('userData'), 'torrent-imports'), {
      recursive: true,
      force: true
    })
  } catch {
    log('torrent', 'Could not clear import copies on quit', 'warn')
  }
}
