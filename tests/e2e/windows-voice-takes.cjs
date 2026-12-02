'use strict'
// Run in a logged-in Windows desktop session after npm run build and capture:verify.
// TAKES=22 TAKE_SEC=2.5 E2E_TAKE_GAP_MS=300 (or 3000 for a slower control).
// Optional E2E_INPUT_MATCH, E2E_OUTPUT_UID, E2E_ARM_INPUT=1, E2E_TRACE_TAKE_FS=1.
// E2E_EVIDENCE_DIR receives private app logs and sidecars, never microphone PCM.
const watchdog = require('../shared/watchdog.cjs').arm('windows-voice-takes')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { _electron } = require('playwright-core')
const { createProject } = require('../shared/box-retained-fixture.cjs')
const { scratchProfileEnv } = require('../shared/scratch-profile.cjs')
const { killChildren } = require('../shared/kill-children.cjs')
const { quietLaunch } = require('./mac/quiet-launch.cjs')
const { selectNativeOutputBeforeOpen } = require('./mac/native-output.cjs')
const { clickLibrarySong, assertOpenedProject } = require('./mac/library-song.cjs')

if (process.platform !== 'win32') {
  console.log('SKIP windows-voice-takes: requires Windows WASAPI hardware')
  process.exit(0)
}
const root = path.resolve(__dirname, '../..')
const count = Number(process.env.TAKES || 22)
const seconds = Number(process.env.TAKE_SEC || 2.5)
const gap = Number(process.env.E2E_TAKE_GAP_MS || 300)
assert.ok(Number.isInteger(count) && count > 0 && count <= 1000, 'TAKES must be 1..1000')
assert.ok(Number.isFinite(seconds) && seconds > 0 && seconds <= 60, 'TAKE_SEC must be 0..60')
assert.ok(Number.isFinite(gap) && gap >= 0 && gap <= 60000, 'gap must be 0..60000 ms')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const evidence = process.env.E2E_EVIDENCE_DIR
  ? path.resolve(process.env.E2E_EVIDENCE_DIR)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'singz-voice-evidence-'))
fs.mkdirSync(evidence, { recursive: true })
assert.equal(fs.readdirSync(evidence).length, 0, 'evidence directory must be empty')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'singz-voice-takes-'))
const profile = path.join(scratch, 'profile')
const library = path.join(scratch, 'library')
const song = path.join(library, 'Voice take fixture')
const lockPath = path.join(os.tmpdir(), 'singz-windows-voice-takes.lock')
let lock, app, page
const consoleLines = [], attempts = []
const save = (name, value) => fs.writeFileSync(path.join(evidence, name), JSON.stringify(value, null, 2))

function sidecars() {
  const base = path.join(profile, 'voice-takes')
  if (!fs.existsSync(base)) return []
  return fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).flatMap(d => {
    const dir = path.join(base, d.name)
    return fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name =>
      JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')))
  })
}

async function poll(read, predicate, timeout, label) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (predicate(value)) return value
    await delay(50)
  } while (Date.now() < end)
  throw new Error(`Timed out: ${label}`)
}

async function uiState() {
  return page.evaluate(() => ({
    pressed: document.querySelector('.vs-rec-t')?.getAttribute('aria-pressed'),
    disabled: document.querySelector('.vs-rec-t')?.disabled,
    note: document.querySelector('.vs-note')?.textContent,
    error: !!document.querySelector('.vs-note.err'),
    playing: window.__test?.engine.playing,
    playbackError: window.__test?.engine.playbackError
  }))
}

// A diagnostic-only wrapper retains errno and raw private paths outside Git.
// It does not retry operations or change product source or error handling.
async function traceFileFailures() {
  await app.evaluate(() => {
    const fsp = process.getBuiltinModule('fs/promises')
    globalThis.__voiceTakeFsFailures = []
    for (const name of ['rename', 'stat', 'open', 'mkdir']) {
      const original = fsp[name]
      fsp[name] = async function (...args) {
        try { return await original.apply(this, args) }
        catch (error) {
          if (args.some(arg => typeof arg === 'string' && arg.includes('voice-takes'))) {
            globalThis.__voiceTakeFsFailures.push({ t: Date.now(), op: name,
              args: args.map(String), code: error.code, message: error.message, stack: error.stack })
          }
          throw error
        }
      }
    }
    process.getBuiltinModule('module').syncBuiltinESMExports()
  })
}

// The normal exit and the watchdog/signal exit share this. A deadline or SIGINT/SIGTERM
// kills the app's tree and calls process.exit without running `finally`, so it is also an
// 'exit' hook (synchronous). Idempotent, best effort, never throws; it releases only a lock
// this run created.
let finished = false
function finish() {
  if (finished) return
  finished = true
  try { fs.writeFileSync(path.join(evidence, 'console.log'), consoleLines.join('')) } catch { /* best effort */ }
  try {
    if (fs.existsSync(path.join(profile, 'logs')))
      fs.cpSync(path.join(profile, 'logs'), path.join(evidence, 'session-logs'), { recursive: true })
  } catch { /* best effort */ }
  try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
  catch (error) { console.error('Scratch cleanup failed:', error.code || error.message) }
  if (lock !== undefined) {
    try { fs.closeSync(lock) } catch { /* already closed */ }
    try { fs.rmSync(lockPath, { force: true }) } catch (error) { console.error('Run lock was not removed:', error.code || error.message) }
    lock = undefined
  }
}
process.on('exit', finish)

;(async () => {
  try {
    // One lock across worktrees. Never delete an existing lock automatically:
    // inspect its owner and remove it only after confirming that run has ended.
    try { lock = fs.openSync(lockPath, 'wx') }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      let owner = 'unknown'
      try { owner = fs.readFileSync(lockPath, 'utf8').trim() || owner } catch { /* unreadable */ }
      throw new Error(`Another windows-voice-takes run holds ${lockPath} (pid ${owner}); remove it only after confirming that run has ended`)
    }
    fs.writeFileSync(lock, String(process.pid))
    await watchdog.run('generate private 180 second fixture', 60, () => createProject(song))
    const file = path.join(song, 'project.json')
    const document = JSON.parse(fs.readFileSync(file, 'utf8'))
    document.name = 'Voice take fixture'
    delete document.graphHash
    fs.writeFileSync(file, JSON.stringify(document))
    fs.rmSync(path.join(song, 'graph.json'))
    const env = { ...process.env,
      ...scratchProfileEnv({ dir: profile, projectsRoot: library, settings: { language: 'en' } }),
      SINGZ_MODELS_DIR: path.join(scratch, 'models'), SINGZ_PACK_DIR: path.join(scratch, 'pack'),
      SINGZ_NO_SYNC: '1', SINGZ_MUTE: '1', SINGZ_LANG: 'en',
      SINGZ_E2E_HIDDEN: '1', SINGZ_E2E_HOOKS: '1' }
    app = await watchdog.run('launch built desktop', 60, () => _electron.launch({
      // Package root keeps app.getAppPath() valid for native pitch assets.
      executablePath: require('electron'), args: [root], env
    }))
    for (const stream of [app.process().stdout, app.process().stderr])
      stream.on('data', chunk => consoleLines.push(String(chunk)))
    if (process.env.E2E_TRACE_TAKE_FS === '1') await traceFileFailures()
    await quietLaunch(app)
    page = await app.firstWindow()
    page.on('console', message => consoleLines.push(`[renderer] ${message.text()}\n`))
    const inventory = await page.evaluate(() => window.singz.audioHostDevices('wasapi'))
    assert.ok(inventory.ok, inventory.error)
    const outputs = inventory.devices.filter(d => d.outputChannels > 0)
    const output = process.env.E2E_OUTPUT_UID || outputs.find(d => d.isDefault)?.uid || outputs[0]?.uid
    assert.ok(output, 'a WASAPI output is required')
    await selectNativeOutputBeforeOpen(page, output)
    await watchdog.run('open generated project', 120, async () => {
      let clearSince = 0
      await poll(async () => {
        const highlights = page.locator('.modal-scrim').getByRole('button', { name: 'Got it', exact: true })
        if (await highlights.count()) { await highlights.first().click(); clearSince = 0; return false }
        const skip = page.getByRole('button', { name: 'Skip for now', exact: true })
        if (await skip.count()) { await skip.first().click(); clearSince = 0; return false }
        const closeWizard = page.locator('.wizard').getByRole('button', { name: 'Close', exact: true })
        if (await closeWizard.count()) { await closeWizard.first().click(); clearSince = 0; return false }
        const ready = await page.locator('.lib-card').count() > 0 &&
          await page.locator('.modal-scrim, .quick-start-overlay').count() === 0
        if (!ready) {
          const modals = await page.locator('.modal-scrim').allTextContents()
          if (modals.length) save('onboarding.json', modals)
          clearSince = 0; return false
        }
        clearSince ||= Date.now()
        return Date.now() - clearSince >= 1500
      }, ready => ready, 60000, 'library ready without onboarding overlay')
      await clickLibrarySong(page, 'Voice take fixture')
      await page.waitForFunction(() => window.__test?.phase === 'ready' && window.__test.engine.duration > 0,
        null, { timeout: 90000 })
      await assertOpenedProject(page, { dir: song, name: 'Voice take fixture', backups: [] })
    })
    await delay(3000)
    await page.locator('.vs-rec-t').waitFor()
    if (process.env.E2E_INPUT_MATCH) {
      const value = await page.locator('#voice-input option').evaluateAll((options, match) =>
        options.find(o => o.textContent.includes(match))?.value, process.env.E2E_INPUT_MATCH)
      assert.ok(value, 'requested input must be available')
      await page.locator('#voice-input').selectOption(value)
    }
    if (process.env.E2E_ARM_INPUT === '1') {
      await page.locator('.vs-arm').click()
      await page.waitForFunction(() => document.querySelector('.vs-arm')?.getAttribute('aria-pressed') === 'true')
    }
    save('route.json', { output, input: await page.locator('#voice-input').inputValue(), inventory,
      count, seconds, gap, armed: process.env.E2E_ARM_INPUT === '1' })
    const record = page.locator('.vs-rec-t')
    for (const tempo of [1, 1.25]) {
      await page.evaluate(async tempo => {
        const engine = window.__test.engine
        engine.pause(); await engine.setTempo(tempo); engine.seek(0)
      }, tempo)
      await delay(1500)
      for (let index = 0; index < count; index++) {
        const before = new Set(sidecars().map(s => s.takeId))
        const receipt = { tempo, index, startedAt: Date.now() }
        try {
          await watchdog.run(`take ${tempo}:${index + 1}`, 60, async () => {
            await page.evaluate(() => { const e = window.__test.engine; e.pause(); e.seek(0) })
            await delay(gap)
            const state = await uiState()
            assert.ok(!state.error, `previous operation left an error: ${state.note}`)
            await record.click({ timeout: 10000 })
            await poll(uiState, s => s.pressed === 'true' || s.error, 10000, 'record start')
            assert.equal((await uiState()).pressed, 'true', 'Record must enter recording')
            await delay(seconds * 1000)
            await record.click({ timeout: 10000 })
            await poll(uiState, s => s.pressed === 'false', 10000, 'record stop')
            // Pressed=false precedes native finalization; a recovered JSON already
            // exists DURING capture. Wait for the authoritative finalizer receipt.
            await poll(async () => page.evaluate(() => window.singz.getLog()), logs =>
              logs.some(l => l.t >= receipt.startedAt && l.source === 'voice-take' &&
                /^(finalized|finalize failed) /.test(l.line)), 20000, 'take finalization')
            receipt.takes = sidecars().filter(s => !before.has(s.takeId))
            assert.equal(receipt.takes.length, 1, 'one sidecar per take')
            assert.equal(receipt.takes[0].status, 'complete', 'take must finalize completely')
            assert.ok(receipt.takes[0].durationSec > 0, 'take must contain captured frames')
          })
        } catch (error) {
          receipt.error = String(error)
          // Retry only the recording error control, not an unrelated lane retry.
          const retry = page.locator('.vs-note').getByRole('button', { name: 'Retry', exact: true })
          if (await retry.count()) await retry.click()
        } finally {
          receipt.state = await uiState()
          receipt.takes = sidecars().filter(s => !before.has(s.takeId))
          receipt.logs = (await page.evaluate(() => window.singz.getLog())).filter(l => l.t >= receipt.startedAt)
          save(`take-${tempo}-${index + 1}.json`, receipt)
          attempts.push(receipt)
          save('attempts.json', attempts)
          save('app-log.json', await page.evaluate(() => window.singz.getLog()))
          if (process.env.E2E_TRACE_TAKE_FS === '1')
            save('fs-errors.json', await app.evaluate(() => globalThis.__voiceTakeFsFailures))
          console.log(`take ${tempo}:${index + 1} ${receipt.error ? 'FAIL' : 'PASS'}`)
        }
        if (receipt.state.playbackError) throw new Error('Native playback failed; see attempt evidence')
      }
    }
    save('settled-sidecars.json', sidecars())
    assert.equal(attempts.filter(r => r.error).length, 0, 'all requested takes must complete')
  } finally {
    if (app) {
      try { await watchdog.run('close task app', 20, () => app.close(), { soft: true }) }
      catch (error) { killChildren(); console.error('Task app close failed:', error); process.exitCode = 1 }
    }
    finish()
    console.log(`Evidence: ${evidence}`)
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
