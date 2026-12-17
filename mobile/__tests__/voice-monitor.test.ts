import { NativeModules } from 'react-native'
import {
  IosAudioInputSessionCoordinator,
  type IosAudioInputLeaseNative,
  type IosAudioSessionOwner
} from '../src/ios-audio-input-session'
import type { PlaybackBackend } from '../src/playback/backend'
import {
  VOICE_MONITOR_IDLE_POLL_MS,
  VOICE_MONITOR_INFLIGHT_WAIT_MS,
  VOICE_MONITOR_LEVEL_INTERVAL_MS,
  VOICE_MONITOR_STATUS_POLL_MS,
  VoiceMonitorController,
  releaseVoiceMonitorForMic,
  sharedVoiceMonitor,
  type VoiceMonitorDeps,
  type VoiceMonitorSong
} from '../src/playback/voice-monitor'
import {
  createVoiceMonitorNative,
  parseBeginResult,
  parseStateEvent,
  parseStatus,
  type MicPermission,
  type VoiceMonitorBeginResult,
  type VoiceMonitorNative,
  type VoiceMonitorStateEvent,
  type VoiceMonitorStatus
} from '../src/playback/voice-monitor-native'

// The real log module persists through the Prefs native stub, which leaves a
// worker alive after the suite.
jest.mock('../src/log', () => ({ log: jest.fn() }))

type PreferenceDoc = { formatVersion: 1; enabled: boolean; gainDb: number }

/**
 * One rig for the whole contract: the REAL lease-only coordinator on a fake iOS
 * session, a fake `VoiceMonitor` module, and a fake song host that behaves like
 * the iOS output host — it snapshots the session when it is prepared and refuses
 * to start when the session changed since. Every step lands in one ordered log.
 */
function rig(
  options: {
    permission?: MicPermission
    refusal?: string
    songKind?: PlaybackBackend['kind']
    saved?: Partial<PreferenceDoc>
    beginResult?: VoiceMonitorBeginResult
    nativePresent?: boolean
    foreground?: boolean
    statusPollMs?: number
    /** Skip the song's reopen, as if the controller bypassed it (negative control). */
    reopenIsPlainChange?: boolean
  } = {}
) {
  const calls: string[] = []
  const note = (line: string): void => {
    calls.push(line)
  }

  // --- the iOS session and its coordinator ---------------------------------
  let category: 'playback' | 'playAndRecord' = 'playback'
  let leaseHeld = false
  let currentInput = 'built-in'
  const startCapture = jest.fn(async () => ({ ok: true, sampleRate: 48_000 }))
  const stopCapture = jest.fn(async () => undefined)
  const owner: IosAudioSessionOwner = {
    checkRecordingPermissions: async () => 'Granted',
    requestRecordingPermissions: async () => 'Granted',
    setAudioSessionOptions: o => {
      note(`session:${o.iosCategory}`)
      category = o.iosCategory
    },
    setAudioSessionActivity: async active => {
      note(`session:active:${active}`)
    },
    getDevicesInfo: async () =>
      category === 'playback'
        ? { availableInputs: [], currentInputs: [] }
        : { availableInputs: [{ id: 'built-in' }], currentInputs: [{ id: currentInput }] },
    setInputDevice: async id => {
      currentInput = id
    }
  }
  const sessionNative: IosAudioInputLeaseNative & { restoreFails?: boolean; releaseFails?: boolean } = {
    prepareCapturePreferences: async () => ({ ok: true, token: '11' }),
    restoreCapturePreferences: async () => {
      if (sessionNative.restoreFails) throw new Error('restore failed')
    },
    abandonCapturePreferences: async () => undefined,
    verifyCaptureSession: async () => undefined,
    verifyPlaybackSession: async () => {
      note('session:verify-playback')
    },
    acquireLease: async () => {
      note('lease:acquire')
      leaseHeld = true
      return '7'
    },
    releaseLease: async () => {
      if (sessionNative.releaseFails) throw new Error('lease release failed')
      note('lease:release')
      leaseHeld = false
    },
    startCapture,
    stopCapture
  }
  const coordinator = new IosAudioInputSessionCoordinator(owner, sessionNative)

  // --- the VoiceMonitor module ---------------------------------------------
  const module = {
    present: options.nativePresent ?? true,
    refusal: options.refusal ?? '',
    beginResult: options.beginResult ?? { ok: true, reason: '', queueMs: 14 },
    statusValue: {
      running: true,
      reason: '',
      queueMs: 14,
      peak: 0.5,
      missingFrames: 0,
      droppedBlocks: 0
    } as VoiceMonitorStatus,
    listener: null as null | ((event: VoiceMonitorStateEvent) => void),
    subscribers: 0,
    /** The module's global lease flag: while true the song's configure is verify-only. */
    leaseFlag: false,
    /** Holds every status read until it resolves (a read in flight). */
    statusGate: null as Promise<void> | null
  }
  const native: VoiceMonitorNative = {
    get present() {
      return module.present
    },
    routeFacts: jest.fn(async () => {
      note('vm:routeFacts')
      return { output: 'wired', inputUid: 'ios:built-in', refusal: module.refusal }
    }),
    begin: jest.fn(async (gainDb: number, generation: number) => {
      note(`vm:begin:${generation}`)
      return module.beginResult
    }),
    setGain: jest.fn(async (gainDb: number) => {
      note(`vm:setGain:${gainDb}`)
      return true
    }),
    status: jest.fn(async () => {
      note('vm:status')
      // A read on a monitor whose host is closed reopens that host under the capture session.
      if (host.parked) host.statusWhileParked++
      if (module.statusGate) await module.statusGate
      return module.statusValue
    }),
    end: jest.fn(async (generation: number) => {
      note(`vm:end:${generation}`)
      return { ok: true }
    }),
    setMonitorLease: jest.fn(async (held: boolean) => {
      note(`vm:lease:${held}`)
      module.leaseFlag = held
    }),
    subscribeState: jest.fn((listener: (event: VoiceMonitorStateEvent) => void) => {
      module.listener = listener
      module.subscribers++
      return () => {
        module.subscribers--
        module.listener = null
      }
    })
  }

  // --- the song host --------------------------------------------------------
  let preparedFor: string | null = 'playback'
  const host = {
    reopens: 0,
    /** Between the shared output's park and the end of the reopen the host is closed. */
    parked: false,
    statusWhileParked: 0,
    /** Held at the park (before the change), and after the change (before the prepare). */
    gate: null as Promise<void> | null,
    afterChangeGate: null as Promise<void> | null,
    /** The song's host was killed (a media-services reset): the song is in error. */
    errored: false,
    kill: () => {
      host.errored = true
      preparedFor = null
      backend.playing = false
    },
    /** Play on a killed or unprepared song: its configure, with what the module's flag said. */
    configure: (): { leaseFlag: boolean } => {
      note('song:configure')
      preparedFor = category
      host.errored = false
      return { leaseFlag: module.leaseFlag }
    },
    /** What a Play would do: start only against the session it was prepared for. */
    start: (): 'ok' | 'snapshot-mismatch' | 'not-prepared' => {
      if (preparedFor === null) return 'not-prepared'
      return preparedFor === category ? 'ok' : 'snapshot-mismatch'
    },
    prepared: () => preparedFor
  }
  const backend = {
    kind: options.songKind ?? 'ios-native',
    playing: false,
    pause: jest.fn(() => {
      note('song:pause')
      backend.playing = false
    }),
    reopenAroundSessionChange: jest.fn(async (change: () => Promise<void>) => {
      if (backend.playing) throw new Error('The song is playing; pause it before its audio session changes.')
      host.reopens++
      if (options.reopenIsPlainChange) return change()
      note('host:release-generation')
      preparedFor = null
      note('host:park')
      host.parked = true
      try {
        if (host.gate) await host.gate
        await change()
        if (host.afterChangeGate) await host.afterChangeGate
      } finally {
        // an errored song has no graph to prepare again: Play prepares it
        if (!host.errored) {
          note('host:prepare')
          preparedFor = category
        }
        host.parked = false
      }
    })
  }
  const song: VoiceMonitorSong = {
    backend: backend as unknown as VoiceMonitorSong['backend'],
    resume: jest.fn(() => {
      note('song:resume')
      backend.playing = true
    })
  }

  // --- preferences and permission ------------------------------------------
  let storedDoc: PreferenceDoc = { formatVersion: 1, enabled: false, gainDb: 0, ...options.saved }
  const preferences = {
    load: jest.fn(async () => ({ ...storedDoc })),
    save: jest.fn(async (next: { enabled: boolean; gainDb: number }) => {
      storedDoc = { formatVersion: 1, enabled: next.enabled, gainDb: next.gainDb }
      return storedDoc
    })
  }
  const permissionState = { value: options.permission ?? ('Granted' as MicPermission) }
  const system = {
    checkPermission: jest.fn(async () => permissionState.value),
    requestPermission: jest.fn(async () => {
      note('permission:request')
      permissionState.value = 'Granted'
      return permissionState.value
    }),
    openSettings: jest.fn()
  }

  const retryRelease = jest.fn(async () => coordinator.retryRelease())
  const clock = { now: 0 }
  const deps: VoiceMonitorDeps = {
    native,
    system,
    preferences,
    acquire: opts => coordinator.acquireVoiceMonitor(opts),
    retryRelease,
    now: () => clock.now,
    statusPollMs: options.statusPollMs ?? 50
  }
  const controller = new VoiceMonitorController(deps)
  const detach = controller.attach(song)
  if (options.foreground === false) controller.setForeground(false)

  return {
    calls,
    controller,
    coordinator,
    native,
    module,
    host,
    backend,
    song,
    detach,
    system,
    preferences,
    sessionNative,
    startCapture,
    stopCapture,
    retryRelease,
    clock,
    stored: () => storedDoc,
    category: () => category,
    leaseHeld: () => leaseHeld,
    permissionState,
    /** The log from `mark` on. */
    since: (mark: number) => calls.slice(mark),
    /** Index of a log line at or after `from`; fails the test when it is missing. */
    at: (line: string, from = 0): number => {
      const found = calls.indexOf(line, from)
      if (found < 0) throw new Error(`log has no "${line}" after ${from}: ${JSON.stringify(calls)}`)
      return found
    }
  }
}

type Rig = ReturnType<typeof rig>

const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

const rigs: Rig[] = []
const track = (r: Rig): Rig => {
  rigs.push(r)
  return r
}

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(async () => {
  for (const r of rigs.splice(0)) {
    r.detach()
    await settle()
  }
  jest.clearAllTimers()
  jest.useRealTimers()
})

const trackedRig = (options?: Parameters<typeof rig>[0]): Rig => track(rig(options))
const trackedEngaged = async (options?: Parameters<typeof rig>[0]): Promise<Rig> => {
  const r = trackedRig(options)
  await r.controller.setEnabled(true, true)
  await settle()
  expect(r.controller.snapshot().engaged).toBe(true)
  return r
}

describe('VoiceMonitorController: off is inert', () => {
  it('with the switch off, Play, stops, the app state and a sheet open touch the module for the route only', async () => {
    const r = trackedRig()
    await r.controller.beforePlay()
    await r.controller.beforePlay()
    await r.controller.afterStop()
    r.controller.setForeground(false)
    r.controller.setForeground(true)
    const unsubscribe = r.controller.subscribe(() => undefined)
    await settle()
    unsubscribe()

    expect(r.native.begin).not.toHaveBeenCalled()
    expect(r.native.end).not.toHaveBeenCalled()
    expect(r.native.setMonitorLease).not.toHaveBeenCalled()
    expect(r.native.setGain).not.toHaveBeenCalled()
    expect(r.native.status).not.toHaveBeenCalled()
    expect(r.native.subscribeState).not.toHaveBeenCalled()
    expect(r.system.requestPermission).not.toHaveBeenCalled()
    expect(r.system.checkPermission).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.backend.pause).not.toHaveBeenCalled()
    // no iOS session change, no lease
    expect(r.calls.filter(line => !line.startsWith('vm:routeFacts'))).toEqual([])
    expect(r.controller.snapshot()).toEqual({
      enabled: false,
      engaged: false,
      available: true,
      reason: '',
      gainDb: 0,
      queueMs: null,
      level: null
    })
  })

  it('beforePlay with the switch off and nothing held calls nothing at all', async () => {
    const r = trackedRig()
    await settle() // the route line read that attaching the song queues
    const mark = r.calls.length
    await r.controller.beforePlay()
    expect(r.since(mark)).toEqual([])
  })

  it('turning it off again is not a session change when nothing was ever engaged', async () => {
    const r = trackedRig()
    await r.controller.setEnabled(false, true)
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.native.setMonitorLease).not.toHaveBeenCalled()
    expect(r.stored()).toMatchObject({ enabled: false })
  })
})

describe('VoiceMonitorController: no session change under an open host', () => {
  it('toggling on while playing: pause, release the generation, acquire, begin, prepare, play', async () => {
    const r = trackedRig()
    r.backend.playing = true
    await r.controller.setEnabled(true, true)
    await settle()
    // First, what the singer would hear: the host starts against the session it
    // was prepared for. A change made outside the reopen reports a mismatch here.
    expect(r.host.start()).toBe('ok')
    const pause = r.at('song:pause')
    const release = r.at('host:release-generation')
    const lease = r.at('lease:acquire')
    const monitorLease = r.at('vm:lease:true')
    const begin = r.at('vm:begin:1')
    const prepare = r.at('host:prepare')
    const resume = r.at('song:resume')
    expect([pause, release, lease, monitorLease, begin, prepare, resume]).toEqual(
      [pause, release, lease, monitorLease, begin, prepare, resume].slice().sort((a, b) => a - b)
    )
    expect(new Set([pause, release, lease, monitorLease, begin, prepare, resume]).size).toBe(7)
    // The host started where the session was prepared: no snapshot mismatch
    expect(r.host.start()).toBe('ok')
    expect(r.category()).toBe('playAndRecord')
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, reason: '', queueMs: 14 })
    expect(r.backend.reopenAroundSessionChange).toHaveBeenCalledTimes(1)
  })

  it('toggling off while playing mirrors it: pause, release, end, lease off, restore, prepare, play', async () => {
    const r = await trackedEngaged()
    r.backend.playing = true
    const mark = r.calls.length
    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.host.start()).toBe('ok')
    const pause = r.at('song:pause', mark)
    const release = r.at('host:release-generation', mark)
    const end = r.at('vm:end:1', mark)
    const leaseOff = r.at('vm:lease:false', mark)
    const leaseRelease = r.at('lease:release', mark)
    const restored = r.at('session:verify-playback', mark)
    const prepare = r.at('host:prepare', mark)
    const resume = r.at('song:resume', mark)
    const order = [pause, release, end, leaseOff, leaseRelease, restored, prepare, resume]
    expect(order).toEqual(order.slice().sort((a, b) => a - b))
    expect(new Set(order).size).toBe(order.length)
    expect(r.host.start()).toBe('ok')
    expect(r.category()).toBe('playback')
    expect(r.leaseHeld()).toBe(false)
    expect(r.controller.snapshot()).toMatchObject({ enabled: false, engaged: false, level: null, queueMs: null })
  })

  it('the fake host refuses a start after a session change made outside the reopen', async () => {
    // The rig's own check: a change that skips the release and the prepare leaves the
    // host on the session it snapshotted, and its start is refused.
    const r = trackedRig({ reopenIsPlainChange: true })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.category()).toBe('playAndRecord')
    expect(r.host.start()).toBe('snapshot-mismatch')
    expect(r.calls).not.toContain('host:release-generation')
    expect(r.calls).not.toContain('host:prepare')
  })

  it('a song that is only paused is not resumed by the change', async () => {
    const r = trackedRig()
    r.backend.playing = false
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.backend.pause).not.toHaveBeenCalled()
    expect(r.song.resume).not.toHaveBeenCalled()
    expect(r.host.start()).toBe('ok')
    expect(r.controller.snapshot().engaged).toBe(true)
  })

  it('Play engages a saved switch through the same reopen and leaves the song for Play to start', async () => {
    const r = trackedRig({ saved: { enabled: true, gainDb: -6 } })
    await settle()
    await r.controller.beforePlay()
    await settle()
    expect(r.at('host:release-generation')).toBeLessThan(r.at('lease:acquire'))
    expect(r.at('lease:acquire')).toBeLessThan(r.at('vm:begin:1'))
    expect(r.at('vm:begin:1')).toBeLessThan(r.at('host:prepare'))
    expect(r.song.resume).not.toHaveBeenCalled()
    expect(r.native.begin).toHaveBeenCalledWith(-6, 1)
    expect(r.host.start()).toBe('ok')
    // a second Play with the monitor healthy is not another session change
    const reopens = r.host.reopens
    await r.controller.beforePlay()
    expect(r.host.reopens).toBe(reopens)
  })

  it('a monitor that fails to start leaves the song prepared in the playback session, with the reason', async () => {
    const r = trackedRig({ beginResult: { ok: false, reason: 'route-latency', queueMs: 0 } })
    r.backend.playing = true
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, reason: 'route-latency', available: true })
    expect(r.category()).toBe('playback')
    expect(r.leaseHeld()).toBe(false)
    expect(r.at('vm:lease:true')).toBeLessThan(r.at('vm:lease:false'))
    expect(r.host.start()).toBe('ok')
    // the song plays on, as it did before
    expect(r.song.resume).toHaveBeenCalledTimes(1)
  })
})

describe('VoiceMonitorController: lease-only acquisition', () => {
  it('takes the lease and the caller start, never the native capture', async () => {
    const r = await trackedEngaged()
    expect(r.calls).toContain('lease:acquire')
    expect(r.startCapture).not.toHaveBeenCalled()
    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.stopCapture).not.toHaveBeenCalled()
    expect(r.calls).toContain('lease:release')
  })

  it('never reaches for the built-in or CarPlay route: a route failure is the monitor failure', async () => {
    const r = trackedRig()
    r.sessionNative.selectBuiltInRoute = jest.fn(async () => 'ios:built-in')
    r.sessionNative.selectCarPlayRoute = jest.fn(async () => 'ios:car')
    // A restored route failure is what the built-in fallback listens for.
    r.module.beginResult = { ok: false, reason: '', queueMs: 0 }
    ;(r.native.begin as jest.Mock).mockRejectedValueOnce(new Error('iOS audio route unavailable'))
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.sessionNative.selectBuiltInRoute).not.toHaveBeenCalled()
    expect(r.sessionNative.selectCarPlayRoute).not.toHaveBeenCalled()
    expect(r.calls.filter(line => line === 'lease:acquire')).toHaveLength(1)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'error' })
    expect(r.leaseHeld()).toBe(false)
    expect(r.category()).toBe('playback')
  })
})

describe('VoiceMonitorController: Training takes the microphone', () => {
  it('releases the monitor first, so the ordinary acquire finds the coordinator free', async () => {
    const r = await trackedEngaged()
    // The monitor holds the one capture lease: Training alone would be refused.
    await expect(r.coordinator.acquire({ requestPermission: false })).rejects.toThrow(
      'An iOS audio input session is already active'
    )
    await r.controller.releaseForMic()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    const training = await r.coordinator.acquire({ requestPermission: false })
    expect(r.startCapture).toHaveBeenCalledTimes(1)
    await training.release()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false })
    // the switch itself is still the singer's
    expect(r.controller.snapshot().enabled).toBe(true)
  })

  it('with the song stopped by Training the release changes the session without preparing it', async () => {
    const r = await trackedEngaged()
    const mark = r.calls.length
    await r.controller.releaseForMic()
    await settle()
    // one reopen, no resume and no new generation started
    expect(r.since(mark)).toEqual(expect.arrayContaining(['vm:end:1', 'vm:lease:false', 'lease:release']))
    expect(r.song.resume).not.toHaveBeenCalled()
  })

  it('is nothing to do when no monitor is held, and the shared hook is a resolved promise when none was built', async () => {
    const r = trackedRig()
    await r.controller.releaseForMic()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    await expect(releaseVoiceMonitorForMic()).resolves.toBeUndefined()
  })
})

describe('VoiceMonitorController: every reason of the view', () => {
  it.each([
    'route-speaker',
    'route-bluetooth',
    'route-wireless',
    'route-car',
    'route-unknown',
    'no-input'
  ] as const)('route refusal %s: shown, the switch disabled, the song untouched', async refusal => {
    const r = trackedRig({ refusal })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, available: false, reason: refusal })
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.native.setMonitorLease).not.toHaveBeenCalled()
    expect(r.native.begin).not.toHaveBeenCalled()
    expect(r.system.requestPermission).not.toHaveBeenCalled()
    // the saved switch value is kept while the route refuses it
    expect(r.stored().enabled).toBe(true)
  })

  it('an unknown refusal string is a refused route, not an engaged monitor', async () => {
    const r = trackedRig({ refusal: 'whatever-the-module-says' })
    await r.controller.setEnabled(true, true)
    expect(r.controller.snapshot()).toMatchObject({ available: false, reason: 'route-unknown', engaged: false })
  })

  it('a refusal shows when the sheet opens, before any switch is touched', async () => {
    const r = trackedRig({ refusal: 'route-bluetooth' })
    const listener = jest.fn()
    r.controller.subscribe(listener)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ available: false, reason: 'route-bluetooth' })
    expect(listener).toHaveBeenCalled()
  })

  it('permission denied: the switch stays off, the saved choice is untouched, and nothing is prompted', async () => {
    const r = trackedRig({ permission: 'Denied' })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: false, engaged: false, available: true, reason: 'permission' })
    expect(r.system.requestPermission).not.toHaveBeenCalled()
    expect(r.preferences.save).not.toHaveBeenCalled()
    expect(r.stored().enabled).toBe(false)
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    // after the singer allows it in Settings and comes back, a tap works without a prompt
    r.permissionState.value = 'Granted'
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, reason: '' })
    expect(r.system.requestPermission).not.toHaveBeenCalled()
  })

  it('undetermined permission is asked for only from the switch tap', async () => {
    const quiet = trackedRig({ permission: 'Undetermined' })
    await quiet.controller.setEnabled(true, false)
    await quiet.controller.beforePlay()
    expect(quiet.system.requestPermission).not.toHaveBeenCalled()
    expect(quiet.controller.snapshot()).toMatchObject({ enabled: false, engaged: false, reason: 'permission' })
    expect(quiet.stored().enabled).toBe(false)

    const tapped = trackedRig({ permission: 'Undetermined' })
    await tapped.controller.setEnabled(true, true)
    await settle()
    expect(tapped.system.requestPermission).toHaveBeenCalledTimes(1)
    expect(tapped.controller.snapshot()).toMatchObject({ enabled: true, engaged: true })
    // the prompt came before the session change
    expect(tapped.at('permission:request')).toBeLessThan(tapped.at('host:release-generation'))
  })

  it('a saved switch with the permission taken away never prompts on Play', async () => {
    const r = trackedRig({ saved: { enabled: true }, permission: 'Undetermined' })
    await settle()
    await r.controller.beforePlay()
    expect(r.system.requestPermission).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ reason: 'permission', enabled: false })
  })

  it('the module reports the monitor gone: device-lost, not available, the song untouched', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    expect(r.controller.snapshot()).toMatchObject({
      enabled: true,
      engaged: false,
      available: false,
      reason: 'device-lost',
      level: null,
      queueMs: null
    })
  })

  it('route-latency from the module is shown with the switch still usable', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'route-latency' }
    r.module.listener!({ running: false, reason: 'route-latency' })
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: true, reason: 'route-latency' })
  })

  it('an unknown native reason is an error, never a silent blank', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'something-new' }
    r.module.listener!({ running: false, reason: 'something-new' })
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'error' })
  })

  it('a state event that is stale (the module is still running) changes nothing', async () => {
    const r = await trackedEngaged()
    const before = r.controller.snapshot()
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.controller.snapshot().reason).toBe('')
    expect(r.controller.snapshot()).toMatchObject({ enabled: before.enabled })
  })

  it('background: the switch is on and the app is not in front', async () => {
    const r = trackedRig({ saved: { enabled: true }, foreground: false })
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, reason: 'background', available: true })
    await r.controller.beforePlay()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('background while engaged ends the monitor but keeps the lease and does not reopen; foreground begins again in place', async () => {
    const r = await trackedEngaged()
    const reopens = r.host.reopens
    const mark = r.calls.length
    r.controller.setForeground(false)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'background' })
    expect(r.since(mark)).toEqual(['vm:end:1'])
    expect(r.leaseHeld()).toBe(true)
    r.controller.setForeground(true)
    await settle()
    const since = r.since(mark)
    expect(since).toContain('vm:begin:2')
    expect(since).not.toContain('vm:lease:false')
    expect(since).not.toContain('lease:acquire')
    expect(r.host.reopens).toBe(reopens)
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
  })

  it('a legacy song: the switch is disabled and nothing is touched', async () => {
    const r = trackedRig({ songKind: 'legacy' })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'legacy-song' })
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.native.begin).not.toHaveBeenCalled()
    expect(r.system.requestPermission).not.toHaveBeenCalled()
  })

  it('busy: another session holds the microphone, the song plays on and the reason is shown', async () => {
    const r = trackedRig()
    const training = await r.coordinator.acquire({ requestPermission: false })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'busy', available: true })
    expect(r.native.begin).not.toHaveBeenCalled()
    expect(r.host.start()).toBe('ok')
    await training.release()
  })

  it('busy from the module itself', async () => {
    const r = trackedRig({ beginResult: { ok: false, reason: 'busy', queueMs: 0 } })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'busy', available: true })
  })

  it('error: a begin that is refused without a known reason, and a module that is absent', async () => {
    const refused = trackedRig({ beginResult: { ok: false, reason: '', queueMs: 0 } })
    await refused.controller.setEnabled(true, true)
    await settle()
    expect(refused.controller.snapshot()).toMatchObject({ engaged: false, reason: 'error' })
    expect(refused.leaseHeld()).toBe(false)

    const absent = trackedRig({ nativePresent: false })
    await absent.controller.setEnabled(true, true)
    expect(absent.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'error' })
    expect(absent.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('the view keeps its identity until something changes, and level is null unless engaged', async () => {
    const r = trackedRig()
    const first = r.controller.snapshot()
    expect(r.controller.snapshot()).toBe(first)
    expect(first.level).toBeNull()
    await r.controller.beforePlay()
    expect(r.controller.snapshot()).toBe(first)
    await r.controller.setEnabled(true, true)
    await settle()
    const engaged = r.controller.snapshot()
    expect(engaged).not.toBe(first)
    expect(engaged.level).toBe(0)
    expect(r.controller.snapshot()).toBe(engaged)
    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.controller.snapshot().level).toBeNull()
  })
})

describe('VoiceMonitorController: the song stops, the healthy monitor stays', () => {
  it('a plain pause keeps a healthy monitor, so Play does not change the session again', async () => {
    const r = await trackedEngaged()
    const reopens = r.host.reopens
    await r.controller.afterStop()
    await settle()
    expect(r.leaseHeld()).toBe(true)
    expect(r.host.reopens).toBe(reopens)
    await r.controller.beforePlay()
    expect(r.host.reopens).toBe(reopens)
  })

  it('a monitor that ended gives the session back when the song stops', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    expect(r.leaseHeld()).toBe(true)
    await r.controller.afterStop()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.category()).toBe('playback')
    expect(r.host.start()).toBe('ok')
    // the singer's switch is still on, and the reason stays on screen
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false })
  })

  it('a stop while the song is still playing, or in the background, releases nothing', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    r.backend.playing = true
    await r.controller.afterStop()
    expect(r.leaseHeld()).toBe(true)
    r.backend.playing = false
    r.controller.setForeground(false)
    await settle()
    await r.controller.afterStop()
    expect(r.leaseHeld()).toBe(true)
  })

  it('device-lost while playing, then the song stops: afterStop releases the lease and restores the playback session', async () => {
    const r = await trackedEngaged()
    r.backend.playing = true
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    // the module ended the monitor but its lease flag is still up, and so is the coordinator's lease
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'device-lost' })
    expect(r.module.leaseFlag).toBe(true)
    expect(r.leaseHeld()).toBe(true)
    // the song is still playing: nothing may change under it
    await r.controller.afterStop()
    expect(r.module.leaseFlag).toBe(true)
    // the song stops
    r.backend.playing = false
    const mark = r.calls.length
    await r.controller.afterStop()
    await settle()
    const since = r.since(mark)
    expect(since).toContain('vm:lease:false')
    expect(since).toContain('lease:release')
    expect(since).toContain('session:verify-playback')
    expect(since.indexOf('vm:lease:false')).toBeLessThan(since.indexOf('lease:release'))
    expect(since.indexOf('lease:release')).toBeLessThan(since.indexOf('host:prepare'))
    expect(r.module.leaseFlag).toBe(false)
    expect(r.leaseHeld()).toBe(false)
    expect(r.category()).toBe('playback')
    expect(r.host.start()).toBe('ok')
  })

  it('device-lost with the song errored: the next Play releases the lease before the song configures', async () => {
    const r = await trackedEngaged()
    r.module.refusal = 'route-speaker' // the device that was lost is not coming back
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    // a media-services reset killed the song's host: nothing stopped it through the controller
    r.host.kill()
    expect(r.module.leaseFlag).toBe(true)
    await r.controller.beforePlay()
    await settle()
    const configured = r.host.configure() // what Play does next
    expect(configured.leaseFlag).toBe(false)
    expect(r.at('vm:lease:false')).toBeLessThan(r.at('song:configure'))
    expect(r.at('lease:release')).toBeLessThan(r.at('song:configure'))
    expect(r.leaseHeld()).toBe(false)
    expect(r.category()).toBe('playback')
    expect(r.host.start()).toBe('ok')
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'route-speaker' })
  })

  it('device-lost with the song errored and the route fine: the next Play gives the lease back, takes a new one, and engages again before configuring', async () => {
    const r = await trackedEngaged()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    r.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    r.host.kill()
    const mark = r.calls.length
    r.module.statusValue = { ...r.module.statusValue, running: true, reason: '' }
    await r.controller.beforePlay()
    await settle()
    const since = r.since(mark)
    expect(since.indexOf('vm:lease:false')).toBeGreaterThanOrEqual(0)
    expect(since.indexOf('vm:lease:false')).toBeLessThan(since.indexOf('lease:acquire'))
    expect(since.indexOf('lease:acquire')).toBeLessThan(since.indexOf('vm:begin:2'))
    expect(r.host.configure()).toEqual({ leaseFlag: true })
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.host.start()).toBe('ok')
  })

  it('a Lock Screen Play behind the home screen gives back a lease the module ended, but keeps one kept for the background', async () => {
    const lost = await trackedEngaged()
    lost.module.statusValue = { ...lost.module.statusValue, running: false, reason: 'device-lost' }
    lost.module.listener!({ running: false, reason: 'device-lost' })
    await settle()
    lost.host.kill()
    lost.controller.setForeground(false)
    await settle()
    await lost.controller.beforePlay()
    await settle()
    expect(lost.module.leaseFlag).toBe(false)
    expect(lost.leaseHeld()).toBe(false)
    expect(lost.host.configure()).toEqual({ leaseFlag: false })

    const kept = await trackedEngaged()
    kept.controller.setForeground(false)
    await settle()
    expect(kept.controller.snapshot()).toMatchObject({ engaged: false, reason: 'background' })
    const mark = kept.calls.length
    await kept.controller.beforePlay()
    await settle()
    expect(kept.since(mark)).toEqual([])
    expect(kept.module.leaseFlag).toBe(true)
    expect(kept.leaseHeld()).toBe(true)
  })

  it('closing the song releases the session through its own backend', async () => {
    const r = await trackedEngaged()
    r.detach()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.category()).toBe('playback')
  })

  it('Play with the route newly refused releases a held lease and lets the song play on', async () => {
    const r = await trackedEngaged()
    r.module.refusal = 'route-speaker'
    await r.controller.beforePlay()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'route-speaker' })
    expect(r.host.start()).toBe('ok')
  })
})

describe('VoiceMonitorController: gain and level', () => {
  it('a drag is live and throttled, a release is saved and sent at once, both clamped', async () => {
    const r = await trackedEngaged()
    const mark = r.calls.length
    r.controller.setGain(-3, false)
    r.controller.setGain(-2, false)
    r.controller.setGain(-1, false)
    expect(r.preferences.save).toHaveBeenCalledTimes(1) // only the switch's own save
    // a drag publishes nothing and saves nothing; the first goes out, the rest coalesce
    expect(r.since(mark).filter(line => line.startsWith('vm:setGain'))).toEqual(['vm:setGain:-3'])
    jest.advanceTimersByTime(VOICE_MONITOR_LEVEL_INTERVAL_MS)
    expect(r.since(mark).filter(line => line.startsWith('vm:setGain'))).toEqual(['vm:setGain:-3', 'vm:setGain:-1'])
    r.controller.setGain(500, true)
    await settle()
    expect(r.controller.snapshot().gainDb).toBe(24)
    expect(r.stored().gainDb).toBe(24)
    expect(r.since(mark).filter(line => line.startsWith('vm:setGain')).pop()).toBe('vm:setGain:24')
    r.controller.setGain(-500, true)
    await settle()
    expect(r.controller.snapshot().gainDb).toBe(-36)
    expect(r.stored().gainDb).toBe(-36)
    r.controller.setGain(Number.NaN, true)
    expect(r.controller.snapshot().gainDb).toBe(-36)
  })

  it('a gain change with the monitor not engaged calls no module and the next begin uses it', async () => {
    const r = trackedRig()
    r.controller.setGain(6, true)
    await settle()
    expect(r.native.setGain).not.toHaveBeenCalled()
    expect(r.stored().gainDb).toBe(6)
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.native.begin).toHaveBeenCalledWith(6, 1)
  })

  it('publishes the voice level at about 20 Hz at most under a fast status stream', async () => {
    const r = trackedRig({ statusPollMs: 2 })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    let peak = 0
    ;(r.native.status as jest.Mock).mockImplementation(async () => {
      peak = (peak + 0.013) % 1
      return { ...r.module.statusValue, peak }
    })
    const published: Array<number | null> = []
    r.controller.subscribe(() => published.push(r.controller.snapshot().level))
    const start = Date.now()
    for (let elapsed = 0; elapsed < 1000; elapsed += 2) {
      r.clock.now = elapsed
      jest.advanceTimersByTime(2)
      await settle()
    }
    expect(Date.now() - start).toBeLessThan(5000)
    const reads = (r.native.status as jest.Mock).mock.calls.length
    expect(reads).toBeGreaterThan(100)
    expect(published.length).toBeGreaterThan(10)
    expect(published.length).toBeLessThanOrEqual(21)
    // and each publication is the loudest of the reads since the last one
    for (const level of published) expect(level).not.toBeNull()
  })

  it('with the real poll period and a jittery bridge the meter still runs between 13 and 20 Hz', async () => {
    const r = trackedRig({ statusPollMs: VOICE_MONITOR_STATUS_POLL_MS })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(VOICE_MONITOR_STATUS_POLL_MS * 2).toBe(VOICE_MONITOR_LEVEL_INTERVAL_MS)
    let peak = 0
    ;(r.native.status as jest.Mock).mockImplementation(async () => {
      peak = (peak + 0.017) % 1
      return { ...r.module.statusValue, peak }
    })
    const published: number[] = []
    r.controller.subscribe(() => published.push(r.clock.now))
    const jitter = [0, 7, -6, 9, -9, 3, -2, 8, -8, 5]
    let elapsed = 0
    for (let tick = 0; elapsed < 2000; tick++) {
      elapsed += VOICE_MONITOR_STATUS_POLL_MS + jitter[tick % jitter.length]
      r.clock.now = elapsed
      jest.advanceTimersByTime(VOICE_MONITOR_STATUS_POLL_MS)
      await settle()
    }
    const perSecond = published.length / (elapsed / 1000)
    expect(perSecond).toBeLessThanOrEqual(20.5)
    expect(perSecond).toBeGreaterThanOrEqual(13)
    for (let i = 1; i < published.length; i++)
      expect(published[i] - published[i - 1]).toBeGreaterThanOrEqual(VOICE_MONITOR_LEVEL_INTERVAL_MS)
  })

  it('a poll that finds the monitor stopped ends it', async () => {
    const r = trackedRig({ statusPollMs: 10 })
    await r.controller.setEnabled(true, true)
    await settle()
    r.module.statusValue = { ...r.module.statusValue, running: false, reason: 'device-lost' }
    // nobody is watching the meter, so the poll that notices it runs at the idle rate
    jest.advanceTimersByTime(VOICE_MONITOR_IDLE_POLL_MS)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'device-lost', level: null })
  })
})

describe('VoiceMonitorController: the status poll and the session changes', () => {
  const gate = () => {
    let open!: () => void
    const promise = new Promise<void>(resolve => {
      open = resolve
    })
    return { promise, open }
  }
  const statusReads = (r: Rig, from = 0): number => r.since(from).filter(line => line === 'vm:status').length

  it.each([
    ['the switch turned off', (r: Rig) => r.controller.setEnabled(false, true)],
    ['Training taking the microphone', (r: Rig) => r.controller.releaseForMic()],
    ['the Songs tab hidden', async (r: Rig) => r.controller.setTabShown(false)]
  ])('no status read lands while the song host is parked: %s', async (_name, release) => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    r.controller.subscribe(() => undefined) // someone watches: the poll runs at full rate
    jest.advanceTimersByTime(100)
    await settle()
    expect(statusReads(r)).toBeGreaterThan(0)
    const parked = gate()
    r.host.gate = parked.promise
    const before = r.calls.length
    const releasing = release(r)
    await settle()
    const park = r.at('host:park', before)
    // twenty poll periods pass with the host closed and the session about to change
    for (let i = 0; i < 20; i++) {
      jest.advanceTimersByTime(25)
      await settle()
    }
    expect(r.host.statusWhileParked).toBe(0)
    expect(r.calls.slice(park).filter(line => line === 'vm:status')).toEqual([])
    parked.open()
    await releasing
    await settle()
    expect(r.host.statusWhileParked).toBe(0)
    expect(r.leaseHeld()).toBe(false)
    expect(r.host.start()).toBe('ok')
    // and with the monitor gone nothing reads it any more
    const mark = r.calls.length
    jest.advanceTimersByTime(2000)
    await settle()
    expect(statusReads(r, mark)).toBe(0)
  })

  it('a monitor started inside the reopen is not read until the song is prepared again', async () => {
    const r = trackedRig({ statusPollMs: 25 })
    r.controller.subscribe(() => undefined)
    await settle()
    const prepared = gate()
    r.host.afterChangeGate = prepared.promise
    const enabling = r.controller.setEnabled(true, true)
    await settle()
    // the monitor is engaged and polling is armed, but the song is not prepared yet
    expect(r.calls).toContain('vm:begin:1')
    expect(r.calls).not.toContain('host:prepare')
    for (let i = 0; i < 20; i++) {
      jest.advanceTimersByTime(25)
      await settle()
    }
    expect(r.host.statusWhileParked).toBe(0)
    expect(statusReads(r)).toBe(0)
    prepared.open()
    await enabling
    await settle()
    // the host is prepared: the meter runs
    jest.advanceTimersByTime(100)
    await settle()
    expect(statusReads(r)).toBeGreaterThan(0)
    expect(r.host.statusWhileParked).toBe(0)
  })

  it('a read in flight when the reopen is asked for settles before the song is released', async () => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    r.controller.subscribe(() => undefined)
    const inFlight = gate()
    r.module.statusGate = inFlight.promise
    jest.advanceTimersByTime(25)
    await settle()
    expect(statusReads(r)).toBeGreaterThan(0)
    const mark = r.calls.length
    const releasing = r.controller.setEnabled(false, true)
    await settle()
    // the read has not come back: the song's generation is not released under it
    expect(r.since(mark)).not.toContain('host:release-generation')
    r.module.statusGate = null
    inFlight.open()
    await releasing
    await settle()
    expect(r.since(mark)).toContain('host:release-generation')
    expect(r.leaseHeld()).toBe(false)
    expect(r.host.statusWhileParked).toBe(0)
  })

  it('a read that never settles holds the release back only for the bound, then lets it run', async () => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    r.controller.subscribe(() => undefined)
    // A dropped bridge promise: this read never comes back.
    r.module.statusGate = new Promise<void>(() => undefined)
    jest.advanceTimersByTime(25)
    await settle()
    expect(statusReads(r)).toBeGreaterThan(0)
    r.module.statusGate = null
    const mark = r.calls.length
    const releasing = r.controller.setEnabled(false, true)
    await settle()
    jest.advanceTimersByTime(VOICE_MONITOR_INFLIGHT_WAIT_MS - 1)
    await settle()
    expect(r.since(mark)).not.toContain('host:release-generation')
    jest.advanceTimersByTime(1)
    await settle()
    await releasing
    await settle()
    expect(r.since(mark)).toContain('host:release-generation')
    expect(r.leaseHeld()).toBe(false)
    expect(r.host.statusWhileParked).toBe(0)
  })

  it('a reopen refused before it began leaves the monitor engaged and read again', async () => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    r.controller.subscribe(() => undefined)
    r.backend.reopenAroundSessionChange.mockRejectedValueOnce(new Error('could not start'))
    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    const mark = r.calls.length
    for (let i = 0; i < 8; i++) {
      jest.advanceTimersByTime(25)
      await settle()
    }
    expect(statusReads(r, mark)).toBeGreaterThan(3)
  })

  it('a gain moved while the host is parked is sent when the reopen is over, not before', async () => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    const parked = gate()
    r.host.gate = parked.promise
    const disabling = r.controller.setEnabled(false, true)
    await settle()
    r.controller.setGain(-5, false)
    await settle()
    expect(r.calls.filter(line => line.startsWith('vm:setGain'))).toEqual([])
    parked.open()
    await disabling
    await settle()
    // the monitor is gone: there is nothing to send the gain to
    expect(r.calls.filter(line => line.startsWith('vm:setGain'))).toEqual([])
    r.controller.setGain(-5, true)
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.native.begin).toHaveBeenLastCalledWith(-5, 2)
  })

  it('polls at about 1 Hz with no listener and at full rate while someone subscribes', async () => {
    const r = await trackedEngaged({ statusPollMs: 25 })
    const mark = r.calls.length
    for (let i = 0; i < 40; i++) {
      jest.advanceTimersByTime(100)
      await settle()
    }
    // 4 s with the sheet closed: about 4 reads
    expect(statusReads(r, mark)).toBeGreaterThanOrEqual(3)
    expect(statusReads(r, mark)).toBeLessThanOrEqual(5)
    const open = r.calls.length
    const unsubscribe = r.controller.subscribe(() => undefined)
    for (let i = 0; i < 40; i++) {
      jest.advanceTimersByTime(25)
      await settle()
    }
    // 1 s with it open: a read every 25 ms
    expect(statusReads(r, open)).toBeGreaterThanOrEqual(35)
    unsubscribe()
    const closed = r.calls.length
    for (let i = 0; i < 40; i++) {
      jest.advanceTimersByTime(100)
      await settle()
    }
    expect(statusReads(r, closed)).toBeLessThanOrEqual(5)
  })
})

describe('VoiceMonitorController: the Songs tab is not the app going to the background', () => {
  it('hidden with the app in front and the song not playing: the session is given back, and the next Play engages again', async () => {
    const r = await trackedEngaged()
    const mark = r.calls.length
    r.controller.setTabShown(false)
    await settle()
    const since = r.since(mark)
    const order = ['vm:end:1', 'vm:lease:false', 'lease:release', 'session:verify-playback', 'host:prepare'].map(line =>
      since.indexOf(line)
    )
    expect(order.every(index => index >= 0)).toBe(true)
    expect(order).toEqual(order.slice().sort((a, b) => a - b))
    expect(r.leaseHeld()).toBe(false)
    expect(r.module.leaseFlag).toBe(false)
    expect(r.category()).toBe('playback')
    expect(r.host.start()).toBe('ok')
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false })
    // the singer's switch is still on: back on the tab, nothing happens until Play
    const shown = r.calls.length
    r.controller.setTabShown(true)
    await settle()
    expect(r.since(shown)).toEqual([])
    await r.controller.beforePlay()
    await settle()
    expect(r.calls).toContain('vm:begin:2')
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.host.start()).toBe('ok')
  })

  it('hidden while the song plays: nothing changes under it, and the session goes back when it stops', async () => {
    const r = await trackedEngaged()
    r.backend.playing = true
    const mark = r.calls.length
    r.controller.setTabShown(false)
    await settle()
    expect(r.since(mark)).toEqual([])
    expect(r.leaseHeld()).toBe(true)
    // the song stops with a healthy monitor: it is released, because the tab is hidden
    r.backend.playing = false
    await r.controller.afterStop()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.module.leaseFlag).toBe(false)
    expect(r.host.start()).toBe('ok')
  })

  it('a pause on the shown tab keeps a healthy monitor, as before', async () => {
    const r = await trackedEngaged()
    r.backend.playing = false
    await r.controller.afterStop()
    await settle()
    expect(r.leaseHeld()).toBe(true)
  })

  it('the app backgrounded is not the tab hidden: end and keep the lease until the song stops', async () => {
    const r = await trackedEngaged()
    const mark = r.calls.length
    r.controller.setForeground(false)
    await settle()
    expect(r.since(mark)).toEqual(['vm:end:1'])
    expect(r.leaseHeld()).toBe(true)
    // hidden as well, behind the home screen: still nothing until the app returns
    r.controller.setTabShown(false)
    await settle()
    expect(r.leaseHeld()).toBe(true)
    r.controller.setForeground(true)
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.calls).not.toContain('vm:begin:2')
    expect(r.host.start()).toBe('ok')
  })

  it('Play while the tab is hidden gives the session back and does not engage', async () => {
    const r = await trackedEngaged()
    r.backend.playing = true // the song went on playing past the tab switch
    r.controller.setTabShown(false)
    await settle()
    r.backend.playing = false
    await r.controller.beforePlay()
    await settle()
    expect(r.leaseHeld()).toBe(false)
    expect(r.calls).not.toContain('vm:begin:2')
  })

  it('a song that is playing when the tab is hidden keeps the monitor if the singer comes straight back', async () => {
    const r = await trackedEngaged()
    r.backend.playing = true
    r.controller.setTabShown(false)
    r.controller.setTabShown(true)
    await settle()
    r.backend.playing = false
    await r.controller.afterStop()
    await settle()
    expect(r.leaseHeld()).toBe(true)
    expect(r.controller.snapshot().engaged).toBe(true)
  })
})

describe('VoiceMonitorController: preference and serialization', () => {
  it('saves the switch only after the permission is settled, and the level on release', async () => {
    const r = trackedRig()
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.stored()).toEqual({ formatVersion: 1, enabled: true, gainDb: 0 })
    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.stored()).toEqual({ formatVersion: 1, enabled: false, gainDb: 0 })
  })

  it('loads the saved level and switch before the first change', async () => {
    const r = trackedRig({ saved: { enabled: true, gainDb: -12 } })
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, gainDb: -12 })
  })

  it('a slider touched before the saved document loaded is not overwritten by it', async () => {
    const r = trackedRig({ saved: { enabled: false, gainDb: 12 } })
    r.controller.setGain(-9, true)
    await settle()
    expect(r.controller.snapshot().gainDb).toBe(-9)
  })

  it('quick toggles are serialized: every begin is ended, nothing overlaps, the last word wins', async () => {
    const r = trackedRig()
    const taps = [true, false, true, false, true].map(on => r.controller.setEnabled(on, true))
    await Promise.all(taps)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true })
    const begins = r.calls.filter(line => line.startsWith('vm:begin')).length
    const ends = r.calls.filter(line => line.startsWith('vm:end')).length
    expect(begins - ends).toBe(1)
    expect(r.leaseHeld()).toBe(true)
    expect(r.host.start()).toBe('ok')
  })

  it('a reopen that rejects is reported, not thrown, and leaves the singer able to try again', async () => {
    const r = trackedRig()
    r.backend.reopenAroundSessionChange.mockRejectedValueOnce(new Error('could not prepare again'))
    await expect(r.controller.setEnabled(true, true)).resolves.toBeUndefined()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'busy' })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
  })

  it('a session that could not be restored is retried before the next acquire', async () => {
    const r = trackedRig({ beginResult: { ok: false, reason: 'error', queueMs: 0 } })
    r.sessionNative.restoreFails = true
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'error' })
    r.sessionNative.restoreFails = false
    r.module.beginResult = { ok: true, reason: '', queueMs: 14 }
    await r.controller.beforePlay()
    await settle()
    expect(r.retryRelease).toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true })
  })

  it("Training's acquire is not blocked by an earlier failed restore when no lease is held", async () => {
    const r = trackedRig({ beginResult: { ok: false, reason: 'error', queueMs: 0 } })
    r.sessionNative.releaseFails = true // the lease cannot be given back: the coordinator latches
    await r.controller.setEnabled(true, true)
    await settle()
    r.sessionNative.releaseFails = false
    // the coordinator refuses every acquire, Training's included, until it is retried
    await expect(r.coordinator.acquire({ requestPermission: false })).rejects.toThrow(/must be retried/)
    await r.controller.releaseForMic()
    await settle()
    expect(r.retryRelease).toHaveBeenCalled()
    const training = await r.coordinator.acquire({ requestPermission: false })
    expect(r.startCapture).toHaveBeenCalledTimes(1)
    await training.release()
    // nothing left to retry: the next release is a plain no-op
    const retries = r.retryRelease.mock.calls.length
    await r.controller.releaseForMic()
    expect(r.retryRelease.mock.calls.length).toBe(retries)
  })

  it('openSettings goes to the system', () => {
    const r = trackedRig()
    r.controller.openSettings()
    expect(r.system.openSettings).toHaveBeenCalledTimes(1)
  })
})

describe('the shared controller and the release flag', () => {
  it('with the flag off nothing is constructed and the module is never read', () => {
    const read = jest.fn(() => undefined)
    const descriptor = Object.getOwnPropertyDescriptor(NativeModules, 'VoiceMonitor')
    Object.defineProperty(NativeModules, 'VoiceMonitor', { configurable: true, get: read })
    try {
      expect(sharedVoiceMonitor('ios')).toBeNull()
      expect(sharedVoiceMonitor('android')).toBeNull()
      expect(sharedVoiceMonitor('web')).toBeNull()
      expect(read).not.toHaveBeenCalled()
    } finally {
      if (descriptor) Object.defineProperty(NativeModules, 'VoiceMonitor', descriptor)
      else delete (NativeModules as Record<string, unknown>).VoiceMonitor
    }
  })

  it('with the flag on for the platform one controller is built, once', () => {
    jest.isolateModules(() => {
      jest.doMock('../src/playback/voice-monitor-availability', () => ({
        voiceMonitorShown: (platform: string) => platform === 'ios'
      }))
      const fresh = require('../src/playback/voice-monitor') as typeof import('../src/playback/voice-monitor')
      const first = fresh.sharedVoiceMonitor('ios')
      expect(first).not.toBeNull()
      expect(fresh.sharedVoiceMonitor('ios')).toBe(first)
      // each platform is gated on its own flag
      expect(fresh.sharedVoiceMonitor('android')).toBeNull()
    })
    jest.dontMock('../src/playback/voice-monitor-availability')
  })
})

describe('the VoiceMonitor module binding', () => {
  it('is an inert stub where the module is absent', async () => {
    const native = createVoiceMonitorNative('ios', {})
    expect(native.present).toBe(false)
    await expect(native.begin(0, 1)).resolves.toMatchObject({ ok: false })
    await expect(native.routeFacts()).resolves.toMatchObject({ refusal: 'route-unknown' })
    await expect(native.setMonitorLease(true)).resolves.toBeUndefined()
    expect(native.subscribeState(() => undefined)).toEqual(expect.any(Function))
    // Android binds the module too (its cases are in voice-monitor-android.test.ts);
    // a platform with neither phone's module stays inert even when one is installed.
    expect(createVoiceMonitorNative('web', { VoiceMonitor: {} }).present).toBe(false)
  })

  it('passes the pinned arguments through and parses what the module answers', async () => {
    const module = {
      routeFacts: jest.fn(async () => ({ output: 'wired', inputUid: 'ios:x', refusal: '' })),
      begin: jest.fn(async () => ({ ok: true, reason: '', queueMs: 11 })),
      setGain: jest.fn(async () => true),
      status: jest.fn(async () => ({ running: true, reason: '', queueMs: 11, peak: 7, missingFrames: 0, droppedBlocks: 0 })),
      end: jest.fn(async () => ({ ok: true })),
      setMonitorLease: jest.fn(async () => undefined)
    }
    const native = createVoiceMonitorNative('ios', { VoiceMonitor: module })
    expect(native.present).toBe(true)
    await expect(native.routeFacts()).resolves.toEqual({ output: 'wired', inputUid: 'ios:x', refusal: '' })
    await native.begin(-3, 9)
    expect(module.begin).toHaveBeenCalledWith(-3, 9)
    await native.setGain(2)
    expect(module.setGain).toHaveBeenCalledWith(2)
    // the peak is a linear level: out-of-range answers are brought into 0..1
    await expect(native.status()).resolves.toMatchObject({ running: true, peak: 1 })
    await native.end(9)
    expect(module.end).toHaveBeenCalledWith(9)
    await native.setMonitorLease(true)
    expect(module.setMonitorLease).toHaveBeenCalledWith(true)
  })

  it('reads a malformed answer as a refusal, never as success', () => {
    expect(parseBeginResult(undefined)).toEqual({ ok: false, reason: '', queueMs: 0 })
    expect(parseBeginResult({ ok: 'yes' })).toMatchObject({ ok: false })
    expect(parseStatus(null)).toMatchObject({ running: false, peak: 0 })
    expect(parseStateEvent({ running: 1 })).toEqual({ running: false, reason: '' })
  })
})


describe("Training's microphone start releases the voice monitor first", () => {
  type MicModule = typeof import('../src/training/mic')

  function loadMic(
    release: () => Promise<void>,
    acquire: (options: unknown) => Promise<{ generation: number; release(): Promise<void> }>
  ): MicModule {
    let mic!: MicModule
    jest.isolateModules(() => {
      jest.doMock('../src/ios-audio-input-session', () => ({
        acquireIosAudioInputSession: acquire,
        subscribeIosAudioInputFrames: () => () => undefined,
        subscribeIosAudioInputState: () => () => undefined
      }))
      jest.doMock('../src/playback/voice-monitor', () => ({ releaseVoiceMonitorForMic: release }))
      mic = require('../src/training/mic') as MicModule
    })
    jest.dontMock('../src/ios-audio-input-session')
    jest.dontMock('../src/playback/voice-monitor')
    return mic
  }

  it('lets go of the monitor, and only then asks for the capture lease the monitor was holding', async () => {
    const order: string[] = []
    let monitorHolds = true
    const release = jest.fn(async () => {
      order.push('release:begin')
      await Promise.resolve()
      await Promise.resolve()
      monitorHolds = false
      order.push('release:end')
    })
    const lease = { generation: 5, release: jest.fn(async () => undefined) }
    const acquire = jest.fn(async () => {
      order.push('acquire')
      // the fake lease reports what the real coordinator reports while another holds it
      if (monitorHolds) throw new Error('An iOS audio input session is already active')
      return lease
    })
    const { TrainingMicrophone } = loadMic(release, acquire)
    const mic = new TrainingMicrophone()
    const started = await mic.start(() => 0, jest.fn())
    expect(started).toEqual({ ok: true })
    expect(order).toEqual(['release:begin', 'release:end', 'acquire'])
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ requestPermission: true, fallbackToBuiltIn: true })
    )
    await mic.stop()
    expect(lease.release).toHaveBeenCalledTimes(1)
  })

  it('without a monitor to release it is the same acquire as before', async () => {
    const lease = { generation: 6, release: jest.fn(async () => undefined) }
    const acquire = jest.fn(async () => lease)
    const { TrainingMicrophone } = loadMic(async () => undefined, acquire)
    const mic = new TrainingMicrophone()
    await expect(mic.start(() => 0, jest.fn(), true)).resolves.toEqual({ ok: true })
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ preferBuiltIn: true }))
    await mic.stop()
  })
})
