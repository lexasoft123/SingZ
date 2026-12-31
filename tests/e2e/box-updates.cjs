'use strict'
/**
 * Box version updates, end to end, against a fake host updater (platform socket) and a fake audio socket.
 *
 * The fake updater plays the host side of docs/specs/singz-box/... contract level 2: golden snapshots for every
 * update state (tests/fixtures/box-platform), scripted transitions, and a record of every request it receives.
 * No real Drive, no real library, no appliance service. Run after `npm run build`:
 *
 *   node tests/e2e/box-updates.cjs [--only <text>]      (Linux CI: xvfb-run -a node ...)
 */
const watchdog = require('../shared/watchdog.cjs').arm('box-updates', {
  totalMinutes: 25, idleMinutes: 4, onTimeout: () => closeAll()
})
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright-core')
const { scratchProfileEnv } = require('../shared/scratch-profile.cjs')
const { stemProject } = require('./linux/fixtures.cjs')
const { frameVerdict, realGpuRun, summarize } = require('../shared/frame-budget.cjs')

const root = path.resolve(__dirname, '../..')
const fixtures = path.join(root, 'tests/fixtures/box-platform')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'singz-box-updates-'))
fs.chmodSync(scratch, 0o700)
const captureDir = path.join(root, 'build', 'box-updates')
fs.mkdirSync(captureDir, { recursive: true })
const packaged = process.env.E2E_PACKAGED ? path.resolve(process.env.E2E_PACKAGED) : null
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
function check(condition, message) {
  console.log(`${condition ? 'ok' : 'FAIL'} ${message}`)
  results.push([condition, message])
  if (!condition) throw new Error(message)
}
async function until(label, read, accept = Boolean, milliseconds = 15000, interval = 40) {
  const deadline = Date.now() + milliseconds
  let value
  do {
    value = await read()
    if (accept(value)) return value
    await delay(interval)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${label}: ${JSON.stringify(value)}`)
}
const golden = name => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'))

// ---- fake host updater (platform socket) -------------------------------------------------------------------

const POLICY = { install: 'auto', idleMs: 3000, pausedIdleMs: 8000, countdownMs: 5000 }
const PREVIOUS = { version: '0.26.0', keepsState: true }

class FakeUpdater {
  constructor(socketPath) {
    this.socketPath = socketPath
    this.requests = []
    this.level = 2
    this.policy = { ...POLICY }
    this.current = '0.26.1'
    this.update = { state: 'idle', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'none' } }
    this.lease = null
    this.timers = new Set()
    this.checkResult = { state: 'available', version: '0.27.0', lastCheck: { result: 'update' } }
    this.progressEveryMs = 450
    this.finishInstall = true
    this.sockets = new Set()
    this.rootReason = null
    /** Refuse the next N `ready` reports (a host that is not up yet), then accept. */
    this.readyRefusals = []
    /** Refuse the next N `update-postpone` commands with `internal`. */
    this.postponeRefusals = 0
    /** Stretch every answer by this many milliseconds (to race a reply against input). */
    this.answerDelayMs = 0
    /** Answer every request with a body that is no valid snapshot. */
    this.malformed = false
    /** Refuse this many heartbeats (app-not-ready), then accept them again. */
    this.aliveRefusals = 0
  }
  base() {
    const unavailable = this.update.state === 'unavailable'
    return {
      available: true,
      capabilities: { wifi: false, updates: !unavailable, reboot: false, reset: false },
      connectivity: { interfaces: [], internet: 'unknown' },
      network: { state: 'unavailable' },
      update: {
        currentVersion: this.current, channel: 'stable', policy: this.policy, ...this.update,
        // A live busy lease on a staged version is the host's own reason to wait (interface F.4).
        ...(this.update.state === 'staged' && !this.update.deferred && !this.update.blocked && this.leaseLive() ? { deferred: { reason: 'busy' } } : {})
      },
      ...(this.rootReason ? { reason: this.rootReason } : {})
    }
  }
  set(update) { this.update = { ...update } }
  patch(update) { this.update = { ...this.update, ...update } }
  later(ms, fn) {
    const timer = setTimeout(() => { this.timers.delete(timer); fn() }, ms)
    this.timers.add(timer)
  }
  clearTimers() { for (const timer of this.timers) clearTimeout(timer); this.timers.clear() }
  commands(type) { return this.requests.filter(item => item.request.type === 'command' && (!type || item.request.command.type === type)) }
  reports(event) { return this.requests.filter(item => item.request.type === 'report' && (!event || item.request.report.event === event)) }
  snapshots() { return this.requests.filter(item => item.request.type === 'snapshot') }
  /** Snapshot reads that were not the preflight of a command (the app reads before every command). */
  polls() {
    return this.snapshots().filter(item => !this.commands().some(command => command.at >= item.at && command.at - item.at < 400))
  }
  mark() { return this.requests.length }
  since(mark) { return this.requests.slice(mark) }
  failure(code, error) { return { ok: false, contract: 2, code, error, snapshot: this.base() } }
  handle(request) {
    this.requests.push({ at: Date.now(), request })
    if (this.malformed) return { ok: true, contract: 2, snapshot: { available: true, update: 'garbage' } }
    if (this.level === 1) {
      return request.type === 'snapshot' || request.contract === undefined
        ? golden('level1-golden.json') : golden('level1-golden.json')
    }
    if (request.contract !== 2) return golden('level1-golden.json')
    if (request.type === 'snapshot') return { ok: true, contract: 2, snapshot: this.base() }
    if (request.type === 'report') {
      const report = request.report
      if (report.event === 'ready' && this.readyRefusals.length > 0) return this.failure(this.readyRefusals.shift(), 'The updater is not ready for this app yet.')
      if (report.event === 'alive' && this.aliveRefusals > 0) { this.aliveRefusals--; return this.failure('app-not-ready', 'Not ready.') }
      if (report.event === 'busy') this.lease = Date.now() + report.ttlMs
      if (report.event === 'idle') this.lease = null
      return { ok: true, contract: 2, snapshot: this.base() }
    }
    if (request.type === 'command') return this.command(request.command)
    return this.failure('invalid-request', 'Unknown request type.')
  }
  leaseLive() { return this.lease !== null && this.lease > Date.now() }
  command(command) {
    const state = this.update.state
    const ok = () => ({ ok: true, contract: 2, snapshot: this.base() })
    switch (command.type) {
      case 'update-check':
        if (['checking', 'staging', 'installing', 'trial', 'rollback'].includes(state)) return this.failure('invalid-state', 'busy')
        this.patch({ state: 'checking' })
        this.later(900, () => this.set({ ...this.update, ...this.checkResult, lastCheck: { at: Date.now(), result: this.checkResult.lastCheck.result }, previous: PREVIOUS }))
        return ok()
      case 'update-stage': {
        if (state !== 'available') return this.failure('invalid-state', 'not available')
        if (this.update.blocked) return this.failure('failed-version', 'blocked')
        const total = 1468006400
        let done = 0
        this.patch({ state: 'staging', progress: { step: 'download', doneBytes: 0, totalBytes: total } })
        const tick = () => {
          done += total / 6
          if (done >= total) {
            const next = { ...this.update, state: 'staged' }
            delete next.progress
            this.set(next)
            return
          }
          this.patch({ progress: { step: 'download', doneBytes: Math.round(done), totalBytes: total } })
          this.later(this.progressEveryMs, tick)
        }
        this.later(this.progressEveryMs, tick)
        return ok()
      }
      case 'update-install': {
        if (state !== 'staged') return this.failure('invalid-state', 'not staged')
        if (command.source === 'auto' && this.policy.install === 'confirm') return this.failure('policy-confirm', 'confirm')
        if (this.leaseLive()) return this.failure('not-idle', 'A busy lease is live.')
        if (command.source === 'auto' && command.idleMs < this.policy.idleMs) return this.failure('not-idle', 'Not idle long enough.')
        const version = this.update.version
        const steps = ['stop', 'switch', 'start']
        this.patch({ state: 'installing', progress: { step: 'stop' } })
        steps.slice(1).forEach((step, index) => this.later(900 * (index + 1), () => this.patch({ progress: { step } })))
        if (this.finishInstall) {
          this.later(900 * steps.length, () => {
            this.current = version
            this.set({
              state: 'trial', version, previous: { version: '0.26.1', keepsState: true }, progress: { step: 'health' },
              trial: { version, readyBy: Date.now() + 120000, ready: false }
            })
          })
        }
        return ok()
      }
      case 'update-postpone':
        if (this.postponeRefusals > 0) { this.postponeRefusals--; return this.failure('internal', 'The updater could not save that.') }
        this.patch({ deferred: { reason: 'postponed', until: Date.now() + 86400000 } })
        return ok()
      case 'update-retry': {
        const next = { ...this.update }
        delete next.blocked
        this.set(next)
        return ok()
      }
      case 'rollback-ack': {
        if (!this.update.rollback) return this.failure('invalid-state', 'no rollback')
        this.patch({ rollback: { ...this.update.rollback, acknowledged: true } })
        return ok()
      }
      case 'set-install-policy':
        this.policy = { ...this.policy, install: command.policy }
        return ok()
      case 'wifi-start': case 'wifi-cancel': case 'reboot': case 'reset':
        return this.failure('unsupported-command', 'Never supported.')
      default:
        return this.failure('invalid-request', 'Unknown command.')
    }
  }
  async listen() {
    this.server = net.createServer(socket => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => undefined)
      let input = ''
      socket.on('data', chunk => {
        input += chunk
        const newline = input.indexOf('\n')
        if (newline < 0) return
        let answer
        try { answer = this.handle(JSON.parse(input.slice(0, newline))) } catch (error) { answer = { ok: false, error: String(error) } }
        setTimeout(() => socket.end(JSON.stringify(answer) + '\n'), this.answerDelayMs)
      })
    })
    await new Promise(resolve => this.server.listen(this.socketPath, resolve))
    fs.chmodSync(this.socketPath, 0o600)
  }
  async close() {
    this.clearTimers()
    for (const socket of this.sockets) socket.destroy()
    await new Promise(resolve => this.server.close(() => resolve()))
  }
}

// ---- fake audio socket (the Box audio host's framing, version 1) -----------------------------------------------

class FakeAudio {
  constructor(socketPath) {
    this.socketPath = socketPath
    this.calls = []
    this.answering = true
    this.hangOwner = false
    this.epoch = 'fake-epoch-1'
    this.sockets = new Set()
    /** What the host still plays from before the app restarted: no descriptor, so the app cannot restore it. */
    this.retained = null
  }
  playbackStatus() { return this.retained ? { generation: '7', state: this.retained.state, transportState: this.retained.transportState } : null }
  async listen() {
    this.server = net.createServer(socket => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => undefined)
      socket.write(JSON.stringify({ version: 1, type: 'ready', epoch: this.epoch }) + '\n')
      let input = ''
      socket.on('data', chunk => {
        input += chunk
        for (;;) {
          const newline = input.indexOf('\n')
          if (newline < 0) return
          const frame = JSON.parse(input.slice(0, newline))
          input = input.slice(newline + 1)
          this.calls.push({ at: Date.now(), target: frame.target, method: frame.method })
          if (!this.answering && frame.target === 'service' && frame.method === 'reconcile') continue
          if (this.hangOwner && frame.target === 'owner') continue
          const reply = frame.target === 'service' && frame.method === 'reconcile'
            ? { ok: true, value: { epoch: this.epoch, playback: this.playbackStatus() } }
            : frame.target === 'service' && frame.method === 'stopRetained'
              ? (this.retained = { state: 'stopped', transportState: 'stopped' }, { ok: true, value: { epoch: this.epoch, playback: this.playbackStatus() } })
              : { ok: false, error: `fake audio host does not implement ${frame.target}.${frame.method}` }
          socket.write(JSON.stringify({ version: 1, type: 'reply', epoch: this.epoch, id: frame.id, ...reply }) + '\n')
        }
      })
    })
    await new Promise(resolve => this.server.listen(this.socketPath, resolve))
    fs.chmodSync(this.socketPath, 0o600)
  }
  reconciles() { return this.calls.filter(call => call.target === 'service' && call.method === 'reconcile') }
  async close() {
    for (const socket of this.sockets) socket.destroy()
    await new Promise(resolve => this.server.close(() => resolve()))
  }
}

// ---- the app -------------------------------------------------------------------------------------------------

let host = null
let audio = null
let app = null
let page = null
let userData = null
let library = null
let closing = null
let launches = 0

/** Every process below `pid` right now (Electron's GPU, network and utility helpers); only processes this driver started. */
function processTree(pid) {
  try {
    const rows = require('node:child_process').execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
      .split('\n').map(line => line.trim().split(/\s+/).map(Number)).filter(row => row.length === 2 && row.every(Number.isInteger))
    const found = new Set([pid])
    for (let grew = true; grew;) {
      grew = false
      for (const [child, parent] of rows) if (found.has(parent) && !found.has(child)) { found.add(child); grew = true }
    }
    return [...found]
  } catch { return [pid] }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
async function closeApp() {
  const current = app
  app = null
  page = null
  if (!current) return
  const child = current.process()
  const tree = processTree(child.pid)
  await Promise.race([current.close().catch(() => undefined), delay(4000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await delay(500)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  // The helpers (network service, GPU) must be gone too, or they keep this driver's pipes and the next launch's profile busy.
  const deadline = Date.now() + 8000
  while (Date.now() < deadline && tree.some(alive)) await delay(100)
  for (const pid of tree.filter(alive)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
  const leftover = tree.filter(alive)
  if (leftover.length) throw new Error(`Electron processes outlived the app: ${leftover.join(',')}`)
}
function closeAll() {
  if (closing) return closing
  closing = (async () => {
    await closeApp()
    if (host) await host.close().catch(() => undefined)
    if (audio) await audio.close().catch(() => undefined)
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })()
  return closing
}

/**
 * Launches the built Box with a scratch profile. `audioSocket: false` leaves SINGZ_BOX_AUDIO_SOCKET unset (Desktop and
 * unit-test shape); `platformSocket: false` leaves the platform socket unset. `keepProfile` reuses the last profile.
 */
async function launch({ audioSocket = true, platformSocket = true, language = 'en', keepProfile = false, extraEnv = {}, extraArgs = [], settings } = {}) {
  // A variable of the caller's shell must never decide which phone port a scenario sees.
  delete process.env.SINGZ_BOX_PHONE_PORT
  if (!keepProfile) {
    launches += 1
    userData = path.join(scratch, `profile-${launches}`)
    fs.mkdirSync(userData, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(userData, 'box-state.json'), JSON.stringify({
      version: 1, preferences: { setupComplete: true, safeAreaPercent: 0, language }, queue: []
    }), { mode: 0o600 })
  }
  const env = {
    ...process.env,
    ...scratchProfileEnv({ dir: userData, projectsRoot: library, settings }),
    HOME: path.join(scratch, 'home'), XDG_CONFIG_HOME: path.join(scratch, 'config'),
    XDG_DATA_HOME: path.join(scratch, 'data'), XDG_CACHE_HOME: path.join(scratch, 'cache'),
    SINGZ_MODELS_DIR: path.join(scratch, 'models'), SINGZ_PACK_DIR: path.join(scratch, 'pack'),
    SINGZ_NO_SYNC: '1', SINGZ_NO_SYSTEM_ENGINES: '1', SINGZ_MUTE: '1', SINGZ_E2E_HIDDEN: '1',
    SINGZ_BOX_CEC: '0', SINGZ_LANG: language === 'zh-CN' ? 'zh-CN' : language,
    ...(platformSocket ? { SINGZ_BOX_PLATFORM_SOCKET: host.socketPath } : {}),
    ...(audioSocket ? { SINGZ_BOX_AUDIO_SOCKET: typeof audioSocket === 'string' ? audioSocket : audio.socketPath } : {})
  }
  for (const key of ['SINGZ_SURFACE', 'SINGZ_GDRIVE_CONFIG', 'SINGZ_CAPTURE_ADDON', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  Object.assign(env, extraEnv)
  if (!platformSocket) delete env.SINGZ_BOX_PLATFORM_SOCKET
  if (!audioSocket) delete env.SINGZ_BOX_AUDIO_SOCKET
  for (const name of ['home', 'config', 'data', 'cache', 'models', 'pack']) fs.mkdirSync(path.join(scratch, name), { recursive: true, mode: 0o700 })
  app = await _electron.launch(packaged
    ? { executablePath: packaged, args: [...extraArgs], env, timeout: 60000 }
    : { executablePath: require('electron'), args: [path.join(root, 'out/main/index.js'), '--box', ...extraArgs], env, timeout: 60000 })
  if (process.env.BOX_UPDATES_DEBUG) { app.process().stdout.on('data', c => process.stdout.write('[app] ' + c)); app.process().stderr.on('data', c => process.stdout.write('[app!] ' + c)) }
  page = await app.firstWindow()
  page.on('pageerror', error => console.log(`pageerror: ${error.message}`))
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(3840, 2160))
  await page.waitForFunction(() => innerWidth === 3840 && innerHeight === 2160)
  return page
}
async function waitCatalog() {
  await page.waitForSelector('[data-app="singz-box"]', { timeout: 60000 })
  await page.waitForSelector('.box-tv[data-route="catalog"], .box-tv[data-route="home"]', { timeout: 60000 })
}
const key = name => page.keyboard.press(name)
async function openSystem() {
  await page.locator('[data-control="settings"], button:has-text("Settings")').first().click()
  await page.waitForSelector('[data-journey-page="home"]')
  await page.locator('[data-focus="journey-system"]').focus()
  await key('Enter')
  await page.waitForSelector('[data-journey-page="system"]')
}
async function leaveSystem() {
  for (let i = 0; i < 4; i++) {
    if (await page.locator('[data-journey-page]').count() === 0) return
    await key('Escape')
    await delay(150)
  }
}
const systemText = () => page.locator('[data-journey-page="system"]').innerText()
const noticeVisible = () => page.locator('[data-surface="update-notice"]').count().then(count => count > 0)

// ---- scenarios ----------------------------------------------------------------------------------------------

const scenarios = []
const scenario = (name, fn, budgetSeconds = 120) => scenarios.push({ name, fn, budgetSeconds })

function resetHost(update = { state: 'idle', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'none' } }) {
  host.clearTimers()
  host.requests.length = 0 // every scenario starts from an empty record
  host.level = 2
  host.policy = { ...POLICY }
  host.current = '0.26.1'
  host.lease = null
  host.finishInstall = true
  host.rootReason = null
  host.readyRefusals = []
  host.postponeRefusals = 0
  host.answerDelayMs = 0
  host.malformed = false
  host.aliveRefusals = 0
  host.checkResult = { state: 'available', version: '0.27.0', lastCheck: { result: 'update' } }
  host.set(update)
}
const staged = (extra = {}) => ({
  state: 'staged', version: '0.27.0', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'update' }, ...extra
})
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

scenario('2.5 ready is sent once per start, after the first screen and an audio answer', async () => {
  resetHost()
  audio.answering = true
  await launch()
  await waitCatalog()
  const ready = await until('ready report', () => host.reports('ready'), reports => reports.length === 1)
  const report = ready[0].request.report
  check(report.surface === 'catalog' && report.audio === true && UUID.test(report.instance) && typeof report.version === 'string' && report.version.length > 0,
    'ready carries surface catalog, audio true, an instance UUID and the app version')
  check(ready[0].request.contract === 2 && Object.keys(ready[0].request).sort().join() === 'contract,report,type', 'ready is its own request type at contract 2')
  const reconcile = audio.reconciles()[0]
  check(reconcile !== undefined && reconcile.at <= ready[0].at, 'the audio host answered a snapshot request before ready was sent')
  await delay(4500)
  check(host.reports('ready').length === 1, 'ready is not repeated while the app keeps running')
  await page.reload()
  await waitCatalog()
  await delay(3500)
  check(host.reports('ready').length === 1, 'a renderer reload does not send a second ready (once per app start)')
  // Round 9 decision 1: once ready was accepted the app beats in every phase (the updater ignores a beat outside a trial).
  const earlyAlive = host.reports('alive')
  check(earlyAlive.length >= 1 && earlyAlive[0].request.report.seq === 1, 'alive goes out after ready was accepted, in any phase, numbered from 1')
  check(host.reports('busy').length === 0, 'no busy without a session')
  const mark = host.mark()
  await delay(9000)
  check(host.since(mark).filter(item => item.request.type === 'snapshot').length <= 1, 'with no update screen open the snapshot is read every 30 s, not every second')
}, 120)

scenario('2.5 negative control: a renderer held before first paint sends nothing, with the host and audio up', async () => {
  resetHost()
  const before = host.mark()
  // Chromium itself runs no page script: the Box renderer never starts, so it never paints or calls reportReady.
  await launch({ extraArgs: ['--blink-settings=scriptEnabled=false'] })
  await delay(3000)
  check(await page.locator('[data-app="singz-box"]').count() === 0, 'with page scripts disabled the Box screen never painted')
  await delay(6500)
  const traffic = host.since(before)
  check(traffic.some(item => item.request.type === 'snapshot'), 'the app main process is alive and polling the host (so "nothing sent" is not a dead app)')
  check(traffic.filter(item => item.request.type === 'report').length === 0, 'no report of any kind was sent while the renderer never painted')
}, 90)

scenario('ready needs the audio host: absent or silent, nothing is sent; it follows once the host answers', async () => {
  resetHost()
  await launch({ audioSocket: false })
  await waitCatalog()
  await delay(6500)
  check(host.reports().length === 0 && host.snapshots().length >= 1, 'without an audio host the app polls but sends no report (Desktop shape)')
  await closeApp()

  audio.answering = false
  const mark = host.mark()
  const audioMark = audio.calls.length
  await launch()
  await waitCatalog()
  await until('the app asked the silent audio host', () => audio.calls.length - audioMark, count => count >= 1)
  await delay(7500)
  check(host.since(mark).filter(item => item.request.type === 'report').length === 0, 'a silent audio host keeps ready back')
  audio.answering = true
  await until('ready after the audio host answers', () => host.since(mark).filter(item => item.request.type === 'report' && item.request.report.event === 'ready').length, count => count === 1, 20000)
  check(true, 'ready is sent once the audio host answers')
  audio.answering = true
}, 120)

scenario('2.4 A20: invalid image is explained, then check, prepare and progress', async () => {
  resetHost({
    state: 'error', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'error' },
    error: { code: 'archive-hash', at: Date.now(), version: '0.27.0' }
  })
  await launch()
  await waitCatalog()
  await openSystem()
  await page.waitForSelector('[data-update-view="summary"]')
  const text = await systemText()
  check(text.includes('The download is damaged.') && text.includes('Problem'), 'S23 shows the localised staging error and the error state')
  check(text.includes('Current version') && text.includes('0.26.1') && text.includes('0.26.0'), 'S23 names the current and the previous version ("version", not "system")')
  check(!/system|boot/i.test(text.replace('System & updates', '')), 'S23 says version, not system or boot')
  const checkButton = page.getByRole('button', { name: 'Check for a new version' })
  await checkButton.click()
  const checks = await until('update-check recorded', () => host.commands('update-check'), list => list.length === 1)
  check(Object.keys(checks[0].request.command).sort().join() === 'requestId,type', 'update-check is sent with a request id and no other argument')
  await page.getByText('New version available').first().waitFor({ timeout: 8000 })
  check(true, 'after the host finds a version S23 offers it')
  // Staging is held long enough (about 8 s) for three on-screen samples at the one-second poll.
  host.progressEveryMs = 1300
  await page.getByRole('button', { name: 'Prepare the new version' }).click()
  const stage = await until('update-stage recorded', () => host.commands('update-stage'), list => list.length === 1)
  check(stage[0].request.command.version === '0.27.0', 'update-stage names the version on screen')
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 8000 })
  const percents = []
  const deadline = Date.now() + 14000
  while (Date.now() < deadline && !(await page.locator('[data-update-view="summary"]').count())) {
    const now = await page.locator('[role="progressbar"]').first().getAttribute('aria-valuenow').catch(() => null)
    if (now !== null && percents.at(-1) !== Number(now)) percents.push(Number(now))
    await delay(120)
  }
  const regressed = percents.length > 0 && (await systemText().catch(() => '')).includes('New version available') && host.update.state === 'staging'
  check(!regressed, `S24 did not fall back to "New version available" while the host is staging (seen ${percents.join(',')} %)`)
  check(percents.length >= 3 && percents.every((value, index) => index === 0 || value > percents[index - 1]), `S24 shows the download progress increasing (${percents.join(',')} %)`)
  try { await page.waitForSelector('[data-update-view="summary"]', { timeout: 15000 }) } catch (error) {
    // What a run that stalls here needs to be understood: the host's state, the latest requests and what the page shows.
    const recent = host.requests.slice(-14).map(item => `${item.at - host.requests[0].at}ms ${item.request.type}${item.request.report ? ':' + item.request.report.event : ''}${item.request.command ? ':' + item.request.command.type : ''}`)
    console.log(`SUMMARY NEVER APPEARED: host state ${host.update.state}; page: ${(await systemText().catch(() => '?')).slice(0, 200)}; recent requests: ${recent.join(' | ')}`)
    throw error
  }
  check((await systemText()).includes('New version ready'), 'when staging ends S23 shows that the version is ready')
}, 120)

let songMade = false
async function ensureSong() {
  if (songMade) return
  await stemProject(path.join(library, 'Updates Song'), 'Updates Song', 30)
  songMade = true
}
async function startSong() {
  await page.waitForSelector('[data-project-dir]', { timeout: 60000 })
  await page.locator('.box-song-row', { hasText: 'Updates Song' }).click()
  await page.getByRole('button', { name: 'Sing', exact: true }).click()
  await page.waitForSelector('.box-player[data-active-song]', { timeout: 60000 })
}

scenario('2.6 busy is sent when a real song session loads, idle when it unloads', async () => {
  resetHost()
  await ensureSong()
  await launch({ audioSocket: false })
  await waitCatalog()
  const mark = host.mark()
  await startSong()
  const busy = await until('busy report', () => host.since(mark).filter(item => item.request.type === 'report' && item.request.report.event === 'busy'), list => list.length >= 1, 20000)
  const report = busy[0].request.report
  check(report.reason === 'session' && report.ttlMs === 900000 && UUID.test(report.instance), 'busy names the session reason, the 15 min ttl and the instance')
  check(host.leaseLive(), 'the host holds a live lease while the song is loaded')
  check(host.reports('ready').length === 0, 'no ready without an audio host, even with a song session')
  await delay(2500)
  check(host.since(mark).filter(item => item.request.type === 'report' && item.request.report.event === 'busy').length === 1, 'busy is not re-sent within the renewal period')
  await page.reload()
  await waitCatalog()
  await until('idle report', () => host.since(mark).filter(item => item.request.type === 'report' && item.request.report.event === 'idle'), list => list.length === 1, 20000)
  check(!host.leaseLive(), 'unloading the session clears the lease')
}, 150)

/** Reads the host through the app until its own state satisfies the test (a read inside the one-second gate is served from cache). */
async function readUntilAgent(label, accept) {
  return until(label, async () => { await boxCall('platformSnapshot'); return (await boxCall('updateAgentState')).value }, accept, 10000, 300)
}
const activeFocus = () => page.evaluate(() => document.activeElement?.getAttribute('data-focus') ?? document.activeElement?.tagName ?? null)
const readyCount = () => host.reports('ready').length
async function waitNotice(milliseconds = 20000) {
  try {
    await page.waitForSelector('[data-surface="update-notice"]', { timeout: milliseconds })
  } catch (error) {
    // Say what the app and the host thought, so a miss is diagnosable from the log alone.
    const agent = await boxCall('updateAgentState').catch(() => null)
    console.log('NOTICE MISSING: agent', JSON.stringify(agent?.value ?? agent), 'lease', host.leaseLive(),
      'requests', JSON.stringify(host.requests.slice(-12).map(item => [item.request.type, item.request.report?.event ?? item.request.command?.type])))
    throw error
  }
}
const installs = () => host.commands('update-install')
/** The seconds the notice counts down from its own title (the last number in it). */
const noticeSeconds = async () => {
  const title = await page.locator('[data-surface="update-notice"] h2').innerText()
  return Number([...title.matchAll(/\d+/g)].at(-1)?.[0])
}

scenario('2.4 A20: idle install shows the countdown, then progress, then the new version', async () => {
  resetHost(staged())
  await launch()
  await waitCatalog()
  await openSystem()
  const opened = Date.now()
  await until('ready', readyCount, count => count === 1)
  await waitNotice()
  const noticeText = await page.locator('[data-surface="update-notice"]').innerText()
  check(noticeText.includes('0.27.0') && /\d/.test(noticeText), 'the install notice names the version and a countdown')
  const secondsFirst = await noticeSeconds()
  await delay(2200)
  const secondsLater = await noticeSeconds()
  check(Number.isInteger(secondsFirst) && secondsLater < secondsFirst, `the countdown seconds decrease (${secondsFirst} then ${secondsLater})`)
  check(!/system|boot/i.test(noticeText), 'the notice says version, not system or boot')
  check(Date.now() - opened >= POLICY.idleMs - 500, 'the notice waited for the idle time of the policy')
  check(await activeFocus() === 'update-notice-later', 'Later has the focus when the notice opens')
  check(installs().length === 0, 'nothing is installed while the countdown runs')
  const [install] = await until('automatic install', installs, list => list.length === 1, 20000)
  const command = install.request.command
  check(command.source === 'auto' && Number.isInteger(command.idleMs) && command.idleMs >= POLICY.idleMs && command.version === '0.27.0',
    `the automatic install says source auto, version 0.27.0 and the measured idle time (${command.idleMs} ms)`)
  check(await page.locator('[data-surface="update-notice"]').count() === 0, 'the notice closes when the install is sent')
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 10000 })
  const progressText = await page.locator('[data-journey-page="system"]').innerText()
  check(/Installing the new version|Switching version|Stopping the old version|Starting the new version/.test(progressText), 'S24 shows the install progress step')
  check(!(await page.getByRole('button', { name: 'Restart Box' }).count()) && !(await page.getByRole('button', { name: 'Go back to previous version' }).count()), 'S24 offers no restart or rollback while the version is changing')
  await until('trial state on screen', () => page.locator('[data-journey-page="system"]').innerText(), text => text.includes('Checking the new version'), 15000)
  check(true, 'S24 explains that the new version is being checked (trial)')
  check(host.commands('update-install').length === 1, 'exactly one install was sent for this version')
  await closeApp()

  // The Box restarts into the new version: the next start tells the singer once.
  resetHost({ state: 'idle', previous: { version: '0.26.1', keepsState: true }, lastCheck: { at: Date.now(), result: 'none' } })
  host.current = '0.27.0'
  await launch({ keepProfile: true })
  await waitCatalog()
  await page.waitForSelector('[data-surface-note="update-updated"]', { timeout: 20000 })
  check((await page.locator('[data-surface-note="update-updated"]').innerText()).includes('0.27.0'), 'the first start on the new version says "Updated to version 0.27.0"')
  await closeApp()
  await launch({ keepProfile: true })
  await waitCatalog()
  await delay(2500)
  check(await page.locator('[data-surface-note="update-updated"]').count() === 0, 'the line is shown once, not on the next start')
}, 180)

scenario('2.7 notice: Later postpones and resets idle, any other key cancels, Install now installs as the user', async () => {
  resetHost(staged())
  await launch()
  await waitCatalog()
  // The System page is open, so the host is read once a second and a change on the host shows up at once.
  await openSystem()
  await until('ready', readyCount, count => count === 1)
  await waitNotice()
  check(await activeFocus() === 'update-notice-later', 'the notice opens with Later focused')
  await key('Enter')
  const [postpone] = await until('update-postpone', () => host.commands('update-postpone'), list => list.length === 1)
  check(postpone.request.command.version === '0.27.0' && Object.keys(postpone.request.command).sort().join() === 'requestId,type,version', 'Later sends update-postpone for the version on screen')
  await until('notice gone', () => noticeVisible(), visible => !visible, 3000)
  check(installs().length === 0, 'Later installs nothing')
  const afterLater = Date.now()
  // The host now defers (postponed): no notice. Clear the deferral: the notice only returns after a fresh idle period.
  await delay(1500)
  host.patch({ deferred: undefined })
  delete host.update.deferred
  await waitNotice()
  check(Date.now() - afterLater >= POLICY.idleMs - 400, 'after Later, idle time starts again from that key press')

  // Any other key cancels and is consumed.
  const postponesBefore = host.commands('update-postpone').length
  const pressed = Date.now()
  await key('a')
  await until('notice cancelled', () => noticeVisible(), visible => !visible, 3000)
  check(host.commands('update-postpone').length === postponesBefore && installs().length === 0, 'another key cancels the notice without postponing or installing')
  await delay(1500)
  check(!(await noticeVisible()), 'the notice stays away for the idle time after that key')
  await waitNotice()
  check(Date.now() - pressed >= POLICY.idleMs - 400, 'after the cancelling key, idle time starts again')

  // Direction keys move between the two buttons; OK on Install now installs as the user.
  await key('ArrowRight')
  check(await activeFocus() === 'update-notice-install', 'a direction key moves from Later to Install now')
  check(await noticeVisible(), 'moving between the notice buttons does not cancel it')
  await key('ArrowLeft')
  check(await activeFocus() === 'update-notice-later', 'and back')
  await key('ArrowRight')
  await key('Enter')
  const [now] = await until('install now', installs, list => list.length === 1)
  check(now.request.command.source === 'user' && Number.isInteger(now.request.command.idleMs), 'Install now sends source user with the idle time')
  await until('notice gone', () => noticeVisible(), visible => !visible, 3000)
}, 180)

function phoneRequest(base, requestPath, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(requestPath, base)
    const body = options.body === undefined ? null : Buffer.from(JSON.stringify(options.body))
    const headers = { Host: url.host, Connection: 'close' }
    if (body) { headers.Origin = url.origin; headers['Content-Type'] = 'application/json'; headers['Content-Length'] = body.length }
    if (options.nonce) headers['X-SingZ-CSRF'] = options.nonce
    const req = http.request(url, { method: body ? 'POST' : 'GET', headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        if ((res.headers['content-type'] ?? '').includes('application/json')) { try { json = JSON.parse(text) } catch { return reject(new Error('invalid JSON')) } }
        resolve({ status: res.statusCode ?? 0, text, json })
      })
    })
    req.setTimeout(15000, () => req.destroy(new Error('Phone HTTP request timed out')))
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}
const boxCall = (method, ...args) => page.evaluate(({ method, args }) => window.singz.box[method](...args), { method, args })
async function noNoticeFor(milliseconds, label) {
  const deadline = Date.now() + milliseconds
  while (Date.now() < deadline) {
    if (await noticeVisible()) throw new Error(`the notice opened during: ${label}`)
    await delay(150)
  }
}

scenario('2.7 F.1 rows in the real app: input, dialog, pairing, song starting, then idle again', async () => {
  resetHost(staged())
  await ensureSong()
  audio.hangOwner = false
  await launch()
  await waitCatalog()
  await openSystem()
  await until('ready', readyCount, count => count === 1)
  await waitNotice()
  await key('a')
  await until('notice cancelled', () => noticeVisible(), visible => !visible, 3000)

  // Row: input. Keys every second keep the Box busy for longer than the idle time plus the countdown.
  for (let i = 0; i < 10; i++) { await key('ArrowDown'); await delay(1000) }
  check(!(await noticeVisible()) && installs().length === 0, 'F.1 input: with a key every second no notice opens and nothing is installed')
  await waitNotice()
  await key('a')
  await until('notice cancelled', () => noticeVisible(), visible => !visible, 3000)

  // Row: a dialog on screen. The staged version offers Install and its confirmation dialog.
  await page.getByRole('button', { name: 'Install and restart' }).click()
  await page.waitForSelector('[data-surface="journey-confirmation"]')
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 2000, 'a confirmation dialog on screen')
  check(installs().length === 0, 'F.1 dialog: a confirmation dialog on screen holds the notice and the install')
  await page.locator('[data-journey-confirm-cancel]').click()
  await page.waitForSelector('[data-surface="journey-confirmation"]', { state: 'detached' })
  await waitNotice()
  check(true, 'once the dialog is gone and the Box is idle the notice returns')
  await key('a')
  await until('notice cancelled', () => noticeVisible(), visible => !visible, 3000)

  // Row: a phone pairing request waiting for approval.
  const invite = (await boxCall('phoneStart')).value ?? (await boxCall('phoneState')).value
  const state = (await boxCall('phoneState')).value
  const base = state.url ?? invite.url
  const landing = await phoneRequest(base, '/')
  const nonce = /<script nonce="([^"]+)"/.exec(landing.text)?.[1]
  check(Boolean(nonce), 'the phone page is reachable and issues a nonce')
  const paired = await phoneRequest(base, '/api/pair', { nonce, body: { invitation: state.code, name: 'Updates Test Phone' } })
  check(paired.status === 202 && paired.json.status === 'pending', 'a phone asks for approval')
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 2000, 'a pairing request waiting')
  check(installs().length === 0, 'F.1 pairing: a pairing request waiting holds the notice and the install')
  const pending = (await boxCall('phoneState')).value.pending
  await boxCall('phoneDeny', pending[0].id ?? pending[0].requestId)
  await waitNotice()
  check(true, 'after the request is answered the notice returns')
  check(installs().length === 0, 'and still nothing was installed')
}, 240)

scenario('2.7 F.1 row song starting: a session that is loading holds the notice and the install, and S23 shows the deferral', async () => {
  resetHost(staged())
  await ensureSong()
  audio.hangOwner = true
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1)
  await page.waitForSelector('[data-project-dir]', { timeout: 60000 })
  await page.locator('.box-song-row', { hasText: 'Updates Song' }).click()
  await page.getByRole('button', { name: 'Sing', exact: true }).click()
  const busy = await until('busy while the song starts', () => host.reports('busy'), list => list.length >= 1, 30000)
  check(busy[0].request.report.reason === 'session', 'a song that is still starting holds a session lease')
  check(host.leaseLive(), 'the host sees the lease and defers the install')
  const mark = host.mark()
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 3000, 'a song that is starting')
  check(host.since(mark).filter(item => item.request.type === 'command').length === 0, 'F.1 session: no command of any kind was sent while the song was starting')
  // Leaving the loading screen ends the session and releases the lease (checked here), so the S23 deferral line is judged with
  // the host holding a lease of its own: the screen must say why the install waits and must not offer it.
  await key('Escape')
  await until('idle after leaving the loading screen', () => host.reports('idle'), list => list.length >= 1, 15000)
  check(!host.leaseLive(), 'leaving the loading screen releases the lease at once')
  host.policy = { ...POLICY, idleMs: 600000 }
  host.lease = Date.now() + 600000
  await openSystem()
  await until('S23 shows the deferral', systemText, text => text.includes('Waiting: the Box is in use.'), 10000)
  check(true, 'S23 shows the busy deferral the host reports')
  check(installs().length === 0, 'and nothing was installed (a host deferral is shown, the app sends nothing by itself)')
  audio.hangOwner = false
}, 180)

scenario('SINGZ_BOX_PHONE_PORT: the phone address on the TV uses the fixed port, a taken port is a visible failure', async () => {
  resetHost()
  const probe = net.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  await launch({ audioSocket: false, extraEnv: { SINGZ_BOX_PHONE_PORT: String(port) } })
  await waitCatalog()
  const started = await boxCall('phoneStart')
  check(started.ok === true && new URL(started.value.url).port === String(port), `the phone URL uses the configured port ${port}`)
  const lanAddress = new URL(started.value.url).hostname
  await closeApp()
  // The port is now taken by someone else: the phone listener must fail visibly, not move to another port.
  const taken = net.createServer()
  await new Promise(resolve => taken.listen(port, lanAddress, resolve))
  await launch({ audioSocket: false, extraEnv: { SINGZ_BOX_PHONE_PORT: String(port) } })
  await waitCatalog()
  const refused = await boxCall('phoneStart')
  const after = await boxCall('phoneState')
  const urlPort = refused.ok && refused.value?.url ? new URL(refused.value.url).port : null
  check(refused.ok === false || refused.value?.running === false, 'with the port taken the phone listener is unavailable')
  check(urlPort === null && !(after.value?.running), 'there is no silent fallback to another port')
  check(typeof refused.error === 'string' && refused.error.length > 0 && refused.code === 'listen-failed', `the refusal names a reason (${refused.code})`)
  check(after.ok && after.value.running === false && after.value.reason === refused.error, 'the phone state keeps the same reason for the screen')
  // The phone screen on the TV shows that reason (S12).
  await page.locator('[data-control="settings"], button:has-text("Settings")').first().click()
  await page.waitForSelector('[data-journey-page="home"]')
  await page.locator('[data-focus="journey-phones"]').focus()
  await key('Enter')
  await page.waitForSelector('[data-journey-page="phones"]')
  await until('the reason on the phone screen', () => page.locator('[data-journey-page="phones"]').innerText(), text => text.includes(refused.error), 10000)
  check(true, 'the TV phone screen shows why the phone controller is unavailable')
  await leaveSystem()
  await new Promise(resolve => taken.close(resolve))
  await closeApp()
  await launch({ audioSocket: false, extraEnv: { SINGZ_BOX_PHONE_PORT: 'not-a-port' } })
  await waitCatalog()
  const fallback = await boxCall('phoneStart')
  check(fallback.ok === true && new URL(fallback.value.url).port !== 'not-a-port' && Number(new URL(fallback.value.url).port) > 0, 'an invalid value falls back to an ephemeral port')
  await closeApp()
  check(process.env.SINGZ_BOX_PHONE_PORT === undefined, 'the unset scenario really has no SINGZ_BOX_PHONE_PORT')
  await launch({ audioSocket: false })
  await waitCatalog()
  const unset = await boxCall('phoneStart')
  check(unset.ok === true && Number(new URL(unset.value.url).port) > 0 && new URL(unset.value.url).port !== String(port), 'unset keeps today\'s behaviour: an ephemeral port')
}, 150)

/** After a rollback the wire is `staged` + the failed version + the blocked block + the rollback block (interface C.3c). */
const rolledBack = (extra = {}) => ({
  state: 'staged', version: '0.27.0', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'none' },
  blocked: { version: '0.27.0', reason: 'failed-version' },
  rollback: { failedVersion: '0.27.0', restoredVersion: '0.26.1', reason: 'heartbeat-lost', at: Date.now() - 60000, automatic: true, stateRestored: false, acknowledged: false },
  ...extra
})
const trialState = () => ({
  state: 'trial', version: '0.27.0', previous: { version: '0.26.1', keepsState: true }, progress: { step: 'health' },
  trial: { version: '0.27.0', readyBy: Date.now() + 600000, ready: false }
})

/** Moves with directions only, from the page's default focus, and reports every enabled action it reached. */
async function reachableByRemote(scope, label) {
  const wanted = await page.evaluate(selector => [...document.querySelectorAll(`${selector} button:not(:disabled)`)].map(button => button.textContent.trim()), scope)
  check(wanted.length >= 2, `${label}: the page has ${wanted.length} enabled actions`)
  const reached = new Set(), path = []
  const note = async () => { const text = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ''); path.push(text); if (text) reached.add(text) }
  await delay(400)
  await note()
  for (const direction of [...Array(4).fill('ArrowUp'), ...Array(6).fill('ArrowDown'), ...Array(5).fill('ArrowRight'), ...Array(5).fill('ArrowLeft'), ...Array(3).fill('ArrowDown'), ...Array(5).fill('ArrowRight')]) {
    await key(direction)
    await delay(80)
    await note()
  }
  const missing = wanted.filter(text => !reached.has(text))
  if (missing.length) console.log('focus path', JSON.stringify(path), 'wanted', JSON.stringify(wanted))
  check(missing.length === 0, `${label}: directions alone reach every action${missing.length ? ` (missing ${missing.join(', ')})` : ''}`)
}

scenario('2.8 S25: recovery after a rollback, acknowledge, try again, policy switch', async () => {
  resetHost(rolledBack())
  // Try again unblocks the staged version, as the updater does; a long idle time keeps the countdown out of this walk-through.
  host.policy = { ...POLICY, idleMs: 600000 }
  await launch()
  await waitCatalog()
  await key('ArrowDown')
  await page.waitForSelector('[data-update-view="recovery"]', { timeout: 8000 })
  const recovery = await page.locator('[data-update-view="recovery"]').innerText()
  check(recovery.includes('0.27.0') && recovery.includes('0.26.1') && recovery.includes('The new version stopped responding.'), 'S25 names the failed and the restored version and the reason')
  check(recovery.includes('Your songs and sign-in are unchanged.'), 'S25 says that songs and sign-in are unchanged (stateRestored false)')
  check(!/system|boot/i.test(recovery), 'S25 says version, not system or boot')
  await reachableByRemote('[data-journey-page="system"]', 'S25')
  await page.getByRole('button', { name: 'Try again' }).click()
  const [retry] = await until('update-retry', () => host.commands('update-retry'), list => list.length === 1)
  check(retry.request.command.version === '0.27.0', 'Try again sends update-retry for the failed version')
  await page.waitForSelector('[data-update-view="recovery"]')
  await page.getByRole('button', { name: 'Continue' }).click()
  const [ack] = await until('rollback-ack', () => host.commands('rollback-ack'), list => list.length === 1)
  check(ack.request.command.failedVersion === '0.27.0', 'Continue acknowledges the failed version')
  await page.waitForSelector('[data-update-view="summary"]', { timeout: 8000 })
  const switcher = page.locator('[data-update-policy]')
  check(await switcher.getAttribute('data-update-policy') === 'auto', 'S23 shows the install policy (auto)')
  await page.getByRole('button', { name: /confirm|ask me/i }).first().click().catch(async () => { await page.locator('.system-actions button').filter({ hasText: /install/i }).last().click() })
  const [policy] = await until('set-install-policy', () => host.commands('set-install-policy'), list => list.length === 1)
  check(policy.request.command.policy === 'confirm', 'switching the policy sends set-install-policy')
  await until('policy on screen', () => page.locator('[data-update-policy]').getAttribute('data-update-policy'), value => value === 'confirm', 8000)
  check(true, 'S23 shows the new policy')
  await closeApp()
  // Acknowledged: no recovery screen on the next start.
  await launch({ keepProfile: true })
  await waitCatalog()
  await key('ArrowDown')
  await delay(1200)
  check(await page.locator('[data-update-view="recovery"]').count() === 0, 'an acknowledged rollback does not open S25 again')
}, 150)

const buttonCount = name => page.getByRole('button', { name }).count()

scenario('F.3 after a rollback the failed version is never installed by itself: no notice, no update-install; S25 at the next input; Try again sends update-retry', async () => {
  resetHost(rolledBack())
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1)
  check(host.policy.install === 'auto' && host.update.state === 'staged' && host.update.blocked.reason === 'failed-version',
    'the host says policy auto, a staged version, and that version marked as failed')
  // Idle for longer than idleMs + countdownMs (the policy of this driver is the test clock): no input at all.
  const quiet = POLICY.idleMs + POLICY.countdownMs + 8000
  await noNoticeFor(quiet, 'a post-rollback snapshot with policy auto and an idle Box')
  check(installs().length === 0, `no update-install reached the host in ${quiet} ms of idle time`)
  check(host.commands().length === 0, 'the app sent no command of any kind while it was idle')
  check(host.snapshots().length >= quiet / 1000 / 40, 'the host was still being read (the check could have fired)')
  check(await page.locator('[data-update-view="recovery"]').count() === 0, 'S25 waits for the next input instead of opening by itself')
  await key('ArrowDown')
  await page.waitForSelector('[data-update-view="recovery"]', { timeout: 8000 })
  check(true, 'S25 opens at the next input')
  check(await buttonCount('Install and restart') === 0, 'S25 offers no Install for the failed version')
  await leaveSystem()
  await key('ArrowDown')
  await delay(1500)
  check(await page.locator('[data-update-view="recovery"]').count() === 0, 'S25 opens once: the next input does not open it again')
  await openSystem()
  await page.waitForSelector('[data-update-view="recovery"]')
  await page.getByRole('button', { name: 'Try again' }).click()
  const [retry] = await until('update-retry', () => host.commands('update-retry'), list => list.length === 1)
  check(retry.request.command.version === '0.27.0', 'Try again sends update-retry for the failed version')
  check(installs().length === 0, 'still no update-install after Try again (the retry only unblocks the version)')
  await closeApp()

  // Negative control: the same snapshot without the failed-version block is an ordinary staged version and installs.
  resetHost(rolledBack())
  delete host.update.blocked
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1)
  await waitNotice()
  const [install] = await until('automatic install of the unblocked version', installs, list => list.length === 1, 20000)
  check(install.request.command.source === 'auto', 'NC: without the block the automatic install does go out')
}, 150)

scenario('S23: a version that will not be staged (available + blocked) shows the version and why, with no Prepare, Install or countdown', async () => {
  resetHost({
    state: 'available', version: '0.28.0', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'update' },
    blocked: { version: '0.28.0', reason: 'contract-level' }
  })
  await launch()
  await waitCatalog()
  await openSystem()
  await page.waitForSelector('[data-update-blocked="contract-level"]', { timeout: 8000 })
  const text = await systemText()
  check(text.includes('0.28.0') && text.includes('will not be installed') && text.includes('cannot talk to this Box'), 'S23 shows the version and why it will not be installed')
  check(!/system|boot/i.test(text.replace('System & updates', '')), 'S23 says version, not system or boot')
  check(await buttonCount('Prepare the new version') === 0 && await buttonCount('Install and restart') === 0, 'S23 offers neither Prepare nor Install')
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 3000, 'an available version that is blocked')
  check(host.commands().length === 0, 'nothing was sent, no countdown ran')
  // Negative control: the same version without the block can be prepared.
  host.update = { ...host.update }
  delete host.update.blocked
  await until('Prepare appears once the block is gone', () => buttonCount('Prepare the new version'), count => count === 1, 8000)
  check(true, 'NC: without the block S23 offers Prepare')
}, 100)

scenario('S23: unavailable updates with a root reason read well in EN, RU and ZH and offer no update action', async () => {
  const lines = {
    en: { 'not adopted': 'Version updates are not set up on this Box yet.', 'no-keys': 'no update signing keys', 'unsafe-state-dir': 'not safe', other: 'Version updates are unavailable on this Box.' },
    ru: { 'not adopted': 'ещё не настроены', 'no-keys': 'нет ключей подписи', 'unsafe-state-dir': 'небезопасно', other: 'недоступны' },
    'zh-CN': { 'not adopted': '尚未设置', 'no-keys': '没有更新签名密钥', 'unsafe-state-dir': '不安全', other: '无法使用版本更新' }
  }
  for (const language of ['en', 'ru', 'zh-CN']) {
    resetHost({ state: 'unavailable' })
    host.rootReason = 'not adopted'
    await launch({ language })
    await waitCatalog()
    await openSystem()
    for (const reason of ['not adopted', 'no-keys', 'unsafe-state-dir', 'something-else']) {
      host.rootReason = reason
      const expected = lines[language][reason] ?? lines[language].other
      await until(`${language} line for ${reason}`, systemText, text => text.includes(expected), 8000)
      const text = await systemText()
      check(!text.includes(reason), `${language}: the host's own text "${reason}" is not shown`)
    }
    const buttons = await page.evaluate(() => [...document.querySelectorAll('[data-journey-page="system"] button')].map(button => button.textContent.trim()))
    const actions = buttons.filter(name => !/Back|Refresh|Restart|←|Обновить|Перезапустить|Назад|刷新|重启|返回/.test(name))
    check(actions.length === 0, `${language}: S23 offers no update action while unavailable (${JSON.stringify(buttons)})`)
    check(host.commands().length === 0 && host.reports('busy').length === 0, `${language}: nothing but reads and reports was sent`)
    await closeApp()
  }
}, 150)

scenario('S24: the rollback state has no version on the wire: the lock screen shows the previous version', async () => {
  resetHost({ state: 'staged', version: '0.27.0', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'update' }, deferred: { reason: 'postponed', until: Date.now() + 86400000 } })
  await launch()
  await waitCatalog()
  await openSystem()
  // The host starts putting the previous version back: state rollback, a `previous` block and no `version` (C.3c).
  host.set({ state: 'rollback', previous: PREVIOUS, progress: { step: 'restore' } })
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 15000 })
  const text = await systemText()
  check(text.includes('0.26.0') && !text.includes('Not reported'), 'the target is the previous version, never "Not reported"')
  check(text.includes('Restoring'), 'the step of the rollback is named')
  check(text.includes('The version is being changed'), 'the screen is locked while the rollback runs')
  check(await buttonCount('Go back to previous version') === 0 && await buttonCount('Restart Box') === 0, 'no rollback or restart action while it runs')
}, 90)

scenario('2.5 alive: about every 10 s once ready was accepted, in a trial and in every other phase', async () => {
  resetHost(trialState())
  await launch()
  await waitCatalog()
  const alives = await until('first alive', () => host.reports('alive'), list => list.length >= 2, 30000, 200)
  const gap = alives[1].at - alives[0].at
  check(alives[0].request.report.seq === 1 && alives[1].request.report.seq === 2, 'alive is numbered from 1')
  // Round 9: the tick is 9 s (nominally 10 s, see ALIVE_INTERVAL_MS); a few ms of IPC jitter between two beats is allowed below it.
  check(gap >= 8500 && gap <= 11500, `alive repeats about every 9 s (${gap} ms)`)
  check(host.since(0).filter(item => item.request.type === 'snapshot').length >= 5, 'the host is read once a second during a trial')
  resetHost({ state: 'idle', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'none' } })
  // The first answer the host gives after the trial ended is the first non-trial snapshot the app can have seen.
  const [firstNonTrial] = await until('the first request after the trial ended', () => host.since(0), list => list.length >= 1, 8000, 100)
  await delay(14000)
  // Round 9 decision 1: the heartbeat no longer learns that a trial began or ended; the updater ignores a beat outside one.
  const late = host.reports('alive').filter(item => item.at > firstNonTrial.at + 2500)
  check(late.length >= 1, `alive keeps coming after the trial ended (${late.length} more in 14 s)`)
}, 120)


// ---- round 4: the re-review's blockers, in the real app ------------------------------------------------------------

scenario('R4 B2 direction keys without OK keep the prompt but never install; OK on Install now afterwards is a user install', async () => {
  resetHost(staged())
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  await waitNotice()
  const opened = Date.now()
  await key('ArrowRight') // moves to Install now: somebody is at the TV, nobody pressed OK
  check(await activeFocus() === 'update-notice-install', 'a direction key moves to Install now')
  await until('the notice became a prompt', () => page.locator('[data-surface="update-notice"][data-engaged="true"]').count(), count => count === 1, 3000)
  check(true, 'the notice stays and is now a prompt, not a countdown')
  await key('Tab')
  // Reachable while the prompt is still up: judged before anything could have expired it, not after a deliberate wait.
  check(await noticeVisible(), 'the prompt is still on screen after the second key')
  check(await page.locator('[data-focus="update-notice-install"]').count() === 1 && await page.locator('[data-focus="update-notice-later"]').count() === 1,
    'Install now and Later are both reachable on the prompt')
  await delay(Math.max(0, POLICY.countdownMs + 2500 - (Date.now() - opened))) // past the original deadline
  check(installs().length === 0 && host.commands().length === 0, 'no command of any kind was sent through the original deadline')
  // A press inside the notice counts as well.
  if (!(await noticeVisible())) await waitNotice(40000) // a fresh countdown after the prompt ran its course
  await key('ArrowRight')
  await until('prompt', () => page.locator('[data-surface="update-notice"][data-engaged="true"]').count(), count => count === 1, 3000)
  await page.locator('[data-focus="update-notice-install"]').click({ timeout: 3000 })
  const [now] = await until('install now', installs, list => list.length === 1, 8000)
  check(now.request.command.source === 'user', 'OK on Install now after navigating sends source user')
}, 240)

scenario('R4 B3 Later pressed on S23 with a refusing updater still holds the version', async () => {
  resetHost(staged())
  host.postponeRefusals = 50
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  await openSystem()
  await until('Later on S23', () => buttonCount('Later'), count => count === 1, 8000)
  await page.getByRole('button', { name: 'Later', exact: true }).click()
  await until('the postpone reached the host', () => host.commands('update-postpone'), list => list.length >= 1, 8000)
  await key('Escape'); await delay(400)
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 4000, 'a Later the updater refused on S23')
  check(installs().length === 0, 'no automatic install followed the refused S23 Later')
  await page.waitForSelector('[data-surface="update-postpone-error"]', { timeout: 8000 })
  check(true, 'the screen shows the choice was not saved and offers Try again')
}, 180)

scenario('R4 B6 an early accepted ready: installing on the reply, trial on the next poll, first heartbeat inside the window, no S23', async () => {
  resetHost({ state: 'installing', version: '0.27.0', previous: PREVIOUS, progress: { step: 'start' } })
  await launch()
  await waitCatalog()
  const [ready] = await until('ready accepted while installing', () => host.reports('ready'), list => list.length >= 1, 30000)
  const trialAt = Date.now()
  host.set(trialState())
  // Round 9: the beat sent when ready was accepted precedes the trial and is not counted; the first one after it is.
  const [alive] = await until('the first heartbeat after the trial began', () => host.reports('alive').filter(item => item.at >= trialAt), list => list.length >= 1, 20000, 100)
  check(alive.at - ready.at < 20000, `the first counted heartbeat came ${alive.at - ready.at} ms after ready, inside the updater's 20 s window`)
  check(alive.at - trialAt < 10000, `and ${alive.at - trialAt} ms after the trial began (one 9 s tick), without opening S23`)
}, 120)

scenario('R4 B7 one refused heartbeat is retried at once: no gap near the 20 s limit', async () => {
  resetHost(trialState())
  host.aliveRefusals = 0
  await launch()
  await waitCatalog()
  await until('first alive', () => host.reports('alive'), list => list.length >= 1, 30000, 100)
  host.aliveRefusals = 1 // the tick at 10 s is refused
  const watch = Date.now()
  await delay(24000)
  const alives = host.reports('alive').filter(item => item.at >= watch - 11000)
  const times = host.reports('alive').map(item => item.at)
  const refused = times.length // every request is recorded; accepted ones are all but one
  let worst = 0
  const accepted = times.slice()
  // The one refused heartbeat is the first request after aliveRefusals was set; drop it from the accepted list.
  const refusedIndex = times.findIndex(at => at >= watch)
  if (refusedIndex >= 0) accepted.splice(refusedIndex, 1)
  for (let i = 1; i < accepted.length; i++) worst = Math.max(worst, accepted[i] - accepted[i - 1])
  check(alives.length >= 3 && refused >= 4, `heartbeats kept coming (${times.length} requests)`)
  check(worst < 15000, `the worst gap between accepted heartbeats was ${worst} ms (limit 20000)`)
}, 120)

scenario('level 1 host: read-only, no reports, no commands, version still shown', async () => {
  resetHost()
  host.level = 1
  await launch()
  await waitCatalog()
  await openSystem()
  const text = await systemText()
  check(text.includes('0.26.1'), 'the level 1 answer is accepted and the current version is shown')
  for (const name of ['Check for a new version']) {
    const button = page.getByRole('button', { name })
    check(await button.count() === 0 || await button.isDisabled(), `${name} is not available on a level 1 host`)
  }
  await delay(6000)
  check(host.reports().length === 0 && host.commands().length === 0, 'a level 1 host is sent no report and no command')
}, 90)

scenario('2.10 remote only: S23 and the notice are reachable by directions, OK and Back', async () => {
  resetHost({ state: 'available', version: '0.27.0', previous: PREVIOUS, lastCheck: { at: Date.now(), result: 'update' } })
  await launch()
  await waitCatalog()
  await openSystem()
  await reachableByRemote('[data-journey-page="system"]', 'S23 with a new version')
  host.set(staged())
  await until('staged on screen', systemText, text => text.includes('New version ready'), 8000)
  await page.locator('[data-journey-primary]').first().focus()
  await reachableByRemote('[data-journey-page="system"]', 'S23 with a staged version')
  await waitNotice()
  await key('Enter')
  await until('notice closed', noticeVisible, visible => !visible, 3000)
  const focus = await page.evaluate(() => document.activeElement === document.body ? 'BODY' : document.activeElement?.tagName)
  check(focus !== 'BODY', `focus is not lost when the notice closes (${focus})`)
  await key('Escape')
  await page.waitForSelector('[data-journey-page="home"]', { timeout: 3000 })
  check(true, 'Back leaves S23')
}, 150)

scenario('2.11 frame intervals while the snapshot is polled and progress changes', async () => {
  resetHost()
  await launch()
  await waitCatalog()
  const install = () => page.evaluate(() => {
    window.__frames = []
    let last = performance.now()
    const tick = now => { window.__frames.push(now - last); last = now; window.__frameLoop = requestAnimationFrame(tick) }
    window.__frameLoop = requestAnimationFrame(tick)
  })
  const stop = () => page.evaluate(() => { cancelAnimationFrame(window.__frameLoop); const frames = window.__frames.slice(2); window.__frames = []; return frames })
  const summary = summarize
  await install()
  await delay(3000)
  let baseline = summary(await stop())
  let shown = false
  if (baseline.n < 30) {
    // A never-shown window gets no frames on some display servers (Xvfb). Show it without activating, as the capture drivers do.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
    shown = true
    await install()
    await delay(3000)
    baseline = summary(await stop())
  }
  await openSystem()
  host.set({ state: 'staging', version: '0.27.0', previous: PREVIOUS, progress: { step: 'download', doneBytes: 0, totalBytes: 1000 } })
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 8000 })
  await install()
  // What the bar on the glass shows while the frames are measured: the measurement is only worth anything if it moves.
  await page.evaluate(() => {
    window.__bars = []
    window.__barTimer = setInterval(() => {
      const value = document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')
      if (value !== null && value !== undefined) window.__bars.push(Number(value))
    }, 200)
  })
  let done = 0
  const mark = host.mark()
  const ticker = setInterval(() => { done = Math.min(1000, done + 25); host.patch({ progress: { step: 'download', doneBytes: done, totalBytes: 1000 } }) }, 250)
  await delay(10000)
  clearInterval(ticker)
  const bars = await page.evaluate(() => { clearInterval(window.__barTimer); return window.__bars })
  const distinct = [...new Set(bars)]
  check(distinct.length >= 6 && distinct.every((value, index) => index === 0 || value > distinct[index - 1]),
    `the measured window showed several increasing progress values on screen (${distinct.join(',')} %)`)
  const measured = summary(await stop())
  const polls = host.since(mark).filter(item => item.request.type === 'snapshot')
  const gaps = polls.slice(1).map((item, index) => item.at - polls[index].at)
  console.log(`FRAMES ${shown ? 'window shown without activating' : 'hidden window'}: baseline median ${baseline.median.toFixed(2)} ms max ${baseline.max.toFixed(2)} ms (${baseline.n}); polled median ${measured.median.toFixed(2)} ms WORST ${measured.max.toFixed(2)} ms (${measured.n}); polls ${polls.length}, min gap ${Math.min(...gaps)} ms`)
  check(baseline.n > 30 && measured.n > 30, `requestAnimationFrame ran (${shown ? 'window shown without activating' : 'hidden window'})`)
  const verdict = frameVerdict({ baseline, measured, realGpu: realGpuRun() })
  console.log(`FRAME VERDICT ${verdict.mode}: baseline worst ${baseline.max.toFixed(2)} median ${baseline.median.toFixed(2)}; polled worst ${measured.max.toFixed(2)} median ${measured.median.toFixed(2)}`)
  check(verdict.ok, verdict.message)
  check(polls.length >= 7 && Math.min(...gaps) >= 900, 'the host was read once a second, never faster')
}, 120)

scenario('2.9 ZH 4K captures: S23, S24 countdown and progress, S25', async () => {
  resetHost(staged({ deferred: undefined }))
  delete host.update.deferred
  await launch({ language: 'zh-CN' })
  // A never-shown window cannot be captured reliably under Xvfb; show it without activating there (the Mac run stays hidden).
  if (process.platform === 'linux') await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive())
  await waitCatalog()
  await openSystem()
  const cdp = await page.context().newCDPSession(page)
  const shot = async name => { await page.evaluate(() => document.fonts.ready.then(() => null)); await page.screenshot({ path: path.join(captureDir, `zh-${name}.png`), scale: 'css', timeout: 100000 }); console.log(`capture build/box-updates/zh-${name}.png`) }
  await page.waitForSelector('[data-update-view="summary"]')
  const text = await systemText()
  check(/版本/.test(text) && !/系统|基础系统/.test(text.replace('系统和更新', '')), 'ZH S23 says 版本 and not 系统')
  const fonts = async selector => {
    const { root } = await cdp.send('DOM.getDocument')
    const node = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })
    return (await cdp.send('CSS.getPlatformFontsForNode', { nodeId: node.nodeId }).catch(() => ({ fonts: [] }))).fonts.map(font => font.familyName)
  }
  await cdp.send('DOM.enable'); await cdp.send('CSS.enable')
  // The probe reads a node whose own text is Chinese, so the families are the ones that draw CJK glyphs.
  await page.evaluate(() => {
    const node = [...document.querySelectorAll('[data-journey-page="system"] *')].find(item => item.children.length === 0 && /[\u4e00-\u9fff]{2,}/.test(item.textContent ?? ''))
    node?.setAttribute('data-font-probe', 'cjk')
  })
  const families = await fonts('[data-font-probe="cjk"]')
  console.log('ZH fonts', JSON.stringify(families))
  check(families.length > 0, `the ZH text is drawn with a font (${families.join(', ')})`)
  const overflow = () => page.evaluate(() => [...document.querySelectorAll('.journey-hub *, [data-surface="update-notice"] *')].filter(node => { const r = node.getBoundingClientRect(); return r.width > 0 && (r.right > innerWidth || r.bottom > innerHeight) }).length)
  check(await overflow() === 0, 'ZH S23 stays inside the 3840x2160 screen')
  await shot('s23-summary')
  await waitNotice()
  await delay(500)
  check(/版本/.test(await page.locator('[data-surface="update-notice"]').innerText()), 'ZH notice says 版本')
  check(await overflow() === 0, 'ZH notice stays inside the screen')
  await shot('s24-countdown')
  await page.waitForSelector('[data-surface="update-notice"]', { state: 'detached', timeout: 15000 })
  host.clearTimers() // the scripted install from the countdown must not overwrite the states set by hand
  host.set({ state: 'staging', version: '0.27.0', previous: PREVIOUS, progress: { step: 'download', doneBytes: 734003200, totalBytes: 1468006400 } })
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 8000 })
  await until('the download bar at 50 %', () => page.locator('[role="progressbar"]').first().getAttribute('aria-valuenow'), value => Number(value) === 50, 8000, 100)
  check(true, 'the ZH S24 capture is taken with the download bar at 50 %')
  check(await overflow() === 0, 'ZH S24 progress stays inside the screen')
  await shot('s24-progress')
  host.clearTimers()
  host.set(rolledBack())
  await page.waitForSelector('[data-update-view="recovery"]', { timeout: 8000 })
  await delay(600)
  check(await overflow() === 0, 'ZH S25 stays inside the screen')
  const recoveryText = await page.locator('[data-update-view="recovery"]').innerText()
  await shot('s25-recovery')
  check(/版本/.test(recoveryText), 'ZH S25 says 版本')
}, 300)


// ---- round 3: the review's blockers and risks, in the real app ---------------------------------------------------

scenario('B1 a song the audio host still plays after a restart: lease held from the first snapshot, no notice, no install; a stop releases it', async () => {
  resetHost(staged())
  audio.retained = { state: 'running', transportState: 'playing' } // playing in the host, no descriptor to restore
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  const [busy] = await until('busy lease for the retained song', () => host.reports('busy'), list => list.length >= 1, 20000)
  check(busy.request.report.reason === 'session' && host.leaseLive(), 'the lease is held for a song the app did not start itself')
  await page.waitForSelector('[data-surface="retained-playback"]', { timeout: 15000 })
  check(true, 'the retained-playback dialog is on screen')
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 4000, 'a retained song that is playing')
  check(installs().length === 0 && host.commands().length === 0, 'nothing was sent but reads and reports while the host plays')
  check(host.reports('idle').length === 0 && host.leaseLive(), 'the lease was never released while the song played')
  // The song stops in the audio host (the TV's Stop does this): the lease goes and the countdown becomes possible.
  audio.retained = { state: 'stopped', transportState: 'stopped' }
  await until('idle after the stop', () => host.reports('idle'), list => list.length >= 1, 20000)
  check(!host.leaseLive(), 'an explicit stop releases the lease')
  audio.retained = null
  await page.waitForSelector('[data-surface="retained-playback"]', { state: 'detached', timeout: 15000 })
  await waitNotice(40000)
  check(true, 'with nothing held anywhere the countdown opens')
  audio.retained = null
}, 180)

scenario('B1 NC: an audio host that stops answering is "not idle": no notice while it is silent', async () => {
  resetHost(staged())
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  await waitNotice(30000)
  await key('a') // cancel the countdown that already opened with a healthy audio host
  await until('notice cancelled', noticeVisible, visible => !visible, 3000)
  audio.answering = false
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 14000, 'an audio host that does not answer')
  check(installs().length === 0, 'nothing was installed while the audio host was silent')
  audio.answering = true
  await waitNotice(40000)
  check(true, 'once the audio host answers again the countdown opens')
}, 180)

scenario('B2 a key pressed while the final host read is in flight stops the install', async () => {
  resetHost(staged())
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  await waitNotice()
  // Stretch every host answer so the last read before the install is slow enough to race a key against it.
  host.answerDelayMs = 1500
  await until('the countdown ended', noticeVisible, visible => !visible, POLICY.countdownMs + 8000)
  await key('ArrowDown')
  await delay(POLICY.idleMs + 5000)
  host.answerDelayMs = 0
  check(installs().length === 0, 'no update-install reached the host: the key won against the final read')
  check(host.commands().length === 0, 'the app sent no command of any kind')
}, 120)

scenario('B4 a first refused ready does not stop ready for good: it is retried until the updater accepts it', async () => {
  resetHost(staged())
  host.readyRefusals = ['app-not-ready', 'internal']
  await launch()
  await waitCatalog()
  await until('three ready reports', readyCount, count => count >= 3, 40000)
  await delay(5000)
  check(readyCount() === 3, `ready was sent exactly three times: two refusals then one acceptance (${readyCount()})`)
  const gaps = host.reports('ready').slice(1).map((item, index) => item.at - host.reports('ready')[index].at)
  check(gaps[1] > gaps[0], `the pause between attempts grows (${gaps.join(', ')} ms)`)
  // Idle time was long over when the updater accepted, so the countdown started at once and ended while the check above waited.
  await until('the install after the acceptance', installs, list => list.length === 1, 30000)
  check(host.reports('ready').length === 3 && installs()[0].at > host.reports('ready')[2].at, 'the install came only after the accepted ready (readiness is a precondition)')
}, 150)

scenario('R2 a Later the updater refused is not forgotten: error with a retry, no install, delivered on retry', async () => {
  resetHost(staged())
  host.postponeRefusals = 2
  await launch()
  await waitCatalog()
  await until('ready', readyCount, count => count === 1, 30000)
  await waitNotice()
  await key('Enter') // Later
  await until('the first postpone refused', () => host.commands('update-postpone'), list => list.length >= 1, 5000)
  await page.waitForSelector('[data-surface="update-postpone-error"]', { timeout: 8000 })
  const text = await page.locator('[data-surface="update-postpone-error"]').innerText()
  check(text.includes('0.27.0') && !/system|boot/i.test(text), 'the screen says the choice to wait was not saved and names the version')
  await noNoticeFor(POLICY.idleMs + POLICY.countdownMs + 3000, 'a refused Later')
  check(installs().length === 0, 'a refused Later does not let the version install by itself')
  check(await activeFocus() === 'update-postpone-retry', 'the retry action has the focus')
  await key('Enter') // second refusal
  await until('second postpone', () => host.commands('update-postpone'), list => list.length >= 2, 5000)
  await delay(800)
  check(await page.locator('[data-surface="update-postpone-error"]').count() === 1, 'a refused retry keeps the error and the action')
  await key('Enter') // accepted
  await until('third postpone', () => host.commands('update-postpone'), list => list.length >= 3, 5000)
  await page.waitForSelector('[data-surface="update-postpone-error"]', { state: 'detached', timeout: 8000 })
  check(installs().length === 0, 'the delivered postponement clears the error and installs nothing')
}, 150)

scenario('an unreadable postponement file: Try again sends nothing, and the remote reaches Later, which does', async () => {
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 }
  await launch()
  await waitCatalog()
  await closeApp()
  fs.writeFileSync(path.join(userData, 'update-postpone.json'), '{')
  await launch({ keepProfile: true })
  await waitCatalog()
  const notice = page.locator('[data-surface="update-postpone-error"]')
  await notice.waitFor({ timeout: 30000 })
  await delay(1500)
  const trail = [await activeFocus()]
  for (let step = 0; step < 12 && trail[trail.length - 1] !== 'update-postpone-retry'; step++) {
    await key('ArrowDown')
    await delay(150)
    trail.push(await activeFocus())
  }
  check(trail[trail.length - 1] === 'update-postpone-retry', `the remote reaches Try again (${trail.join(' > ')})`)
  await key('Enter')
  await delay(2000)
  check(await notice.count() === 1 && host.commands().length === 0, 'Try again on a broken file: the notice stays and nothing is sent')
  await key('ArrowRight')
  check(await activeFocus() === 'update-postpone-later', 'the remote reaches Later from Try again')
  await key('Enter')
  const [postpone] = await until('update-postpone', () => host.commands('update-postpone'), list => list.length === 1)
  check(postpone.request.command.version === '0.27.0', 'Later is sent for the staged version')
  await until('notice gone', () => notice.count(), count => count === 0, 10000)
  check(true, 'the confirmed Later ends the notice')
}, 180)

scenario('R5 a malformed host answer withdraws what was offered: no stale Install button, no countdown', async () => {
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 } // keep the countdown out of this walk-through
  await launch()
  await waitCatalog()
  await openSystem()
  await until('Install on S23', () => buttonCount('Install and restart'), count => count === 1, 8000)
  host.malformed = true
  await until('the Install button is withdrawn', () => buttonCount('Install and restart'), count => count === 0, 8000)
  const withdrawn = await systemText()
  check(withdrawn.includes('does not understand') && !withdrawn.includes('0.27.0') && !withdrawn.includes('New version ready'), 'the old answer is gone and the screen says the answer was not understood')
  check(installs().length === 0, 'nothing was sent')
  host.malformed = false
  await until('the Install button returns with a valid answer', () => buttonCount('Install and restart'), count => count === 1, 8000)
  check(true, 'a valid answer brings the actions back')
}, 120)

scenario('R7 while the host installs, no key, click or phone command reaches any screen; a non-committed notice dismissal gives focus back', async () => {
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 }
  await ensureSong()
  await launch()
  await waitCatalog()
  await page.waitForSelector('.box-song-row', { timeout: 60000 })
  const row = page.locator('.box-song-row', { hasText: 'Updates Song' })
  await row.focus()
  const route = () => page.locator('.box-tv').getAttribute('data-route')
  check(await route() === 'catalog', 'the catalog is on screen')
  // The host starts installing (as after an install sent from elsewhere or an app restart mid-install): the agent reads it.
  host.set({ state: 'installing', version: '0.27.0', previous: PREVIOUS, progress: { step: 'stop' } })
  await readUntilAgent('the app knows the host is installing', state => state.committed === 'installing')
  await delay(300)
  const opened = () => page.locator('[data-surface="details"]').count()
  let leaked = []
  for (const name of ['Enter', ' ', 'ArrowRight', 'ArrowDown']) {
    await row.focus()
    await key(name)
    await delay(400) // each key alone: a later key must not be able to undo what an earlier one did
    if (await opened() > 0 || await route() !== 'catalog') leaked.push(name)
    if (await opened() > 0) { await key('Escape'); await delay(300) }
  }
  await row.click({ force: true, timeout: 3000 }).catch(() => undefined)
  await delay(500)
  if (await opened() > 0) leaked.push('click')
  check(leaked.length === 0, `keys and a click do nothing on the catalog while the host installs (reached the screen: ${leaked.join(', ') || 'none'})`)
  const lockedPhone = await boxCall('phoneState')
  check(lockedPhone.ok === true, 'the phone service itself still answers (the guard is on what it may do to the screen)')
  // Back to normal: the same input works again.
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 }
  await readUntilAgent('the lock is gone', state => state.committed === null)
  await delay(300)
  await row.focus()
  await key('Enter')
  await page.waitForSelector('[data-surface="details"]', { timeout: 8000 })
  check(true, 'NC: once the host is no longer installing the same Enter opens the details')
  await key('Escape')
  await page.waitForSelector('.box-song-row', { timeout: 8000 })

  // Focus given back after a notice that is not followed by an install (catalog).
  host.policy = { ...POLICY }
  await delay(1100) // past the one-second read gate, so this read reaches the host and the app learns the short policy now
  await boxCall('platformSnapshot')
  await row.focus()
  await waitNotice(30000)
  check(await activeFocus() === 'update-notice-later', 'the notice took the focus')
  await key('a')
  await until('notice closed', noticeVisible, visible => !visible, 3000)
  await delay(300)
  const back = await page.evaluate(() => document.activeElement?.closest('.box-song-row')?.textContent ?? document.activeElement?.tagName)
  check(String(back).includes('Updates Song'), `focus is back on the song row after the notice was dismissed (${String(back).slice(0, 40)})`)

  // The same lock on S23: Back does not leave while the host installs.
  host.policy = { ...POLICY, idleMs: 600000 }
  await openSystem()
  host.set({ state: 'installing', version: '0.27.0', previous: PREVIOUS, progress: { step: 'stop' } })
  await readUntilAgent('the app knows the host is installing (S23)', state => state.committed === 'installing')
  await page.waitForSelector('[data-update-view="progress"]', { timeout: 8000 })
  for (const name of ['Escape', 'Backspace', 'ArrowLeft', 'Enter']) { await key(name); await delay(150) }
  await page.locator('[data-journey-page="system"] [data-journey-back], [data-journey-page="system"] button').first().click({ force: true, timeout: 2000 }).catch(() => undefined)
  await delay(500)
  check(await page.locator('[data-journey-page="system"]').count() === 1, 'S23/S24 stays on screen while the host installs: Back, keys and a click do not leave it')
  check(host.commands().length === 0, 'and nothing was sent')
}, 240)


scenario('a page reloaded while the host installs takes no input, even before main has told it so', async () => {
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 }
  await ensureSong()
  await launch()
  await waitCatalog()
  await page.waitForSelector('.box-song-row', { timeout: 60000 })
  host.set({ state: 'installing', version: '0.27.0', previous: PREVIOUS, progress: { step: 'stop' } })
  await readUntilAgent('the app knows the host is installing', state => state.committed === 'installing')
  // Main keeps its lock across a reload; what the new page is told is held back, so it has nothing but its own doubt.
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    const handlers = ipcMain._invokeHandlers
    const original = handlers.get('box:update-state')
    let open
    const gate = new Promise(resolve => { open = resolve })
    const contents = BrowserWindow.getAllWindows()[0].webContents
    const send = contents.send.bind(contents)
    let held = true
    contents.send = (channel, ...args) => { if (!held || channel !== 'box:update-agent-state') send(channel, ...args) }
    handlers.set('box:update-state', async (...args) => { await gate; return original(...args) })
    globalThis.__releaseState = () => { held = false; open() }
  })
  await page.reload()
  await waitCatalog()
  await page.waitForSelector('.box-song-row', { timeout: 60000 })
  const row = page.locator('.box-song-row', { hasText: 'Updates Song' })
  await row.focus()
  await key('Enter')
  await delay(600)
  check(await page.locator('[data-surface="details"]').count() === 0, 'Enter on the reloaded page opens nothing while main has not been heard')
  await app.evaluate(() => globalThis.__releaseState())
  await delay(1500)
  await row.focus()
  await key('Enter')
  await delay(600)
  check(await page.locator('[data-surface="details"]').count() === 0, 'and nothing once the page knows the host is installing')
  resetHost(staged())
  host.policy = { ...POLICY, idleMs: 600000 }
  await readUntilAgent('the lock is gone', state => state.committed === null)
  await delay(300)
  await row.focus()
  await key('Enter')
  await page.waitForSelector('[data-surface="details"]', { timeout: 8000 })
  check(true, 'NC: once the host is no longer installing the same Enter opens the details')
}, 180)

/**
 * A Drive that signs the app in and then never answers the library listing until released: a sync that is running
 * (phase `syncing`) for exactly as long as the scenario wants. No real Drive is contacted; nothing is uploaded.
 */
async function holdingDrive() {
  const held = []
  const server = http.createServer((req, res) => {
    req.resume()
    if (req.url?.startsWith('/token')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file' }))
      return
    }
    held.push(res) // the Drive API: held until the scenario lets go
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    held,
    config: { clientId: 'unused-desktop', clientSecret: 'unused', tvClientId: 'updates-e2e-tv', tvClientSecret: 'fixture-secret', apiBase: base, authBase: base, uploadBase: base },
    tokens: { access: 'fixture-access', refresh: 'fixture-refresh', expiresAt: Date.now() + 3_600_000, authMode: 'device', clientId: 'updates-e2e-tv' },
    release() { for (const res of held.splice(0)) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"released"}') } },
    async close() { this.release(); server.closeAllConnections?.(); await new Promise(resolve => server.close(() => resolve())) }
  }
}

scenario('B3 a Drive sync that starts during the countdown holds the install, and one that ends after the original deadline does not install at once', async () => {
  resetHost(staged())
  await ensureSong()
  const drive = await holdingDrive()
  try {
    await launch({ audioSocket: true, settings: { gdrive: drive.tokens }, extraEnv: { SINGZ_GDRIVE_CONFIG: JSON.stringify(drive.config) } })
    await waitCatalog()
    await until('ready', readyCount, count => count === 1, 30000)
    await waitNotice()
    // A sync starts now (the notice is open); the Drive does not answer.
    const syncing = page.evaluate(() => window.singz.gdriveSync())
    syncing.catch(() => undefined)
    await until('the scheduler is syncing', () => page.evaluate(async () => (await window.singz.gdriveStatus()).sync?.phase), phase => phase === 'syncing', 10000)
    await until('the countdown closed because a sync runs', noticeVisible, visible => !visible, 4000)
    check(drive.held.length >= 1, 'the sync really is in flight (the Drive request is waiting)')
    // Longer than the original deadline and than another idle + countdown: nothing may install while the sync runs.
    await noNoticeFor(POLICY.countdownMs + POLICY.idleMs + 4000, 'a Drive sync that is running')
    check(installs().length === 0, 'no update-install reached the host while the sync was running, past the original deadline')
    check(host.commands().length === 0, 'the app sent no command of any kind during the sync')
    const releasedAt = Date.now()
    drive.release()
    await waitNotice(30000)
    check(Date.now() - releasedAt >= 0 && installs().length === 0, 'when the sync ends a NEW countdown opens; the old deadline does not install at once')
    const [install] = await until('automatic install after the sync', installs, list => list.length === 1, POLICY.countdownMs + 15000)
    check(install.at - releasedAt >= POLICY.countdownMs - 1000, `the install waited a full new countdown after the sync (${install.at - releasedAt} ms)`)
  } finally { await drive.close() }
}, 240)

scenario('real Box audio host (Linux): ready follows the real host answering a snapshot, and stops with it', async () => {
  if (process.platform !== 'linux') { console.log('SKIP real audio host: the retained Box audio host runs on Linux only; the fake host above covers this machine'); return }
  const { startHost } = require('../shared/box-host-client.cjs')
  resetHost()
  const realDir = path.join(scratch, 'real-host')
  for (const name of ['home', 'config', 'data', 'cache', 'profile', 'models', 'pack', 'host-profile']) fs.mkdirSync(path.join(realDir, name), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(realDir, 'profile', 'settings.json'), JSON.stringify({ projectsRoot: library, language: 'en' }), { mode: 0o600 })
  const socketPath = path.join(realDir, 'audio.sock')
  const env = {
    ...process.env, HOME: path.join(realDir, 'home'), XDG_CONFIG_HOME: path.join(realDir, 'config'),
    XDG_DATA_HOME: path.join(realDir, 'data'), XDG_CACHE_HOME: path.join(realDir, 'cache'),
    SINGZ_USERDATA_DIR: path.join(realDir, 'profile'), SINGZ_MODELS_DIR: path.join(realDir, 'models'), SINGZ_PACK_DIR: path.join(realDir, 'pack'),
    SINGZ_NO_SYNC: '1', SINGZ_NO_SYSTEM_ENGINES: '1', SINGZ_MUTE: '1', SINGZ_E2E_HIDDEN: '1', SINGZ_BOX_CEC: '0', SINGZ_LANG: 'en'
  }
  for (const key of ['SINGZ_SURFACE', 'SINGZ_GDRIVE_CONFIG', 'SINGZ_BOX_PLATFORM_SOCKET', 'SINGZ_CAPTURE_ADDON', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const real = await startHost({ root, scratch: realDir, socketPath, env })
  try {
    await launch({ audioSocket: socketPath })
    await waitCatalog()
    const [ready] = await until('ready from the real audio host', () => host.reports('ready'), list => list.length === 1, 30000)
    check(ready.request.report.audio === true, 'ready reports audio true after the real Box audio host answered a snapshot')
    await closeApp()
  } finally { await real.close() }
  // Negative control: the same socket path with no host behind it sends no ready.
  resetHost()
  await launch({ audioSocket: socketPath })
  await waitCatalog()
  await delay(8000)
  check(host.reports().length === 0, 'with the real host gone the app sends no report')
}, 150)

async function main() {
  for (const name of ['home', 'config', 'data', 'cache', 'models', 'pack', 'library']) fs.mkdirSync(path.join(scratch, name), { recursive: true, mode: 0o700 })
  library = path.join(scratch, 'library')
  host = new FakeUpdater(path.join(scratch, 'platform.sock'))
  audio = new FakeAudio(path.join(scratch, 'audio.sock'))
  await host.listen()
  await audio.listen()
  try {
    for (const item of scenarios) {
      if (only && !only.split('|').some(part => item.name.includes(part))) continue
      console.log(`--- ${item.name}`)
      await watchdog.run(item.name, item.budgetSeconds, () => item.fn())
      await closeApp()
    }
    check(results.length > 0, 'the driver ran at least one check')
    console.log(`PASS box-updates: ${results.length} checks`)
  } finally {
    await closeAll()
  }
}

if (require.main === module) {
  main().then(() => watchdog.disarm(), async error => {
    console.error(error)
    await closeAll()
    process.exitCode = 1
    watchdog.disarm()
  })
}
