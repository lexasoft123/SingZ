#!/usr/bin/env node
/**
 * "Hear my voice" on a PHYSICAL iPhone with a wired headset (ADR 0020 package 5).
 *
 * Merge evidence for PR 1: the monitor engages on the real wired route, the
 * voice peak is above zero, the song keeps advancing, M1 (ten minutes, no
 * missing history frames, no dropped blocks after warm-up), M2 (the reported
 * queue, at or below 30 ms), M3 (no new xruns with a 16-lane song at a changed
 * tempo), a toggle in mid-song survives, background closes the input while the
 * song plays on, foreground resumes, Training's own microphone opens afterwards,
 * and switching off puts the session back to Playback / Default / 0.
 *
 * SILENT. The song master is stored at 0 in the seeded project and set again
 * through the backend, the monitor gain is at its minimum (-36 dB) before the
 * first tap, and both are read back after every reopen. The voice peak is read
 * before gain and master (voice_monitor_client.h:100-115), so it still measures.
 *
 * NEVER the installed app: it needs a Debug build under its OWN bundle id
 * (IOS_BUNDLE_ID) installed beside it, and refuses SingZ's own id. The
 * microphone permission is asked once, from the switch's own tap, and a person
 * taps Allow on the phone: the driver stops with exit 12 when it gets there.
 *
 *   IOS_DEVICE=<name|udid|identifier> IOS_BUNDLE_ID=<test bundle id> \
 *     METRO_PORT=<free port> node mobile/tests/voice-monitor-ios-device.cjs [--stage precondition|open|all]
 *
 * Metro runs from THIS worktree on METRO_PORT (never a neighbour's) and the
 * phone must reach this Mac on it. Exit codes (voice-monitor/logic.cjs): 0 pass,
 * 1 fail, 2 could not run, 10 phone locked or untrusted, 11 no wired headset on
 * the route (the precondition fails with its reason, it never passes), 12 the
 * microphone prompt is waiting for Allow.
 */
require('../../tests/shared/watchdog.cjs').arm('voice-monitor-ios-device', { totalMinutes: 150, idleMinutes: 10 })

const fs = require('fs')
const path = require('path')
const { EXIT, wiredPrecondition, continuity, playedSeconds, queueWithinLimit, noNewXruns, silent } = require('./voice-monitor/logic.cjs')
const { createRun, hookClient, until, readyCatalog } = require('./voice-monitor/lib.cjs')

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && argv[i + 1]) return argv[i + 1]
  const inline = argv.find((a) => a.startsWith(`--${name}=`))
  return inline ? inline.slice(name.length + 3) : fallback
}
const stage = argOf('stage', 'all')
const log = (line) => console.log(line)
const refuse = (message, code = EXIT.ERROR) => {
  console.error(message)
  process.exit(code)
}

// The environment is checked BEFORE the device layer is required: it reads the bundle id once, at load.
const bundle = process.env.IOS_BUNDLE_ID
const port = process.env.METRO_PORT
if (!process.env.IOS_DEVICE) refuse('IOS_DEVICE is not set: name the one phone (name, udid or identifier). This driver never picks a device for you.')
if (!bundle) refuse('IOS_BUNDLE_ID is not set: this driver runs a Debug build under its own bundle id, never the installed SingZ.')
if (bundle === 'io.s-dev.singz') refuse('IOS_BUNDLE_ID is SingZ\'s own id: refusing. Install the Debug build under a separate id and name that one.')
if (!port) refuse('METRO_PORT is not set: start Metro from this worktree on a free port and name it (8081-8083 belong to other sessions).')
if (!['precondition', 'open', 'all'].includes(stage)) refuse(`--stage ${stage}: expected precondition, open or all`)

const repoRoot = path.resolve(__dirname, '..', '..')
const mobileRoot = path.resolve(__dirname, '..')
const RUN_MIN = Number(process.env.VM_RUN_MIN || 10)
const WARMUP_S = Number(process.env.VM_WARMUP_S || 20)
const TEMPO = Number(process.env.VM_TEMPO || 1.25)
const TOGGLES = Number(process.env.VM_TOGGLES || 20)
// Receipts and the staged songs live under mobile/build/, which git ignores: a run's screenshots
// and route facts are private evidence, not tree content.
const scratchRoot = path.join(mobileRoot, 'build', 'voice-monitor')
const receiptDir = process.env.VM_RECEIPTS || path.join(scratchRoot, 'device')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const { createDevice } = require('./player-session/ios-device.cjs')
const deviceTools = require('./voice-monitor/device.cjs')

/** Metro is the dev server for exactly one JS context: a reload mid-run voids it. */
const SAME = 'String(globalThis.__psRun)'

;(async () => {
  const run = createRun({ name: `device-${stage}-${new Date().toISOString().replace(/[:.]/g, '-')}`, receiptDir, log })
  const dev = createDevice({ port, log })
  const deviceId = dev.identifier
  let hook = null
  let gainBefore
  let nativeBefore
  let exitCode = null
  // Set when the monitor may still engage by itself later (a microphone prompt is up): cleanup must
  // then leave the gain at its minimum and not try to switch anything.
  let leavePending = false
  const stop = (code, why) => {
    log(`\nSTOP · ${why}`)
    exitCode = code
    return code
  }

  try {
  /* ---- before anything is launched: the phone, the build, Metro ---------- */
  const preflight = await dev.preflight()
  run.note('device', { model: 'physical iPhone', bundle })
  let lock
  try {
    lock = deviceTools.lockState(deviceId)
  } catch (error) {
    lock = null
    log(`lock state unreadable: ${error.message}`)
  }
  run.note('lockState', lock)
  if (lock && lock.passcodeRequired) {
    run.rule('the phone is unlocked', false, 'the phone reports it is locked')
    return finish(stop(EXIT.NEEDS_UNLOCK, 'the phone is locked: unlock it and keep it awake'))
  }
  const apps = deviceTools.installedApps(deviceId)
  const mine = apps.find((a) => a.bundleId === bundle)
  run.note('testBuild', mine ? { bundleId: mine.bundleId, version: mine.version } : null)
  if (!mine) {
    run.rule('the test build is installed', false, `no app with bundle id ${bundle} is installed: build and install it beside SingZ first`)
    return finish(stop(EXIT.ERROR, `${bundle} is not installed`))
  }
  run.rule('the test build is installed under its own id', true, `${bundle} ${mine.version}; the installed SingZ is not launched or touched`)

  /* ---- launch, attach ---------------------------------------------------- */
  const lan = preflight.lan
  let pidBefore = null
  try {
    pidBefore = deviceTools.launch(deviceId, bundle, ['-RCT_jsLocation', `${lan}:${port}`])
  } catch (error) {
    if (deviceTools.NEEDS_PERSON.test(error.message)) {
      run.rule('the phone accepts the launch', false, error.message)
      return finish(stop(EXIT.NEEDS_UNLOCK, `devicectl refused the launch: ${error.message}`))
    }
    throw error
  }
  log(`launched ${bundle} (pid ${pidBefore})`)
  try {
    await dev.attach()
  } catch (error) {
    // The app never reached Metro. On a fresh install the usual cause is the iOS Local Network
    // prompt for this bundle, which only a person can answer: keep what the screen shows.
    fs.mkdirSync(receiptDir, { recursive: true })
    const shot = deviceTools.screenshot(deviceId, path.join(receiptDir, 'attach-failed.png'))
    run.rule('the app reaches Metro', null, `${String(error.message).split('\n')[0]} · screen kept ${shot ? path.relative(repoRoot, shot) : '(screenshot failed)'}`)
    return finish(stop(EXIT.NEEDS_ALLOW, 'needs Allow on the phone: the app never reached Metro (a Local Network prompt for this bundle is waiting, or the phone is off the network)'))
  }
  await dev.installHooks()
  hook = hookClient(dev)
  const sameSession = async () => (await dev.val(SAME)) === dev.runId
  const reattach = async () => {
    const again = await dev.ensureConnected()
    if (again) log('  (the inspector was reattached after the app slept)')
  }

  const present = await hook.present()
  const facts = present ? await hook.facts() : null
  const missingHooks = present ? await hook.missing() : ['all']
  const origin = await hook.scriptUrlKind()
  const moduleOk = facts && facts.moduleLoaded && Object.values(facts.methods).every(Boolean) && missingHooks.length === 0 && origin === 'metro'
  run.rule(
    'the VoiceMonitor module has the pinned methods and the dev hooks are in the app',
    Boolean(moduleOk),
    facts
      ? `module ${facts.moduleLoaded} · methods ${JSON.stringify(facts.methods)} · hooks missing ${JSON.stringify(missingHooks)} · JS from ${origin} · shipping flags ${JSON.stringify(facts.shippingFlags)}`
      : 'no __test.voiceMonitor: not a Debug build of this tree'
  )
  if (!moduleOk) return finish(stop(EXIT.FAIL, 'the module or the hooks are missing'))
  run.rule('the shipping flags stay off', facts.shippingFlags.ios === false && facts.shippingFlags.android === false, JSON.stringify(facts.shippingFlags))

  /* ---- the precondition: a wired headset on the real route --------------- */
  const route = await hook.routeFacts()
  run.note('route', { output: route.output, refusal: route.refusal })
  const pre = wiredPrecondition(route)
  run.rule('precondition: a wired headset is on the route', pre.ok, pre.reason)
  // The open stage is the harness check that needs no capture: it records the failed
  // precondition (exit 11 at the end) and carries on without ever touching the switch.
  const preconditionFailed = !pre.ok
  if (preconditionFailed && stage !== 'open') return finish(stop(EXIT.NEEDS_HEADSET, `needs a wired headset plugged in (${pre.reason})`))
  if (stage === 'precondition') return finish(null)

  // The spy that backs "no lease, no capture" must first be shown to see a call made through
  // the controller's own binding, or a silent spy would pass every such rule.
  const spy = await hook.installSpy()
  await hook.spyReset()
  await hook.spyProbe()
  const probe = await hook.spyCounts()
  run.rule('the call spy sees a call through the controller\'s binding (positive control)', spy.installed === true && (probe.counts['VoiceMonitor.setGain'] ?? 0) >= 1, JSON.stringify({ installed: spy.detail, counts: probe.counts }))
  await hook.spyReset()

  /* ---- seed one native song (and the sixteen-lane one) -------------------- */
  const { stageMonitorSongs, SIX, SIXTEEN } = require('./voice-monitor/songs.cjs')
  const songs = stageMonitorSongs(mobileRoot, path.join(scratchRoot, 'songs-device'))
  dev.seed(songs)
  nativeBefore = JSON.parse(await dev.val('__ps.status()')).enabled
  await dev.val('__ps.setNative(true).then(() => 1)')
  const status = JSON.parse(await dev.val('__ps.status()'))
  run.rule('native playback is available and on', status.enabled && status.supported, status.detail)
  if (!(status.enabled && status.supported)) return finish(stop(EXIT.FAIL, 'native playback is not available'))

  const catalogReady = await readyCatalog(dev)
  run.rule('the Catalog is up (What\'s new closed, hooks installed)', catalogReady, catalogReady ? 'selectMode present' : 'the Catalog hooks never appeared')
  if (!catalogReady) return finish(stop(EXIT.ERROR, 'the Catalog never came up'))
  await dev.ev("void __test.selectMode('phone')")
  const listed = await until(
    async () => {
      await dev.ev('void __test.refresh()')
      return (await dev.val('(__test.projects || []).map(String)')) ?? []
    },
    (names) => songs.every((song) => names.some((n) => String(n).includes(song.name))),
    { timeoutMs: 60000, everyMs: 700 }
  )
  if (!listed.ok) return finish(stop(EXIT.ERROR, `the seeded songs never listed: ${JSON.stringify(listed.value)}`))

  /* ---- show the row (Debug override), quiet, open the six-lane song ------- */
  await hook.show(true)
  const openSong = async (name) => {
    const opened = await dev.openProject(name)
    await reattach()
    return opened
  }
  const quiet = async (label) => {
    await hook.mute()
    const reading = await hook.silence()
    const view = await hook.view()
    const verdict = silent(reading, view)
    if (!verdict.ok) {
      run.rule(`silent (${label})`, false, verdict.reason)
      await hook.mute()
      try { await hook.pause() } catch {}
      // Never carry on to another Play with a song that is not silent.
      throw Object.assign(new Error(`not silent (${label}): ${verdict.reason}`), { quietFailure: true })
    }
    return verdict.ok
  }
  const opened = await openSong(SIX)
  run.rule('the song opens on the native engine', /native/.test(String(opened.marks.kind)), `kind ${opened.marks.kind} · ${opened.marks.duration} s`)
  if (!/native/.test(String(opened.marks.kind))) return finish(stop(EXIT.FAIL, 'the song fell back to the legacy player'))
  gainBefore = (await hook.view())?.gainDb
  await hook.setGain(-36, true)
  run.rule('quiet before the first tap', await quiet('open'), 'master 0 on the backend and the native session, monitor at -36 dB')
  const refreshed = await until(() => hook.view(), (v) => v && v.reason !== undefined && v.available === true, { timeoutMs: 8000 })
  run.note('viewBeforeTap', refreshed.value)

  const advancing = async (label, seconds = 3) => {
    const a = await hook.transport()
    await sleep(seconds * 1000)
    const b = await hook.transport()
    const moved = b && a && b.position - a.position
    return { ok: Boolean(b && b.playing && moved >= seconds * 0.5), moved, a, b, label }
  }

  if (stage === 'open') {
    // Harness check with no capture: Play with the switch untouched.
    const played = await hook.play()
    const adv = await advancing('plain play')
    run.rule('Play starts and the position advances (monitor never touched)', played.outcome === 'completed' && adv.ok, JSON.stringify({ outcome: played.outcome, moved: adv.moved }))
    run.rule('silent after Play', await quiet('play'))
    const session = await hook.verifyPlaybackSession()
    run.rule('the session reads Playback / Default / 0', session.ok, session.error || 'verifyPlaybackSession resolved')
    const inputs = await hook.inputCount()
    run.rule('no input is open on the route', inputs.current === 0, `current inputs ${inputs.current}`)
    await hook.pause()
    return finish(preconditionFailed && run.failed().every((v) => v.title.startsWith('precondition')) ? EXIT.NEEDS_HEADSET : null)
  }

  /* ---- permission: the first prompt is a person's to tap ------------------- */
  const permission = await hook.permission()
  run.note('permissionBefore', permission)
  if (permission === 'Denied') {
    run.rule('the microphone is allowed', false, 'the permission is Denied for this bundle: change it in Settings')
    return finish(stop(EXIT.FAIL, 'microphone permission is denied'))
  }
  if (permission === 'Undetermined') {
    // The switch's own tap raises the prompt; do not wait for an answer nobody gave. That engage
    // stays pending on the prompt, so it must not be left able to engage at a loud gain: the gain
    // stays at its minimum (-36 dB, committed above) and is NOT restored on this path, and a switch-off
    // is queued behind the engage, so a tap on Allow ends with the switch off (after at most a moment
    // at the minimum gain). The gain is restored only once a later run has confirmed the monitor off.
    leavePending = true
    await dev.ev('__test.voiceMonitor.setEnabled(true, true).catch(() => {})')
    await sleep(1500)
    await dev.ev('__test.voiceMonitor.setEnabled(false, false).catch(() => {})')
    await sleep(2500)
    fs.mkdirSync(receiptDir, { recursive: true })
    const shot = deviceTools.screenshot(deviceId, path.join(receiptDir, 'microphone-prompt.png'))
    run.rule('the microphone prompt is waiting', null, `needs Allow on the phone: tap Allow once for this test bundle, then run the driver again (monitor gain left at -36 dB, a switch-off queued) · screen kept ${shot ? path.relative(mobileRoot, shot) : '(screenshot failed)'}`)
    return finish(stop(EXIT.NEEDS_ALLOW, 'needs Allow on the phone'))
  }

  /* ---- engage: switch on -> running, voice peak above zero, song advances -- */
  await hook.spyReset()
  const view0 = await hook.setEnabled(true, true)
  run.rule('the switch engages on the wired route', view0.engaged === true, JSON.stringify(view0))
  if (!view0.engaged) return finish(stop(EXIT.FAIL, `the monitor did not engage (reason ${view0.reason})`))
  const engagedSpy = await hook.spyCounts()
  run.rule('the monitor lease was requested and the capture session started', engagedSpy.leaseRequested === true, JSON.stringify(engagedSpy.counts))
  run.rule('quiet after engage (the song reopened)', await quiet('engage'))
  const running = await hook.status()
  run.rule('status().running', running.running === true, JSON.stringify(running))
  const routeOn = await hook.routeFacts()
  const capture = await hook.verifyCaptureSession(routeOn.inputUid)
  run.rule('the session is the capture set (PlayAndRecord / Measurement) on the route input', routeOn.inputUid !== '' && capture.ok, capture.error || `input ${routeOn.inputUid === '' ? 'none' : 'present'}`)
  const inputsOn = await hook.inputCount()
  run.rule('the route lists an input while engaged', inputsOn.current === 1, `current inputs ${inputsOn.current}`)

  // The song's own host must stay in the headset: the output is still the wired route.
  run.rule('the output is still the wired route', wiredPrecondition(routeOn).ok, wiredPrecondition(routeOn).reason)

  await hook.play()
  const adv0 = await advancing('engaged play')
  run.rule('the song position advances with the monitor engaged', adv0.ok, JSON.stringify({ moved: adv0.moved }))
  let peak = 0
  for (let i = 0; i < 40; i++) {
    peak = Math.max(peak, (await hook.status()).peak)
    await sleep(125)
  }
  run.rule('the voice peak is above zero', peak > 0, `peak ${peak.toExponential(2)} (read before gain and master)`)
  run.rule('quiet while playing', await quiet('play'))

  /* ---- M1 + M2: ten minutes, flat after warm-up, the queue ----------------- */
  const duration = (await hook.transport()).duration
  await dev.val(`__test.backend.setRegion({ start: 0, end: ${Math.max(1, duration - 1)} }, true).then(() => 1)`)
  const startedAt = Date.now()
  const samples = []
  const positions = []
  let hostFirst = null
  let hostLast = null
  let lastLog = 0
  let silentOk = true
  while (Date.now() - startedAt < RUN_MIN * 60000) {
    const t = Date.now() - startedAt
    const [st, tr] = [await hook.status(), await hook.transport()]
    samples.push({ t, running: st.running, missingFrames: st.missingFrames, droppedBlocks: st.droppedBlocks, peak: st.peak, queueMs: st.queueMs })
    positions.push(tr.position)
    if (!tr.playing) run.note('m1PausedAt', t)
    if (t >= WARMUP_S * 1000 && hostFirst === null) hostFirst = await hook.songHost()
    if (t - lastLog >= 30000) {
      lastLog = t
      silentOk = (await quiet('m1')) && silentOk
      if (!(await sameSession())) return finish(stop(EXIT.ERROR, 'the app reloaded its JS during M1 (Metro): the run is void'))
      log(`  M1 ${(t / 60000).toFixed(1)}/${RUN_MIN} min · missing ${st.missingFrames} dropped ${st.droppedBlocks} · queue ${st.queueMs.toFixed(1)} ms · position ${tr.position.toFixed(1)} s`)
    }
    await sleep(1800)
  }
  hostLast = await hook.songHost()
  const m1 = continuity(samples, WARMUP_S * 1000)
  run.rule(`M1: ${RUN_MIN} minutes, missingFrames and droppedBlocks flat after ${WARMUP_S} s`, m1.ok, `${m1.reason}${m1.ok ? '' : ''}`)
  const played = playedSeconds(positions)
  run.rule('M1: the song kept advancing the whole time', played >= RUN_MIN * 60 * 0.9, `${played.toFixed(0)} s of song in ${RUN_MIN * 60} s`)
  run.rule('M1: quiet throughout', silentOk)
  // The worst reading after warm-up decides; the median is reported beside it.
  const queues = samples.filter((s) => s.t >= WARMUP_S * 1000).map((s) => s.queueMs).filter((q) => q > 0).sort((a, b) => a - b)
  const median = queues.length ? queues[Math.floor(queues.length / 2)] : null
  const worst = queues.length ? queues[queues.length - 1] : null
  const m2 = queueWithinLimit(worst, 30)
  run.rule('M2: the reported queue is at or below 30 ms', m2.ok, `${m2.reason} (worst of ${queues.length} reads after warm-up; median ${median === null ? '?' : median.toFixed(1)} ms)`)
  run.note('m1', { ...m1, startedAt, minutes: RUN_MIN })
  run.note('m2', { worstQueueMs: worst, medianQueueMs: median, reads: queues.length })
  const hostCheck = noNewXruns(hostFirst, hostLast)
  run.rule('M1: the song host counters did not rise', hostCheck.ok, hostCheck.reason)
  await dev.val('__test.backend.setRegion(null, false).then(() => 1)')

  /* ---- toggle in mid-song survives ---------------------------------------- */
  await dev.val('Promise.resolve(__test.backend.seek(20)).then(() => 1)')
  await sleep(1500)
  const positionContinuous = async (label, toggle) => {
    const before = await hook.transport()
    const t0 = Date.now()
    await toggle()
    const settled = await until(() => hook.transport(), (tr) => tr && tr.playing === true, { timeoutMs: 20000, everyMs: 250 })
    const after = settled.value
    const elapsed = (Date.now() - t0) / 1000
    const ok = Boolean(after && settled.ok && /native/.test(String(after.kind)) && after.position >= before.position - 0.5 && after.position <= before.position + elapsed + 1.5)
    run.rule(`toggle mid-song survives (${label})`, ok, `position ${before.position.toFixed(1)} -> ${after ? after.position.toFixed(1) : '?'} s, ${elapsed.toFixed(1)} s later, playing ${after && after.playing}`)
    return ok
  }
  await positionContinuous('off', () => hook.setEnabled(false, false))
  await quiet('toggle off')
  await positionContinuous('on', () => hook.setEnabled(true, false))
  await quiet('toggle on')
  const reengaged = await hook.view()
  run.rule('the monitor is engaged again after the toggle', reengaged.engaged === true, JSON.stringify(reengaged))

  /* ---- toggle off while playing, twenty times, each followed by a Play ------ */
  let racesOk = 0
  const raceNotes = []
  for (let i = 0; i < TOGGLES; i++) {
    const immediate = i % 2 === 1
    const problems = []
    // Every toggle starts from an engaged monitor and a playing song, or the iteration proves nothing.
    const before = await hook.view()
    if (before.engaged !== true) problems.push(`not engaged before the toggle (${before.reason || 'no reason'})`)
    if (!(await hook.transport()).playing) await hook.play()
    let race = null
    if (immediate) {
      // The Play is issued in the same JS tick as the toggle, so it lands while the reopen is
      // in flight by construction; the time the toggle then takes is the window it landed in.
      await dev.ev(
        '(() => { const r = globalThis.__vmRace = { t0: Date.now(), toggleMs: null, play: null, playMs: null, error: null }; ' +
          'const vm = __test.voiceMonitor; ' +
          'vm.setEnabled(false, false).then(() => { r.toggleMs = Date.now() - r.t0 }, e => { r.error = String(e && e.message || e); r.toggleMs = -1 }); ' +
          'vm.play().then(o => { r.play = (o && o.outcome) || "none"; r.playMs = Date.now() - r.t0 }, e => { r.error = String(e && e.message || e); r.playMs = -1 }) })()'
      )
      const settled = await until(
        async () => JSON.parse(await dev.val('JSON.stringify(globalThis.__vmRace)')),
        (r) => r && r.toggleMs !== null && r.playMs !== null,
        { timeoutMs: 30000, everyMs: 150 }
      )
      race = settled.value
      if (!settled.ok) problems.push('the toggle and Play never settled')
      else if (race.error !== null) problems.push(`a call rejected: ${race.error}`)
    } else {
      await hook.setEnabled(false, false)
      await hook.pause()
      await sleep(300)
      await hook.play()
    }
    const started = await until(() => hook.transport(), (tr) => tr && tr.playing === true, { timeoutMs: 12000, everyMs: 200 })
    const adv = await advancing(`toggle ${i + 1}`, 2)
    if (!started.ok) problems.push('the Play never started')
    else if (!adv.ok) problems.push(`the song did not advance (${adv.moved})`)
    await quiet(`toggle ${i + 1}`)
    const again = await hook.setEnabled(true, false)
    if (again.engaged !== true) problems.push(`the monitor did not re-engage (${again.reason || 'no reason'})`)
    const ok = problems.length === 0
    if (ok) racesOk += 1
    raceNotes.push({ i: i + 1, immediate, ok, problems, moved: adv.moved, race })
    if (!ok) log(`  toggle ${i + 1} (${immediate ? 'immediate' : 'awaited'}): ${problems.join('; ')}`)
  }
  const windows = raceNotes.filter((n) => n.race && n.race.toggleMs > 0).map((n) => n.race.toggleMs)
  run.rule(
    `toggle off while playing ${TOGGLES} times, each followed by a Play that starts`,
    racesOk === TOGGLES,
    `${racesOk}/${TOGGLES} engaged before, started and advanced, and re-engaged after · ${windows.length} Plays issued while the toggle was in flight (reopen ${windows.length ? `${Math.min(...windows)}-${Math.max(...windows)}` : 'n/a'} ms)`
  )
  run.note('races', raceNotes)
  const engagedAfterRaces = await hook.view()
  run.rule('the monitor is engaged after the toggles', engagedAfterRaces.engaged === true, JSON.stringify(engagedAfterRaces))

  /* ---- background closes the input, the song plays on; foreground resumes --- */
  if (!(await hook.transport()).playing) await hook.play()
  const pidA = deviceTools.pidOfInstall(deviceId, mine.url)
  const away = await dev.background()
  await reattach()
  const gone = await until(() => hook.status(), (st) => st.running === false, { timeoutMs: 15000, everyMs: 400 })
  const viewBg = await hook.view()
  const inBackground = (await hook.facts()).appState
  run.rule('the app is in the background', inBackground === 'background', `AppState ${inBackground} · ${away.detail}`)
  run.rule('background closes the input (status().running false)', gone.ok && viewBg.engaged === false, JSON.stringify({ running: gone.value.running, reason: gone.value.reason, view: viewBg.reason }))
  const a = await hook.transport()
  await sleep(3000)
  await reattach()
  const b = await hook.transport()
  run.rule('the song keeps advancing in the background', b.playing === true && b.position - a.position > 1.5, `moved ${(b.position - a.position).toFixed(1)} s in 3 s`)
  const fore = await dev.foreground()
  await reattach()
  const back = await until(() => hook.view(), (v) => v && v.engaged === true, { timeoutMs: 25000, everyMs: 500 })
  const pidB = deviceTools.pidOfInstall(deviceId, mine.url)
  run.rule('foreground resumes monitoring', back.ok, JSON.stringify(back.value))
  run.rule('the same process throughout (no restart)', pidA !== null && pidA === pidB, `pid ${pidA} -> ${pidB} · ${fore.detail}`)
  const runningAgain = await hook.status()
  run.rule('status().running after foreground', runningAgain.running === true, JSON.stringify(runningAgain))
  run.rule('quiet after foreground', await quiet('foreground'))

  /* ---- M3: sixteen lanes at a changed tempo ------------------------------- */
  await hook.pause()
  await dev.ev('void __test.back()')
  await until(() => dev.val('__test.screen'), (screen) => screen === 'catalog' || screen === 'library' || screen !== 'player', { timeoutMs: 15000 })
  const opened16 = await openSong(SIXTEEN)
  run.rule('the sixteen-lane song opens on the native engine', /native/.test(String(opened16.marks.kind)), `kind ${opened16.marks.kind}`)
  // The lane count is what the backend reports, not what the staging script meant to write.
  const lanes16 = Number(await dev.val('__test.backend.getTrackStates().length'))
  run.rule('the backend reports 16 lanes for the sixteen-lane song', lanes16 === 16, `${lanes16} lanes`)
  await quiet('sixteen')
  await dev.ev(`__test.backend.setPitchTempo(0, ${TEMPO})`)
  const seekable = await until(() => dev.val('__test.backend.capabilities && __test.backend.capabilities.seek'), (ok) => ok === true || ok === 'true', { timeoutMs: 60000, everyMs: 500 })
  run.rule('the tempo change settled (the backend can seek again)', seekable.ok, `capabilities.seek ${seekable.value}`)
  if (!seekable.ok) return finish(stop(EXIT.FAIL, 'the tempo change never settled'))
  await hook.play()
  const view16 = await until(() => hook.view(), (v) => v && v.engaged === true, { timeoutMs: 20000 })
  run.rule('the monitor is engaged on the sixteen-lane song', view16.ok, JSON.stringify(view16.value))
  await quiet('sixteen playing')
  await sleep(10000)
  const host0 = await hook.songHost()
  await sleep(120000)
  const host1 = await hook.songHost()
  await quiet('sixteen after two minutes')
  const m3 = noNewXruns(host0, host1)
  const transport16 = await hook.transport()
  const rateOk = Boolean(host0 && host1 && Math.abs(host0.playbackRate - TEMPO) < 0.01 && Math.abs(host1.playbackRate - TEMPO) < 0.01)
  run.rule(`M3: the song host really runs at tempo x${TEMPO}`, rateOk, `playbackRate ${host0 && host0.playbackRate} -> ${host1 && host1.playbackRate}`)
  run.rule(`M3: no new xruns, 16 lanes at tempo x${TEMPO}`, m3.ok && transport16.playing === true && view16.ok && rateOk && lanes16 === 16, `${m3.reason} · state ${host1 && host1.state} · playing ${transport16.playing}`)
  run.note('m3', { before: host0, after: host1, lanes: lanes16, tempo: TEMPO })

  /* ---- Training afterwards opens its mic ------------------------------------ */
  await hook.pause()
  const training = await hook.trainingMic(3000)
  run.rule("Training's own microphone opens after the monitor and delivers audio windows", training.ok === true && training.windows > 0, JSON.stringify(training))
  const afterTraining = await hook.view()
  run.rule('the monitor is released while Training holds the input', afterTraining.engaged === false, JSON.stringify(afterTraining))
  const playback2 = await hook.verifyPlaybackSession()
  run.rule('the session is Playback / Default / 0 after Training', playback2.ok, playback2.error || 'verified')
  await hook.play()
  const adv2 = await advancing('play after training')
  run.rule('Play after Training starts and advances', adv2.ok, JSON.stringify({ moved: adv2.moved }))
  run.rule('quiet after Training', await quiet('training'))

  /* ---- switch off: the playback triple, no input unit ---------------------- */
  await hook.setEnabled(false, false)
  const off = await hook.view()
  const playback3 = await hook.verifyPlaybackSession()
  const idle = await hook.status()
  const inputsOff = await hook.inputCount()
  const routeOff = await hook.routeFacts()
  run.rule('switch off: the session reads Playback / Default / 0', playback3.ok, playback3.error || 'verified')
  run.rule('switch off: no input unit is open', idle.running === false && inputsOff.current === 0 && routeOff.inputUid === '', JSON.stringify({ running: idle.running, inputs: inputsOff.current, inputUid: routeOff.inputUid === '' ? '' : 'present' }))
  run.rule('switch off: the view is off and not engaged', off.enabled === false && off.engaged === false, JSON.stringify(off))
  const adv3 = await advancing('play after off')
  run.rule('the song plays on after the switch is off', adv3.ok, JSON.stringify({ moved: adv3.moved }))
  run.rule('quiet at the end', await quiet('end'))

  await hook.pause()
  return finish(null)
  } catch (error) {
    // Every way out goes through finish(): receipt, the monitor off and the gain back. A silence
    // failure is a verdict (FAIL); anything else is a harness error (ERROR).
    const quietFailure = error && error.quietFailure === true
    run.rule(quietFailure ? 'silent throughout' : 'the driver ran without a harness error', false, String((error && error.stack) || error).split('\n').slice(0, 3).join(' | '))
    return finish(stop(quietFailure ? EXIT.FAIL : EXIT.ERROR, quietFailure ? error.message : `harness error: ${error && error.message}`))
  }

  function finish(forced) {
    const code = run.finish()
    const final = forced !== null ? forced : code
    return cleanup(final)
  }
  async function cleanup(final) {
    // Hand the test bundle back as found. The monitor goes OFF first and is confirmed off; only then
    // is its gain restored, so a restored gain can never meet a monitor that is still able to engage.
    // With a microphone prompt pending (leavePending) nothing is touched: the gain stays at -36 dB.
    const bounded = (promise, ms) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), ms))])
    let monitorOff = false
    if (hook && !leavePending) {
      try {
        await bounded(hook.setEnabled(false, false), 30000)
        monitorOff = (await bounded(hook.status(), 10000)).running === false
      } catch {}
    }
    if (hook && monitorOff && gainBefore !== undefined && gainBefore !== null) {
      try { await hook.setGain(gainBefore, true) } catch {}
    } else if (hook && gainBefore !== undefined) {
      log(`monitor gain left at its minimum (${leavePending ? 'an engage is pending on the prompt' : 'the monitor could not be confirmed off'})`)
    }
    try { if (!leavePending && nativeBefore !== undefined) await dev.val(`__ps.setNative(${nativeBefore ? 'true' : 'false'}).then(() => 1)`) } catch {}
    try { await dev.detach() } catch {}
    process.exitCode = final
    return final
  }
})().catch((error) => {
  console.error(`voice-monitor-ios-device failed: ${error.stack || error.message}`)
  process.exitCode = EXIT.ERROR
})
