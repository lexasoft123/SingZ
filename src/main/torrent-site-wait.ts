export const UNREACHABLE = JSON.stringify({
  ok: false,
  error: 'Could not reach RuTracker. Check your connection and try again.'
})
export {
  RUTRACKER_WAIT_LOADING as WAIT_LOADING,
  RUTRACKER_WAIT_CHALLENGE as WAIT_CHALLENGE
} from '../shared/torrent'
import {
  RUTRACKER_WAIT_CHALLENGE as WAIT_CHALLENGE,
  RUTRACKER_GATE_URL,
  RUTRACKER_GATE_SCRIPT,
  RUTRACKER_ANCHOR_SCRIPT
} from '../shared/torrent'

export async function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Page evaluation timed out')), ms)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function pageScripts(contents: {
  getURL(): string
  executeJavaScript(script: string): Promise<unknown>
}): {
  stamp(): Promise<void>
  evaluate(script: string): Promise<string>
  runAsync(body: string, args: Record<string, unknown>): Promise<string>
} {
  const evaluate = async (script: string): Promise<string> => {
    if (!contents.getURL()) throw new Error('Page has not loaded')
    return String(await contents.executeJavaScript(script))
  }
  return {
    stamp: async () => {
      if (contents.getURL()) await contents.executeJavaScript('window.__szStale=1')
    },
    evaluate,
    runAsync: (body, args) =>
      evaluate(
        `(async()=>{${Object.entries(args)
          .map(([key, value]) => `const ${key}=${JSON.stringify(value)};`)
          .join('')}${body}})()`
      )
  }
}

export interface SitePage {
  stamp(): Promise<void>
  navigate(url: string): void
  evaluate(script: string): Promise<string>
  runAsync(body: string, args: Record<string, unknown>): Promise<string>
  onCommit(cb: () => void): () => void
  onNavigationStart(cb: () => void): () => void
  onFail(cb: () => void): () => void
  stop(): void
}

export function next(
  result: string | undefined,
  now: number,
  challengeSince: number | undefined,
  navigationStartedSince: boolean,
  deadline: number
): { finish: string } | { poll: true } {
  if (result && !result.startsWith('{"ok":false,"wait":')) return { finish: result }
  if (now >= deadline) return { finish: result || UNREACHABLE }
  if (
    result === WAIT_CHALLENGE &&
    challengeSince !== undefined &&
    !navigationStartedSince &&
    now - challengeSince >= 15000
  )
    return { finish: result }
  return { poll: true }
}

export async function load(page: SitePage, url: string, script: string): Promise<string> {
  await bounded(page.stamp(), 3000).catch(() => {})
  return new Promise((resolve) => {
    const deadline = Date.now() + 75000
    let last: string | undefined, challengeSince: number | undefined
    let startedSince = false,
      committed = false,
      evaluating = false,
      done = false
    let timer: ReturnType<typeof setTimeout>
    let deadlineTimer: ReturnType<typeof setTimeout>
    const finish = (value: string, stop = false): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(deadlineTimer)
      offCommit()
      offStart()
      offFail()
      if (stop) {
        try {
          page.stop()
        } catch {
          /* already destroyed */
        }
      }
      resolve(value)
    }
    const tick = async (): Promise<void> => {
      if (done || evaluating) return
      clearTimeout(timer)
      if (committed && !evaluating) {
        evaluating = true
        try {
          const value = await bounded(page.evaluate(script), 10000)
          if (done) return
          last = value
          if (value === WAIT_CHALLENGE && challengeSince === undefined) challengeSince = Date.now()
        } catch {
          /* document may be navigating */
        } finally {
          evaluating = false
        }
      }
      const decision = next(last, Date.now(), challengeSince, startedSince, deadline)
      if ('finish' in decision)
        return finish(
          decision.finish,
          decision.finish.startsWith('{"ok":false,"wait":') || decision.finish === UNREACHABLE
        )
      timer = setTimeout(() => {
        void tick()
      }, 400)
    }
    const offCommit = page.onCommit(() => {
      committed = true
      void tick()
    })
    const offStart = page.onNavigationStart(() => {
      if (challengeSince !== undefined) startedSince = true
      committed = false
    })
    const offFail = page.onFail(() => {
      if (!committed) finish(UNREACHABLE, true)
    })
    deadlineTimer = setTimeout(() => finish(last || UNREACHABLE, true), 75000)
    try {
      page.navigate(url)
    } catch {
      finish(UNREACHABLE, true)
      return
    }
    timer = setTimeout(() => {
      void tick()
    }, 400)
  })
}

export async function ask(
  page: SitePage,
  gateURL: string,
  held: string,
  anchor: string,
  body: string,
  args: Record<string, unknown>,
  quiet = false,
  anchorAnswer = false
): Promise<string> {
  let isHeld = false
  try {
    isHeld = (await bounded(page.evaluate(held), 3000)) === 'ok'
  } catch {
    /* no page */
  }
  if (!isHeld && quiet)
    return JSON.stringify({
      ok: true,
      data: { connected: false, state: 'unknown' }
    })
  if (!isHeld && anchorAnswer) return load(page, gateURL, anchor)
  let navigated = false
  const ensure = async (): Promise<string | undefined> => {
    navigated = true
    const result = await load(page, gateURL, anchor)
    try {
      const parsed = JSON.parse(result) as {
        ok?: boolean
        data?: { state?: string }
      }
      if (parsed.ok && (parsed.data?.state === 'signed-in' || parsed.data?.state === 'unknown'))
        return undefined
    } catch {
      /* return failed result */
    }
    return result
  }
  if (!isHeld) {
    const failure = await ensure()
    if (failure) return failure
  }
  const run = async (): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        page.runAsync(body, args),
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve(UNREACHABLE), 100000)
        })
      ])
    } catch {
      return UNREACHABLE
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  let result = await run()
  if (result === WAIT_CHALLENGE && !navigated && !quiet) {
    if (anchorAnswer) return load(page, gateURL, anchor)
    const failure = await ensure()
    if (failure) return failure
    result = await run()
  }
  return result
}

export function navigationStartListener(
  cb: () => void
): (details: { isMainFrame: boolean; isSameDocument: boolean }) => void {
  return (details) => {
    if (details.isMainFrame && !details.isSameDocument) cb()
  }
}

export function siteScripts(anchorAnswer: boolean): { url: string; anchor: string } {
  return {
    url: RUTRACKER_GATE_URL,
    anchor: anchorAnswer ? RUTRACKER_ANCHOR_SCRIPT : RUTRACKER_GATE_SCRIPT
  }
}
export function verifyRoute<T>(
  quiet: boolean | undefined,
  work: () => Promise<T>,
  enqueue: (work: () => Promise<T>) => Promise<T>
): Promise<T> {
  return quiet ? work() : enqueue(work)
}
export function sheetKeep(
  page: { state: string; marks?: { stale?: boolean } } | undefined
): boolean {
  return page?.state === 'challenge' && !page.marks?.stale
}

export function navigationFailListener(
  cb: () => void
): (event: unknown, code: number, description: string, url: string, main: boolean) => void {
  return (_event, code, _description, _url, main) => {
    if (main && code !== -3) cb()
  }
}
export function sheetStartup(
  purpose: 'check' | 'signIn',
  page: { state: string; marks?: { stale?: boolean } } | undefined,
  gate: string,
  login: string
): { committed: boolean; target: string | undefined } {
  const keep = purpose === 'check' && sheetKeep(page)
  return { committed: keep, target: sheetStartURL(purpose, keep, gate, login) }
}

export function sheetStartURL(
  purpose: 'check' | 'signIn',
  challengeHeld: boolean,
  gateURL: string,
  loginURL: string
): string | undefined {
  return purpose === 'signIn' ? loginURL : challengeHeld ? undefined : gateURL
}

export function sheetShouldClose(
  purpose: 'check' | 'signIn',
  state: string,
  passed: boolean
): boolean {
  return purpose === 'check' ? passed : state === 'signed-in'
}

export function sheetResultState(
  purpose: 'check' | 'signIn',
  state: string,
  passed: boolean
): string {
  return purpose === 'check' && state === 'signed-in' && !passed ? 'unknown' : state
}

export async function assembleFiles<T>(
  items: Array<{ topic: string; b64?: string; error?: string }>,
  inspect: (
    topic: string,
    bytes: Uint8Array
  ) => Promise<{ ok: true; data: T } | { ok: false; error: string }>
): Promise<Array<{ release: string } & ({ ok: true; data: T } | { ok: false; error: string })>> {
  return Promise.all(
    items.map(async (item) => {
      try {
        if (item.error) return { release: item.topic, ok: false as const, error: item.error }
        if (!item.b64 || item.b64.length > 24 * 1024 * 1024)
          throw new Error('Invalid torrent metadata.')
        const bytes = Buffer.from(item.b64, 'base64')
        if (bytes.length > 16 * 1024 * 1024 || bytes[0] !== 100)
          throw new Error('Invalid torrent metadata.')
        return { release: item.topic, ...(await inspect(item.topic, bytes)) }
      } catch (error) {
        return {
          release: item.topic,
          ok: false as const,
          error: error instanceof Error ? error.message : 'Invalid torrent metadata.'
        }
      }
    })
  )
}
