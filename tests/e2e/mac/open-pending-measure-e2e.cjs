/*
 * A song opens AND PLAYS while one lane's waveform is still being measured.
 *
 * The field report: a desktop open waited 11.8 s on one custom track's
 * waveform measure — a whole-file decode of a file that was still in the
 * cloud — before anything could be prepared or played, because the open
 * needed the measure's duration. The duration is in the file's header; the
 * waveform is a drawing. The open now waits for the headers (`lanes probed`)
 * and the drawing follows behind the graph's prepare (`lanes measured`).
 *
 * This driver holds the open to that, against the real app, without loading
 * the machine and without a timer deciding the verdict: it HOLDS one lane's
 * statistics in main (src/main/lane-measure-hold.ts — SINGZ_E2E_HOOKS=1 only)
 * for exactly as long as the checks below need, then lets them go.
 *
 *   1. With the lane's statistics held, the song still reaches `ready` with
 *      a duration, and the held request is parked at the core's door
 *      (`status().waiting >= 1`) — so the open did not merely win a race with
 *      a measure that had not started. The held lane is on screen, flagged
 *      `measuring`, with its length.
 *   2. Play starts the native graph and the song advances, while the lane is
 *      still held. This is the regression: before the change Play (indeed the
 *      open) could not happen until that measure returned.
 *   3. Once released — while the song is still playing — the lane's waveform arrives by itself: peaks at one
 *      bucket per millisecond, nonzero, a 96-bucket envelope, `measuring`
 *      cleared, and the lane's duration unchanged by the patch.
 *   4. main's log says so in order: a `lanes probed` line before the song was
 *      ready, a `lanes measured` line after the release, none refused, and no
 *      dsp warnings.
 *
 * Refuses to pass vacuously: no hook, no held request, no `measuring` lane,
 * no run.
 *
 * Prereqs: `npm run build`; the capture addon built for this tree
 * (`npm run capture:addon`); a six-lane project in the singer's library
 * (E2E_SONG, default "Deutschland"; E2E_PROJECTS_ROOT overrides the root;
 * E2E_HOLD_LANE picks the lane held, default "vocals"). Opens the project
 * read-only, and puts its files back in a `finally`, bytes and times. The app
 * runs on a scratch profile, so its lane-measure cache starts cold — a warm
 * cache would answer every lane at the probe and there would be nothing to
 * hold.
 *
 *   node tests/e2e/mac/open-pending-measure-e2e.cjs
 */
require('../../shared/watchdog.cjs').arm('open-pending-measure-e2e', { totalMinutes: 10 })

const { _electron } = require('playwright-core')
const { quietLaunch } = require('./quiet-launch.cjs')
const { assertOpenedProject, clickLibrarySong, libraryName } = require('./library-song.cjs')
const { holdProjects } = require('./project-hold.cjs')
const { existsSync } = require('node:fs')
const { join } = require('node:path')
const { scratchProfileEnv } = require('../../shared/scratch-profile.cjs')
const { homedir } = require('node:os')

const ROOT =
  process.env.E2E_PROJECTS_ROOT ??
  join(homedir(), 'Library/Mobile Documents/com~apple~CloudDocs/SingZ')
const SONG = process.env.E2E_SONG ?? 'Deutschland'
const HOLD_LANE = process.env.E2E_HOLD_LANE ?? 'vocals'
const SONG_DIR = join(ROOT, SONG)
const SONG_PJ = join(SONG_DIR, 'project.json')
const APP = join(__dirname, '..', '..', '..', 'out', 'main', 'index.js')
const val = (win, expr) => win.evaluate(`(${expr})`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const logSince = async (win, fromMs) =>
  (await val(win, 'window.singz.getLog()')).filter((x) => x.t >= fromMs)
const dspComplaints = (lines) =>
  lines
    .filter((x) => x.source === 'dsp' && (x.level === 'warn' || x.level === 'error'))
    .map((x) => x.line.slice(0, 160))

/** Poll from Node (not waitForFunction, which rides requestAnimationFrame and
 *  barely fires in the never-shown SINGZ_E2E_HIDDEN window). */
async function until(what, ms, probe) {
  const t0 = Date.now()
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await sleep(50)
  }
}

;(async () => {
  if (!existsSync(SONG_PJ)) throw new Error(`no project at ${SONG_PJ} — set E2E_SONG`)
  const backups = []
  const held = holdProjects([SONG_DIR], backups)
  const songName = libraryName(SONG_DIR)
  const fail = []
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [APP],
    env: {
      ...process.env, ...scratchProfileEnv({ projectsRoot: ROOT }),
      SINGZ_MUTE: '1',
      SINGZ_E2E_HIDDEN: '1',
      SINGZ_NO_SYNC: '1',
      SINGZ_E2E_HOOKS: '1'
    }
  })
  await quietLaunch(app)
  app.process().stderr?.on('data', (d) => process.stderr.write(`[app] ${d}`))
  const hook = (expr) => app.evaluate(`(() => { const h = globalThis.__singzLaneMeasureHold; return ${expr} })()`)
  try {
    const win = await app.firstWindow()
    await win.waitForLoadState('domcontentloaded')
    await win.waitForSelector('.lib-card', { timeout: 20000 })
    await win.waitForFunction(() => window.__test !== undefined, null, { timeout: 20000 })

    if ((await hook('h !== undefined')) !== true) {
      throw new Error('main has no lane-measure hold — was the app built from this tree, and SINGZ_E2E_HOOKS=1 set?')
    }
    // The singer's pause before the click: the addon warms 800 ms after mount.
    await until('the capture addon to load', 8000, async () =>
      (await val(win, 'window.singz.getLog()')).some((x) => /^native capture addon loaded/.test(x.line))
    ).catch(() => console.log('addon: not loaded within 8 s of the library — the open below pays for it'))

    // ── 1. The open, with the lane's statistics held ─────────────────────
    await hook(`h.hold(${JSON.stringify(HOLD_LANE)})`)
    const t0 = await clickLibrarySong(win, songName)
    await until('the song to become ready', 180000, async () => {
      const state = await val(win, '({ phase: __test?.phase, duration: __test?.engine?.duration ?? 0 })')
      return state.phase === 'ready' && state.duration > 0
    })
    const ready = Date.now() - t0
    await assertOpenedProject(win, { dir: SONG_DIR, name: songName, backups })
    console.log(`open: click → ready ${ready} ms, with ${HOLD_LANE}'s statistics held`)

    // The held request must really be parked at the core's door — the scan
    // starts behind the graph's prepare, so this takes the prepare's time.
    const parked = await until('the held statistics request to reach the core', 90000, async () => {
      const status = await hook('h.status()')
      return status.waiting >= 1 ? status : null
    }).catch((e) => {
      fail.push(`${e.message} — the open never asked for the lane's statistics, or asked before the hold`)
      return null
    })
    if (parked) console.log(`  held: ${JSON.stringify(parked)}`)

    const lanes = await val(
      win,
      `__test.tracks.map((t) => ({
         id: t.id, duration: t.duration, peaks: t.peaks.length, measuring: t.measuring === true,
         resident: __test.engine.getTrackBuffer(t.id) !== null
       }))`
    )
    console.log(`  lanes: ${lanes.map((l) => `${l.id}${l.measuring ? '(measuring)' : ''}`).join(' ')}`)
    if (lanes.length < 4) fail.push(`only ${lanes.length} lanes — expected a six-lane song`)
    const heldLane = lanes.find((l) => l.id === HOLD_LANE)
    if (!heldLane) fail.push(`no ${HOLD_LANE} lane on screen — set E2E_HOLD_LANE to one the song has`)
    else {
      if (!heldLane.measuring) fail.push(`${HOLD_LANE} is not flagged measuring while its statistics are held`)
      if (!(heldLane.duration > 0)) fail.push(`${HOLD_LANE} has no duration while held`)
    }
    for (const lane of lanes) if (lane.resident) fail.push(`${lane.id} has decoded samples in the renderer`)
    const durationHeld = heldLane?.duration

    // ── 2. Play, while it is still held ──────────────────────────────────
    await sleep(1500) // let the prepare-ahead land, as a singer's pause would
    await win.click('button.play')
    await win.waitForFunction(() => __test?.playing === true && __test?.engine?.playing === true, null, { timeout: 30000 })
    const p0 = await val(win, '__test.engine.position')
    await sleep(1500)
    const p1 = await val(win, '__test.engine.position')
    const status = await val(win, 'window.singz.desktopPlaybackStatus()')
    console.log(`  play: native state ${status?.state ?? 'n/a'} · transport ${status?.transportState ?? 'n/a'} · position ${p0.toFixed(2)} → ${p1.toFixed(2)}`)
    if (!(p1 > p0 + 0.5)) fail.push(`the song did not advance while a lane was held (${p0} → ${p1})`)
    if (status?.state !== 'running' || status?.transportState !== 'playing') {
      fail.push(`native playback is not playing (${status?.state} / ${status?.transportState})`)
    }
    const stillHeld = await hook('h.status()')
    if (stillHeld.waiting < 1) fail.push('the hold released during Play — the song did not play over a pending measure')

    // ── 3. Release WHILE PLAYING: the drawing arrives by itself ──────────
    // The statistics scan reads the lane's file while the native graph is
    // playing it — the two must not disturb each other: the song keeps
    // advancing and the log stays free of dsp warnings (checked below).
    const releasedAt = Date.now()
    const pr = await val(win, '__test.engine.position')
    await hook('h.release()')
    const picture = await until(`${HOLD_LANE}'s waveform to arrive`, 120000, async () => {
      const lane = await val(
        win,
        `(() => {
           const t = __test.tracks.find((x) => x.id === ${JSON.stringify(HOLD_LANE)})
           return t ? { measuring: t.measuring === true, duration: t.duration, peaks: t.peaks.length,
                        nonZero: Array.prototype.some.call(t.peaks, (v) => v > 0),
                        envelope: t.envelope ? t.envelope.length : 0 } : null
         })()`
      )
      return lane && !lane.measuring ? lane : null
    }).catch((e) => {
      fail.push(e.message)
      return null
    })
    if (picture) {
      console.log(`  waveform: ${Date.now() - releasedAt} ms after release · ${picture.peaks} buckets · envelope ${picture.envelope}`)
      if (picture.peaks < Math.max(2400, Math.round(picture.duration * 1000) - 1)) {
        fail.push(`${HOLD_LANE} has ${picture.peaks} peak buckets for ${picture.duration.toFixed(1)} s`)
      }
      if (!picture.nonZero) fail.push(`${HOLD_LANE}'s peaks are all zero after release`)
      if (picture.envelope !== 96) fail.push(`${HOLD_LANE}'s envelope has ${picture.envelope} buckets, not 96`)
      if (durationHeld !== undefined && Math.abs(picture.duration - durationHeld) > 1e-9) {
        fail.push(`the late patch moved ${HOLD_LANE}'s duration: ${durationHeld} → ${picture.duration}`)
      }
    }
    // The whole song's pictures, once every statistics group has landed.
    await until('every lane to have its picture', 120000, async () =>
      (await val(win, '__test.tracks.every((t) => t.measuring !== true)')) === true
    ).catch((e) => fail.push(e.message))
    const stillPlaying = await val(win, '__test.engine.playing === true')
    const pe = await val(win, '__test.engine.position')
    console.log(`  playing through the scan: position ${pr.toFixed(2)} → ${pe.toFixed(2)} (${Date.now() - releasedAt} ms)`)
    if (!stillPlaying) fail.push('the song stopped playing while the statistics were measured')
    if (!(pe > pr + (Date.now() - releasedAt) / 1000 * 0.5)) fail.push(`the song stalled while the statistics were measured (${pr} → ${pe})`)
    await val(win, '__test.engine.pause()')
    await win.waitForFunction(() => __test?.engine?.playing === false, null, { timeout: 10000 })

    // ── 4. The log has the last word ─────────────────────────────────────
    const lines = await logSince(win, t0)
    const dsp = lines.filter((x) => x.source === 'dsp')
    const probed = dsp.find((x) => /^lanes probed · \d+ lanes · \d+ ms/.test(x.line))
    const measured = dsp.find((x) => /^lanes measured · \d+ lanes · \d+ ms/.test(x.line) && x.t >= releasedAt)
    for (const x of dsp.filter((l) => /^lanes (probed|measured)/.test(l.line))) {
      console.log(`  +${String(x.t - t0).padStart(6)} ms  ${x.line.slice(0, 150)}`)
    }
    // One open, one graph (#184). A second `preparing graph`, or the open's own
    // generation unloaded after it, is the standing graph thrown away and built
    // again — what a no-op setting arriving after the open used to cost.
    const graphs = dsp.filter((x) => /^preparing graph/.test(x.line))
    console.log(`  graph builds since the click: ${graphs.length}`)
    if (graphs.length !== 1) fail.push(`the open built ${graphs.length} graphs — one expected (a prepared graph was discarded and rebuilt)`)
    const unloaded = dsp.find((x) => /^unload · generation 1\b/.test(x.line))
    if (unloaded) fail.push(`the open's graph was unloaded ${unloaded.t - t0} ms after the click: ${unloaded.line}`)
    if (!probed) fail.push('no "lanes probed" line — the open did not probe the headers')
    else if (probed.t - t0 > ready) fail.push('the probe landed after the song was ready')
    if (!measured) fail.push('no "lanes measured" line after the release — the statistics never ran')
    const refused = dsp.find((x) => /^lanes (probed|measured) · .*(refused|decoding instead|failed)/.test(x.line))
    if (refused) fail.push(`the measure refused something: ${refused.line}`)
    const complaints = dspComplaints(lines)
    if (complaints.length) fail.push(`${complaints.length} dsp warning(s)/error(s): ${complaints[0]}`)
  } finally {
    await app.close().catch(() => {})
    for (const problem of held.putBack()) fail.push(`library not left as found: ${problem}`)
  }

  if (fail.length) {
    console.log('FAIL:', fail.join('; '))
    process.exit(1)
  }
  console.log('PASS')
  process.exit(0)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
