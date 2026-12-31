/*
 * The decisions of the voice-monitor drivers, kept pure so a unit test
 * (mobile/__tests__/voice-monitor-driver-logic.test.ts) can fail them: a driver
 * rule that cannot be shown to reject the wrong answer is not a rule.
 *
 * Nothing here talks to a device. The drivers read facts through the dev hooks
 * (`__test.voiceMonitor`, src/playback/voice-monitor-testhooks.ts) and hand them
 * to these functions.
 */

/** Exit codes shared by both drivers. A stop that needs a person is not a failure. */
const EXIT = {
  PASS: 0,
  FAIL: 1,
  /** The run could not be started or read (no device, no Metro, harness error). */
  ERROR: 2,
  /** The phone is locked, untrusted or in a state that refuses the launch. */
  NEEDS_UNLOCK: 10,
  /** No wired headset on the route: the precondition failed, visibly. */
  NEEDS_HEADSET: 11,
  /** The first microphone prompt is waiting for Allow on the phone. */
  NEEDS_ALLOW: 12
}

/** AVAudioSession output port types the phone gate lets through (ADR 0020 decision 2). */
const WIRED_OUTPUTS = new Set(['Headphones', 'LineOut', 'USBAudio'])

/**
 * Is the route a wired headset with an input? `facts` is the module's
 * `routeFacts()`: `{ output, inputUid, refusal }`. The refusal is the policy's own
 * answer and includes "no input", so it is required to be empty; the port type is
 * checked as well because an empty refusal on anything else (a built-in speaker the
 * policy was changed to allow) must not pass a wired-headset precondition.
 * `inputUid` is empty by design under the playback session, so it is not read.
 */
function wiredPrecondition(facts) {
  if (!facts || typeof facts !== 'object') return { ok: false, reason: 'the route could not be read' }
  const output = typeof facts.output === 'string' ? facts.output : ''
  const refusal = typeof facts.refusal === 'string' ? facts.refusal : ''
  if (refusal !== '') {
    return {
      ok: false,
      reason: `no wired headset on the route: output "${output || 'unknown'}" is refused (${refusal})`
    }
  }
  if (!WIRED_OUTPUTS.has(output)) {
    return {
      ok: false,
      reason: `the output "${output || 'unknown'}" is not a wired headphone, line-out or USB route`
    }
  }
  return { ok: true, reason: `wired route "${output}" with an input` }
}

/**
 * M1 (ADR 0020 decision 7): after a warm-up, the capture history must not miss a
 * frame and the monitor must not drop a block. `samples` are `{ t, running,
 * missingFrames, droppedBlocks }` with `t` in ms since the window opened.
 */
function continuity(samples, warmupMs) {
  const rows = (samples ?? []).filter((s) => s && typeof s.t === 'number')
  const after = rows.filter((s) => s.t >= warmupMs)
  if (after.length < 2) return { ok: false, reason: `fewer than two samples after the ${warmupMs} ms warm-up`, samples: after.length }
  const first = after[0]
  const stopped = after.find((s) => s.running !== true)
  const missing = Math.max(...after.map((s) => s.missingFrames)) - first.missingFrames
  const dropped = Math.max(...after.map((s) => s.droppedBlocks)) - first.droppedBlocks
  const spanMs = after[after.length - 1].t - first.t
  const ok = stopped === undefined && missing === 0 && dropped === 0
  return {
    ok,
    reason: ok
      ? `flat over ${(spanMs / 1000).toFixed(0)} s (${after.length} samples)`
      : stopped !== undefined
        ? `the monitor stopped at ${(stopped.t / 1000).toFixed(1)} s`
        : `missingFrames +${missing}, droppedBlocks +${dropped} after warm-up`,
    missing,
    dropped,
    spanMs,
    samples: after.length
  }
}

/**
 * Seconds of song played across a polled window. Positions can jump back (a loop
 * wrap) or forward (a seek); only forward steps no larger than `maxStepSec` count
 * as playing, so a wrap is not subtracted and a seek is not added.
 */
function playedSeconds(positions, maxStepSec = 5) {
  let played = 0
  for (let i = 1; i < positions.length; i++) {
    const step = positions[i] - positions[i - 1]
    if (step > 0 && step <= maxStepSec) played += step
  }
  return played
}

/** M2: the reported queue delay. */
function queueWithinLimit(queueMs, limitMs = 30) {
  if (typeof queueMs !== 'number' || !Number.isFinite(queueMs) || queueMs <= 0)
    return { ok: false, reason: `no queue figure reported (${queueMs})` }
  return queueMs <= limitMs
    ? { ok: true, reason: `${queueMs.toFixed(1)} ms at or below ${limitMs} ms` }
    : { ok: false, reason: `${queueMs.toFixed(1)} ms is above ${limitMs} ms (ADR 0020 decision 7: open package 8)` }
}

/** M3: the song host's own counters must not rise while the monitor runs. */
function noNewXruns(before, after) {
  if (!before || !after) return { ok: false, reason: 'the song host counters could not be read' }
  const keys = ['xruns', 'deadlineMisses', 'renderFailures']
  const grown = keys.filter((key) => typeof before[key] !== 'number' || typeof after[key] !== 'number' || after[key] > before[key])
  return grown.length === 0
    ? { ok: true, reason: `xruns ${before.xruns} -> ${after.xruns}, deadlineMisses ${before.deadlineMisses} -> ${after.deadlineMisses}` }
    : { ok: false, reason: grown.map((key) => `${key} ${before[key]} -> ${after[key]}`).join(', ') }
}

/**
 * Silence (PROJECT-RULES "Automated runs are silent"): the monitor at its minimum
 * and the song master at zero, as the backend and the native session both hold
 * them. `silence` is the hook's `silence()`; `view` the controller's view.
 */
function silent(silence, view, minGainDb = -36) {
  if (!silence) return { ok: false, reason: 'the master gain could not be read' }
  const master = [silence.backendMaster, silence.sessionMaster]
  if (master.some((m) => typeof m !== 'number' || m !== 0))
    return { ok: false, reason: `the song master is not zero (backend ${silence.backendMaster}, session ${silence.sessionMaster})` }
  if (view && typeof view.gainDb === 'number' && view.gainDb > minGainDb)
    return { ok: false, reason: `the monitor gain is ${view.gainDb} dB, not its minimum ${minGainDb} dB` }
  return { ok: true, reason: `master 0, monitor ${view ? view.gainDb : '?'} dB` }
}

/** The sim driver's "speaker" rows: what the view and the module must say on a route the gate refuses. */
function speakerRefused(facts, view) {
  const problems = []
  if (!facts || facts.refusal !== 'route-speaker') problems.push(`the module's refusal is "${facts ? facts.refusal : '?'}", not route-speaker`)
  if (!view) problems.push('the controller published no view')
  else {
    if (view.reason !== 'route-speaker') problems.push(`the view's reason is "${view.reason}"`)
    if (view.available !== false) problems.push('the switch is available')
    if (view.engaged !== false) problems.push('the monitor is engaged')
  }
  return problems.length === 0 ? { ok: true, reason: 'route-speaker: switch disabled, not engaged' } : { ok: false, reason: problems.join('; ') }
}

/** The modules the spy watched: any call here on a refused route means a lease or a capture was attempted. */
function noLeaseNoCapture(spy) {
  if (!spy || spy.installed !== 'ok') return { ok: null, reason: `spy not installed (${spy ? spy.installed : 'no reading'})` }
  const attempts = Object.entries(spy.counts || {}).filter(([name]) => !/\.(end|setGain)$/.test(name))
  return attempts.length === 0
    ? { ok: true, reason: 'no setMonitorLease, begin, acquireLease or startCapture call' }
    : { ok: false, reason: attempts.map(([name, n]) => `${name} x${n}`).join(', ') }
}

module.exports = {
  EXIT,
  WIRED_OUTPUTS,
  wiredPrecondition,
  continuity,
  playedSeconds,
  queueWithinLimit,
  noNewXruns,
  silent,
  speakerRefused,
  noLeaseNoCapture
}
