/**
 * The decisions the voice-monitor drivers make (mobile/tests/voice-monitor/logic.cjs).
 * Each rule is shown to reject the wrong answer: a driver check that passes on a
 * speaker, on a counter that grew or on a loud song is not a check.
 */
const {
  EXIT,
  wiredPrecondition,
  continuity,
  playedSeconds,
  queueWithinLimit,
  noNewXruns,
  silent,
  speakerRefused,
  noLeaseNoCapture
} = require('../tests/voice-monitor/logic.cjs')

describe('wired precondition', () => {
  it('accepts a wired headset route', () => {
    expect(wiredPrecondition({ output: 'Headphones', inputUid: '', refusal: '' }).ok).toBe(true)
    expect(wiredPrecondition({ output: 'USBAudio', inputUid: '', refusal: '' }).ok).toBe(true)
    expect(wiredPrecondition({ output: 'LineOut', inputUid: '', refusal: '' }).ok).toBe(true)
  })

  it('rejects the built-in speaker with its reason', () => {
    const verdict = wiredPrecondition({ output: 'Speaker', inputUid: '', refusal: 'route-speaker' })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('route-speaker')
  })

  it('rejects wireless routes and unknown ports', () => {
    expect(wiredPrecondition({ output: 'BluetoothA2DPOutput', inputUid: '', refusal: 'route-bluetooth' }).ok).toBe(false)
    expect(wiredPrecondition({ output: 'CarAudio', inputUid: '', refusal: 'route-car' }).ok).toBe(false)
    expect(wiredPrecondition({ output: '', inputUid: '', refusal: 'route-unknown' }).ok).toBe(false)
  })

  it('does not pass on a speaker even when the policy answer is empty (a loosened gate)', () => {
    // The sim control: the policy is scratch-changed to allow the speaker. The port type still fails the check.
    const verdict = wiredPrecondition({ output: 'Speaker', inputUid: '', refusal: '' })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('Speaker')
  })

  it('rejects a missing reading', () => {
    expect(wiredPrecondition(null).ok).toBe(false)
    expect(wiredPrecondition(undefined).ok).toBe(false)
  })
})

describe('M1 continuity', () => {
  const flat = Array.from({ length: 40 }, (_, i) => ({ t: i * 2000, running: true, missingFrames: 3, droppedBlocks: 1 }))

  it('passes when the counters are flat after warm-up, even if they moved before it', () => {
    const rows = flat.map((s) => (s.t < 20000 ? { ...s, missingFrames: s.t / 2000, droppedBlocks: 0 } : s))
    expect(continuity(rows, 20000).ok).toBe(true)
  })

  it('rejects a missing history frame after warm-up', () => {
    const rows = flat.map((s) => (s.t >= 50000 ? { ...s, missingFrames: 4 } : s))
    const verdict = continuity(rows, 20000)
    expect(verdict.ok).toBe(false)
    expect(verdict.missing).toBe(1)
  })

  it('rejects a dropped block after warm-up', () => {
    const rows = flat.map((s) => (s.t >= 70000 ? { ...s, droppedBlocks: 2 } : s))
    expect(continuity(rows, 20000).ok).toBe(false)
  })

  it('rejects a monitor that stopped running', () => {
    const rows = flat.map((s) => (s.t >= 60000 ? { ...s, running: false } : s))
    const verdict = continuity(rows, 20000)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('stopped')
  })

  it('rejects a window with too few samples to say anything', () => {
    expect(continuity(flat.slice(0, 3), 20000).ok).toBe(false)
    expect(continuity([], 20000).ok).toBe(false)
  })
})

describe('played seconds', () => {
  it('counts forward steps, not a loop wrap or a seek', () => {
    expect(playedSeconds([0, 2, 4, 6])).toBe(6)
    expect(playedSeconds([100, 102, 0, 2])).toBe(4) // the wrap back to 0 is not subtracted
    expect(playedSeconds([0, 2, 60, 62])).toBe(4) // the jump of 58 s is a seek, not playing
  })

  it('is zero for a song that did not move', () => {
    expect(playedSeconds([5, 5, 5])).toBe(0)
  })
})

describe('M2 queue', () => {
  it('accepts a queue at or below 30 ms', () => {
    expect(queueWithinLimit(12.5).ok).toBe(true)
    expect(queueWithinLimit(30).ok).toBe(true)
  })

  it('rejects a queue above 30 ms and a missing figure', () => {
    expect(queueWithinLimit(30.1).ok).toBe(false)
    expect(queueWithinLimit(64).ok).toBe(false)
    expect(queueWithinLimit(0).ok).toBe(false)
    expect(queueWithinLimit(undefined).ok).toBe(false)
    expect(queueWithinLimit(NaN).ok).toBe(false)
  })
})

describe('M3 song host counters', () => {
  const base = { xruns: 2, deadlineMisses: 0, renderFailures: 0 }

  it('accepts counters that did not rise', () => {
    expect(noNewXruns(base, { ...base }).ok).toBe(true)
  })

  it('rejects a new xrun, a deadline miss or a render failure', () => {
    expect(noNewXruns(base, { ...base, xruns: 3 }).ok).toBe(false)
    expect(noNewXruns(base, { ...base, deadlineMisses: 1 }).ok).toBe(false)
    expect(noNewXruns(base, { ...base, renderFailures: 1 }).ok).toBe(false)
  })

  it('rejects unreadable counters', () => {
    expect(noNewXruns(null, base).ok).toBe(false)
    expect(noNewXruns(base, { xruns: 2 }).ok).toBe(false)
  })
})

describe('silence', () => {
  const quiet = { backendMaster: 0, sessionMaster: 0 }

  it('accepts a zero master with the monitor at its minimum', () => {
    expect(silent(quiet, { gainDb: -36 }).ok).toBe(true)
  })

  it('rejects an audible song master on either side', () => {
    expect(silent({ backendMaster: 1, sessionMaster: 0 }, { gainDb: -36 }).ok).toBe(false)
    expect(silent({ backendMaster: 0, sessionMaster: 0.5 }, { gainDb: -36 }).ok).toBe(false)
    expect(silent({ backendMaster: 0, sessionMaster: null }, { gainDb: -36 }).ok).toBe(false)
  })

  it('rejects a monitor gain above its minimum', () => {
    const verdict = silent(quiet, { gainDb: -20 })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('-20')
  })

  it('rejects an unreadable state', () => {
    expect(silent(null, { gainDb: -36 }).ok).toBe(false)
  })
})

describe('speaker rows', () => {
  it('accepts the refusal the policy gives on a speaker route', () => {
    expect(speakerRefused({ refusal: 'route-speaker' }, { reason: 'route-speaker', available: false, engaged: false }).ok).toBe(true)
  })

  it('rejects an engaged or available switch and a different reason', () => {
    expect(speakerRefused({ refusal: 'route-speaker' }, { reason: 'route-speaker', available: true, engaged: false }).ok).toBe(false)
    expect(speakerRefused({ refusal: 'route-speaker' }, { reason: 'route-speaker', available: false, engaged: true }).ok).toBe(false)
    expect(speakerRefused({ refusal: 'route-speaker' }, { reason: 'legacy-song', available: false, engaged: false }).ok).toBe(false)
  })

  it('rejects a loosened gate: the module no longer refuses the speaker', () => {
    // The sim control: a speaker the policy lets through must fail this driver at its route assertion.
    expect(speakerRefused({ refusal: '' }, { reason: '', available: true, engaged: false }).ok).toBe(false)
  })

  it('rejects a missing view', () => {
    expect(speakerRefused({ refusal: 'route-speaker' }, null).ok).toBe(false)
  })
})

describe('no lease, no capture', () => {
  it('accepts a spy that saw nothing but end and setGain', () => {
    expect(noLeaseNoCapture({ installed: 'ok', counts: { 'VoiceMonitor.setGain': 1, 'VoiceMonitor.end': 1 } }).ok).toBe(true)
  })

  it('rejects any lease or capture attempt', () => {
    expect(noLeaseNoCapture({ installed: 'ok', counts: { 'VoiceMonitor.setMonitorLease': 1 } }).ok).toBe(false)
    expect(noLeaseNoCapture({ installed: 'ok', counts: { 'AudioInputSession.startCapture': 1 } }).ok).toBe(false)
    expect(noLeaseNoCapture({ installed: 'ok', counts: { 'VoiceMonitor.begin': 1 } }).ok).toBe(false)
  })

  it('is unread, not passed, when the spy could not be installed', () => {
    expect(noLeaseNoCapture({ installed: 'none', counts: {} }).ok).toBeNull()
  })
})

describe('exit codes', () => {
  it('keeps "needs a person" apart from failure', () => {
    expect(new Set(Object.values(EXIT)).size).toBe(Object.values(EXIT).length)
    expect(EXIT.PASS).toBe(0)
    for (const needs of [EXIT.NEEDS_UNLOCK, EXIT.NEEDS_HEADSET, EXIT.NEEDS_ALLOW]) {
      expect(needs).toBeGreaterThan(EXIT.ERROR)
    }
  })
})
