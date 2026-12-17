/*
 * What the two voice-monitor drivers share: the verdict book, the receipt
 * writer, and a client for the dev hooks the app exposes at
 * `__test.voiceMonitor` (mobile/src/playback/voice-monitor-testhooks.ts).
 *
 * The device plumbing (devicectl launch and copy, CDP over Metro, seeding) is
 * the player-session layer's (mobile/tests/player-session/); nothing here
 * duplicates it. Required BY drivers, not a driver: it arms nothing.
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { EXIT } = require('./logic.cjs')

/** The verdict book. `ok === null` is a rule that could not be read: never a pass. */
function createRun({ name, receiptDir, log = console.log }) {
  fs.mkdirSync(receiptDir, { recursive: true })
  const verdicts = []
  const notes = {}
  const rule = (title, ok, detail = '') => {
    verdicts.push({ title, ok, detail })
    log(`${ok === true ? 'PASS' : ok === false ? 'FAIL' : 'SKIP'}  ${title}${detail ? `\n        ${detail}` : ''}`)
    return ok === true
  }
  const note = (key, value) => {
    notes[key] = value
  }
  const write = (extra = {}) => {
    const file = path.join(receiptDir, `${name}.json`)
    fs.writeFileSync(file, JSON.stringify({ name, at: new Date().toISOString(), verdicts, notes, ...extra }, null, 2))
    return file
  }
  const failed = () => verdicts.filter((v) => v.ok === false)
  const unread = () => verdicts.filter((v) => v.ok === null)
  /** Print the table, write the receipt and return the exit code. */
  const finish = (extra = {}) => {
    const file = write(extra)
    log('')
    for (const v of verdicts) log(`  ${v.ok === true ? 'PASS' : v.ok === false ? 'FAIL' : 'SKIP'}  ${v.title}`)
    log(`\n${verdicts.filter((v) => v.ok === true).length} passed · ${failed().length} failed · ${unread().length} not read`)
    log(`receipt: ${file}`)
    return failed().length > 0 ? EXIT.FAIL : unread().length > 0 ? EXIT.ERROR : EXIT.PASS
  }
  return { rule, note, verdicts, failed, unread, finish, write, receiptDir }
}

/**
 * The hook client over a player-session device layer (`dev.val` parks a promise
 * and polls it, so awaited hooks work). Every hook returns JSON.
 */
const HOOKS = [
  'show', 'facts', 'view', 'setEnabled', 'setGain', 'routeFacts', 'status', 'verifyPlaybackSession',
  'verifyCaptureSession', 'inputCount', 'permission', 'trainingMic', 'songHost', 'silence',
  'installSpy', 'spyCounts', 'spyReset', 'spyProbe', 'play', 'pause', 'transport'
]

function hookClient(dev) {
  const call = async (expression, timeoutMs = 30000) => {
    const raw = await dev.val(
      `Promise.resolve().then(() => ${expression}).then(` +
        'v => JSON.stringify(v === undefined ? null : v), ' +
        'e => JSON.stringify({ __error: String((e && e.message) || e) }))',
      timeoutMs
    )
    const value = JSON.parse(raw)
    if (value && typeof value === 'object' && '__error' in value) {
      throw new Error(`hook failed: ${value.__error} :: ${expression.slice(0, 100)}`)
    }
    return value
  }
  const vm = (method, ...args) => call(`__test.voiceMonitor.${method}(${args.map((a) => JSON.stringify(a)).join(', ')})`)
  return {
    call,
    // The Player screen loads lazily (inline requires), so the hooks file is required by its
    // Metro path first: a Debug bundle names its modules by path, as scenario.cjs relies on.
    present: async () => {
      try { await dev.val("(__r('src/playback/voice-monitor-testhooks.ts'), 1)") } catch {}
      const v = await dev.val("typeof __test === 'object' && typeof __test.voiceMonitor === 'object'")
      return v === true || v === 'true'
    },
    show: (on) => vm('show', on),
    facts: () => vm('facts'),
    view: () => vm('view'),
    setEnabled: (on, fromUserTap) => vm('setEnabled', on, fromUserTap),
    setGain: (db, commit) => vm('setGain', db, commit),
    routeFacts: () => vm('routeFacts'),
    status: () => vm('status'),
    verifyPlaybackSession: () => vm('verifyPlaybackSession'),
    verifyCaptureSession: (uid) => vm('verifyCaptureSession', uid),
    inputCount: () => vm('inputCount'),
    /** The record permission as the OS reports it; never asks. */
    permission: () => vm('permission'),
    /** Training's own mic opened and closed once (holds `holdMs`); proves the input is free after the monitor. */
    trainingMic: (holdMs) => call(`__test.voiceMonitor.trainingMic(${JSON.stringify(holdMs)})`, holdMs + 30000),
    songHost: () => vm('songHost'),
    silence: () => vm('silence'),
    installSpy: () => vm('installSpy'),
    spyCounts: () => vm('spyCounts'),
    spyReset: () => vm('spyReset'),
    spyProbe: () => vm('spyProbe'),
    /** Hook names the drivers call that are not functions in this build (a stale bundle shows up here). */
    missing: () =>
      call(
        `${JSON.stringify(HOOKS)}.filter(n => typeof __test.voiceMonitor[n] !== 'function')`
      ),
    /** Where the running JS came from: a Debug bundle served by Metro, or the one baked into the app. */
    scriptUrlKind: () =>
      dev.val("(() => { try { const m = __r('node_modules/react-native/Libraries/NativeModules/specs/NativeSourceCode.js'); const u = String((m.default || m).getConstants().scriptURL); return /^https?:\\/\\//.test(u) ? 'metro' : 'embedded' } catch (e) { return 'unknown' } })()"),
    play: () => vm('play'),
    pause: () => vm('pause'),
    transport: () => vm('transport'),
    /** The song master to zero on the backend (and, on legacy, the engine's bus). */
    mute: () =>
      dev.ev('try { __test.engine && __test.engine.master && (__test.engine.master.gain.value = 0) } catch (e) {}').then(() =>
        call('__test.backend.setMasterGain(0).then(() => true)')
      )
  }
}

/** Poll `read` until `done(value)` or the deadline; returns the last value either way. */
async function until(read, done, { timeoutMs = 15000, everyMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs
  let value = await read()
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, everyMs))
    value = await read()
  }
  return { value, ok: done(value) }
}

/**
 * Get the app to the Catalog with its hooks installed. A fresh test bundle opens on
 * "What's new" (its seen-marker is per install); the Catalog's hooks register only once
 * that screen is closed, so close it through its own hook and wait for `selectMode`.
 */
async function readyCatalog(dev, { timeoutMs = 60000 } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const ready = await dev.val("typeof __test === 'object' && typeof __test.selectMode === 'function'")
    if (ready === true || ready === 'true') return true
    await dev.ev("if (typeof __test.newsClose === 'function') __test.newsClose()")
    await new Promise((resolve) => setTimeout(resolve, 700))
  }
  return false
}

module.exports = { createRun, hookClient, until, readyCatalog }
