#!/usr/bin/env node
/**
 * "Hear my voice" on the iOS Simulator (ADR 0020 package 5): the UI rows and the
 * route refusal that can be reached WITHOUT opening any capture. The simulator
 * has no audio input, so this driver never turns the monitor on: on the
 * simulator's speaker route the policy refuses, the controller reports
 * `route-speaker`, no lease is taken, the song's session stays Playback /
 * Default / 0 and the song plays as it always did.
 *
 * Rows driven (ADR 0020 decision 10's table), each through the dev hooks
 * (`__test.voiceMonitor`, src/playback/voice-monitor-testhooks.ts):
 *   - hidden: the shipping flags are off, so with no override the row is absent;
 *   - speaker: switch disabled, keeps its saved value, "Plug in wired headphones";
 *   - song on the legacy player (the bundled sample): "not available for this song".
 * Screenshots of the Song output sheet in English and Russian are kept beside
 * the receipt. Not reachable here: wired (engaged), Bluetooth, Settings link
 * after a denied permission, lost mid-song. They are the policy table in ctest,
 * the controller's jest suite and the device driver.
 *
 * Control: with the speaker allowed in the policy (a scratch copy), the driver
 * must FAIL at the route assertion, before it taps the switch.
 *
 * SILENT: the song master is stored at 0 and set again through the backend.
 *
 *   SIM_UDID=<a simulator you booted> METRO_PORT=<free port> node mobile/tests/voice-monitor-ios-sim.cjs
 *
 * Never falls back to "the first booted simulator": other sessions' simulators
 * are not this driver's. The app must be installed there (Debug, this tree) and
 * Metro must run from this worktree on METRO_PORT.
 */
require('../../tests/shared/watchdog.cjs').arm('voice-monitor-ios-sim', { totalMinutes: 40, idleMinutes: 8 })

const fs = require('fs')
const path = require('path')
const { execFileSync, execSync } = require('child_process')
const { EXIT, speakerRefused, noLeaseNoCapture, silent } = require('./voice-monitor/logic.cjs')
const { createRun, hookClient, until, readyCatalog } = require('./voice-monitor/lib.cjs')

const log = (line) => console.log(line)
const refuse = (message) => {
  console.error(message)
  process.exit(EXIT.ERROR)
}
const udid = process.env.SIM_UDID
const port = process.env.METRO_PORT
if (!udid) refuse('SIM_UDID is not set: name the simulator you booted for this run (this driver never takes "the first booted one").')
if (!port) refuse('METRO_PORT is not set: start Metro from this worktree on a free port and name it.')

const argv = process.argv.slice(2)
const labelArg = argv.indexOf('--label')
const label = labelArg >= 0 ? argv[labelArg + 1] : 'run'
const languages = (process.env.VM_LANGUAGES || 'en,ru').split(',')

const repoRoot = path.resolve(__dirname, '..', '..')
const mobileRoot = path.resolve(__dirname, '..')
// Under mobile/build/, which git ignores: screenshots and route facts are private evidence.
const scratchRoot = path.join(mobileRoot, 'build', 'voice-monitor')
const receiptDir = process.env.VM_RECEIPTS || path.join(scratchRoot, 'sim')
const BUNDLE = 'io.s-dev.singz'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const bootedHere = () => {
  const all = JSON.parse(execSync('xcrun simctl list devices --json', { encoding: 'utf8' })).devices
  for (const list of Object.values(all)) {
    const hit = list.find((d) => d.udid === udid)
    if (hit) return hit
  }
  return null
}

;(async () => {
  const sim = bootedHere()
  if (!sim) refuse(`SIM_UDID ${udid} is not a known simulator`)
  if (sim.state !== 'Booted') refuse(`the simulator "${sim.name}" is ${sim.state}: boot it first (this driver does not boot or touch any other)`)
  const run = createRun({ name: `sim-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}`, receiptDir, log })
  fs.mkdirSync(path.join(receiptDir, 'shots'), { recursive: true })
  const shot = (name) => {
    const file = path.join(receiptDir, 'shots', `${label}-${name}.png`)
    execFileSync('xcrun', ['simctl', 'io', udid, 'screenshot', file], { stdio: 'ignore' })
    log(`  screenshot ${path.relative(repoRoot, file)}`)
    return file
  }

  const { createDevice } = require('./player-session/ios.cjs')
  const dev = createDevice({ udid, port, log })
  await dev.preflight()
  const defaults = (...args) => execFileSync('xcrun', ['simctl', 'spawn', udid, 'defaults', ...args], { stdio: 'ignore' })
  // Metro on this run's own port, and the app's language pinned: both per simulator, both persistent.
  defaults('write', BUNDLE, 'RCT_jsLocation', `localhost:${port}`)

  const { stageMonitorSongs, SIX } = require('./voice-monitor/songs.cjs')
  const [six] = stageMonitorSongs(mobileRoot, path.join(scratchRoot, 'songs-sim'))
  let seeded = false
  let nativeBefore

  for (const lang of languages) {
    log(`\n=== ${lang} ===`)
    defaults('write', BUNDLE, 'AppleLanguages', '-array', lang)
    if (!seeded) {
      dev.seed([six])
      seeded = true
    }
    await dev.launch()
    await dev.attach()
    await dev.installHooks()
    const hook = hookClient(dev)

    const facts0 = (await hook.present()) ? await hook.facts() : null
    const missingHooks = facts0 ? await hook.missing() : ['all']
    const origin = await hook.scriptUrlKind()
    const moduleOk = facts0 && facts0.moduleLoaded && Object.values(facts0.methods).every(Boolean) && missingHooks.length === 0 && origin === 'metro'
    run.rule(`[${lang}] the VoiceMonitor module has the pinned methods and the dev hooks are in the app`, Boolean(moduleOk), facts0 ? JSON.stringify({ module: facts0.moduleLoaded, methods: facts0.methods, hooksMissing: missingHooks, js: origin }) : 'no __test.voiceMonitor')
    if (!moduleOk) break
    run.rule(`[${lang}] the shipping flags stay off`, facts0.shippingFlags.ios === false && facts0.shippingFlags.android === false, JSON.stringify(facts0.shippingFlags))

    const status = JSON.parse(await dev.val('__ps.status()'))
    if (nativeBefore === undefined) nativeBefore = status.enabled
    await dev.val('__ps.setNative(true).then(() => 1)')
    const nativeStatus = JSON.parse(await dev.val('__ps.status()'))
    run.rule(`[${lang}] native playback is on`, nativeStatus.enabled && nativeStatus.supported, nativeStatus.detail)
    const catalogReady = await readyCatalog(dev)
    run.rule(`[${lang}] the Catalog is up (What's new closed, hooks installed)`, catalogReady, catalogReady ? 'selectMode present' : 'the Catalog hooks never appeared')
    if (!catalogReady) break
    await dev.ev("void __test.selectMode('phone')")
    await until(
      async () => {
        await dev.ev('void __test.refresh()')
        return dev.val('(__test.projects || []).map(String)')
      },
      (names) => names.some((n) => String(n).includes(SIX)),
      { timeoutMs: 40000, everyMs: 600 }
    )
    const back = async () => {
      await dev.ev('void __test.closeSheets && __test.closeSheets()')
      await dev.ev('void __test.back()')
      await until(() => dev.val('__test.screen'), (screen) => screen !== 'player', { timeoutMs: 15000 })
    }
    const sheet = async (name) => {
      await dev.ev('void __test.openOutput()')
      await sleep(1500)
      const file = shot(`${lang}-${name}`)
      await dev.ev('void __test.closeSheets()')
      await sleep(400)
      return file
    }

    /* ---- hidden: no override, shipping flags off (English pass only) ----- */
    if (lang === languages[0]) {
      const opened = await dev.openProject(SIX)
      run.rule(`[${lang}] the song opens on the native engine`, /native/.test(String(opened.marks.kind)), `kind ${opened.marks.kind}`)
      const hidden = await hook.facts()
      run.rule(`[${lang}] hidden: with no override the switch is not shown and no controller exists`, hidden.shown === false && hidden.controller === false && (await hook.view()) === null, JSON.stringify({ shown: hidden.shown, controller: hidden.controller }))
      await sheet('hidden')
      await back()
    }

    /* ---- speaker: the override shows the row, the route refuses ----------- */
    await hook.show(true)
    const opened = await dev.openProject(SIX)
    run.rule(`[${lang}] the song opens on the native engine (override on)`, /native/.test(String(opened.marks.kind)), `kind ${opened.marks.kind}`)
    const shown = await hook.facts()
    run.rule(`[${lang}] shown: the override shows the switch and builds the controller, the shipping flags unchanged`, shown.shown === true && shown.controller === true && shown.shippingFlags.ios === false, JSON.stringify({ shown: shown.shown, controller: shown.controller, flags: shown.shippingFlags }))
    await hook.setGain(-36, true)
    await hook.mute()
    const quiet = silent(await hook.silence(), await hook.view())
    run.rule(`[${lang}] quiet: master 0 and the monitor at its minimum`, quiet.ok, quiet.reason)
    if (!quiet.ok) {
      // Never go on to a Play with a song that is not silent.
      log('  not silent: stopping before any Play')
      await hook.mute()
      break
    }

    // The route as the module reads it, then as the controller shows it: BEFORE any tap.
    const route = await hook.routeFacts()
    const view = (await until(() => hook.view(), (v) => v && v.reason !== '', { timeoutMs: 10000 })).value
    const refused = speakerRefused(route, view)
    run.note(`${lang}Route`, { output: route.output, refusal: route.refusal, view })
    run.rule(`[${lang}] speaker: the route is refused (output "${route.output}") and the switch is disabled`, refused.ok, refused.reason)
    if (!refused.ok) {
      // Never tap a switch the policy would let engage: that opens a capture (and the prompt).
      await sheet('speaker-NOT-REFUSED')
      log('  the speaker route was not refused: stopping before the switch is touched')
      break
    }
    await sheet('speaker')

    // The tap: a user's switch tap (fromUserTap true) on a refused route.
    const spy = await hook.installSpy()
    // Positive control first: the spy must see one harmless call through the controller's own binding.
    await hook.spyReset()
    await hook.spyProbe()
    const probe = await hook.spyCounts()
    run.rule(`[${lang}] the call spy sees a call through the controller's binding (positive control)`, spy.installed === true && (probe.counts['VoiceMonitor.setGain'] ?? 0) >= 1, JSON.stringify({ installed: spy.detail, counts: probe.counts }))
    await hook.spyReset()
    const sessionBefore = await hook.verifyPlaybackSession()
    const tapped = await hook.setEnabled(true, true)
    run.rule(`[${lang}] speaker: the tap does not engage and the switch keeps its saved value`, tapped.engaged === false && tapped.available === false && tapped.reason === 'route-speaker' && tapped.enabled === true, JSON.stringify(tapped))
    const counts = await hook.spyCounts()
    const noLease = noLeaseNoCapture(counts)
    run.rule(`[${lang}] speaker: no lease is taken and no capture is attempted`, noLease.ok, `${noLease.reason}${spy.installed ? '' : ` (${spy.detail})`}`)
    const afterTap = await hook.status()
    run.rule(`[${lang}] speaker: nothing is running in the monitor`, afterTap.running === false, JSON.stringify({ running: afterTap.running, reason: afterTap.reason }))
    const sessionAfter = await hook.verifyPlaybackSession()
    run.rule(`[${lang}] speaker: the session stays Playback / Default / 0`, sessionBefore.ok && sessionAfter.ok, sessionAfter.error || sessionBefore.error || 'verified before and after the tap')
    await sheet('speaker-after-tap')

    // The song plays normally.
    const played = await hook.play()
    const a = await hook.transport()
    await sleep(3000)
    const b = await hook.transport()
    run.rule(`[${lang}] speaker: the song plays and its position advances`, played.outcome === 'completed' && b.playing && b.position - a.position > 1.5, JSON.stringify({ outcome: played.outcome, moved: b.position - a.position }))
    const sessionPlaying = await hook.verifyPlaybackSession()
    run.rule(`[${lang}] speaker: the session is still Playback / Default / 0 while it plays`, sessionPlaying.ok, sessionPlaying.error || 'verified')
    const quietPlaying = silent(await hook.silence(), await hook.view())
    run.rule(`[${lang}] quiet while playing`, quietPlaying.ok, quietPlaying.reason)
    await hook.pause()
    if (!quietPlaying.ok) {
      await hook.mute()
      log('  not silent while playing: stopping')
      break
    }
    await hook.setEnabled(false, false) // the saved choice back to off
    await back()

    /* ---- legacy: the bundled sample plays on the legacy engine ------------- */
    await dev.ev('void __test.openSample()')
    const onPlayer = await until(() => dev.val('__test.screen'), (screen) => screen === 'player', { timeoutMs: 60000 })
    await until(() => dev.val('__test.backend && __test.backend.duration > 0'), (ok) => ok === true, { timeoutMs: 60000 })
    const kind = await dev.val('__test.backend && __test.backend.kind')
    await hook.mute()
    run.rule(`[${lang}] the bundled sample plays on the legacy player`, onPlayer.ok && kind === 'legacy', `screen ${onPlayer.value} · kind ${kind}`)
    const legacy = (await until(() => hook.view(), (v) => v && v.reason === 'legacy-song', { timeoutMs: 10000 })).value
    run.rule(`[${lang}] legacy: the switch is disabled with "not available for this song"`, legacy && legacy.reason === 'legacy-song' && legacy.available === false && legacy.engaged === false, JSON.stringify(legacy))
    await sheet('legacy')
    await back()
    await hook.show(null)
  }

  // Put back what this run changed in the simulator's app.
  try {
    if (nativeBefore !== undefined) await dev.val(`__ps.setNative(${nativeBefore ? 'true' : 'false'}).then(() => 1)`)
  } catch {}
  try {
    defaults('write', BUNDLE, 'AppleLanguages', '-array', 'en')
  } catch {}
  await dev.detach()
  process.exitCode = run.finish()
})().catch((error) => {
  console.error(`voice-monitor-ios-sim failed: ${error.stack || error.message}`)
  process.exitCode = EXIT.ERROR
})
