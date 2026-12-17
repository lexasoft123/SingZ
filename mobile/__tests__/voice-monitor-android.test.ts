import { DeviceEventEmitter, Linking } from 'react-native'
import {
  VoiceMonitorController,
  acquireWithoutSession,
  type VoiceMonitorDeps,
  type VoiceMonitorSong
} from '../src/playback/voice-monitor'
import {
  createVoiceMonitorNative,
  createVoiceMonitorSystem,
  type VoiceMonitorNative
} from '../src/playback/voice-monitor-native'

// The real log module persists through the Prefs native stub, which leaves a
// worker alive after the suite.
jest.mock('../src/log', () => ({ log: jest.fn() }))

/**
 * ADR 0020, Android (package 7 and its amendment). The whole TypeScript stack is
 * the real one: the controller, the binding and the system binding. Only the two
 * native edges are fakes:
 *
 * - a `VoiceMonitor` module that behaves the way `VoiceMonitorModule.kt` does: it
 *   needs the activity in front, answers `busy` while another capture owner holds
 *   the microphone, ends itself with the activity and on a lost device and says so
 *   with a `voiceMonitorState` event, and it models the song's output HOST. The
 *   host is open only once the song has started playing (Android opens it inside
 *   Play); with none open `routeFacts` gives the idle answer and `begin` refuses
 *   `route-unknown`; a Play that reopens it ends a running monitor;
 * - Android's permission API.
 *
 * Android has no iOS session or lease: the song is never paused or reopened for the
 * monitor, and the monitor is engaged by the song's playing edge, not by `beforePlay`.
 */

type Stop = { running: boolean; reason: string }

function rig(
  options: {
    permission?: 'granted' | 'not-granted'
    /** The refusal the module reads on the OPEN host's route. */
    refusal?: string
    /** What `routeFacts` answers with no host open (never a promise of a route). */
    idleRefusal?: string
    saved?: { enabled: boolean; gainDb: number }
    foreground?: boolean
    /** The song is already playing, its host open, when the controller attaches. */
    playing?: boolean
    /** What the system's request answers; a promise holds the dialog open. */
    requestResult?: boolean | Promise<boolean>
  } = {}
) {
  const calls: string[] = []
  const note = (line: string): void => {
    calls.push(line)
  }

  // --- the song and its output host -------------------------------------------
  const host = { open: options.playing ?? false, generation: 1 }
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const backend = {
    kind: 'android-native' as const,
    playing: options.playing ?? false,
    subscribe: jest.fn((listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }),
    // What the CONTROLLER may do to the song on iOS; on Android it never does.
    pause: jest.fn(() => {
      note('song:controller-pause')
      backend.playing = false
      notify()
    }),
    // What the Android backend does: just runs the change.
    reopenAroundSessionChange: jest.fn(async (change: () => Promise<void>) => {
      note('song:reopen')
      await change()
    })
  }
  const song: VoiceMonitorSong = {
    backend: backend as unknown as VoiceMonitorSong['backend'],
    resume: jest.fn(() => {
      note('song:controller-resume')
      backend.playing = true
      notify()
    })
  }

  // --- the Kotlin module ------------------------------------------------------
  const kotlin = {
    foreground: options.foreground ?? true,
    refusal: options.refusal ?? '',
    idleRefusal: options.idleRefusal ?? '',
    running: false,
    generation: 0,
    stopReason: '',
    /** Training (or the diagnostics driver) holds the one capture owner. */
    otherOwner: false
  }
  /** Whether the song's host was open at each `begin`, in order. */
  const beginSawHost: boolean[] = []
  const emit = (event: Stop): void => {
    DeviceEventEmitter.emit('voiceMonitorState', event)
  }
  /** The module ends the monitor itself (unplug, activity pause, a reopened host). */
  const interrupt = (reason: string, emitEvent = true): void => {
    if (!kotlin.running) return
    kotlin.running = false
    kotlin.stopReason = reason
    note(`kt:interrupted:${reason}`)
    if (emitEvent) emit({ running: false, reason })
  }
  const module = {
    routeFacts: jest.fn(async () => {
      note('kt:routeFacts')
      return host.open
        ? { output: 'Headphones', inputUid: 'android:7', refusal: kotlin.refusal }
        : { output: 'unknown', inputUid: '', refusal: kotlin.idleRefusal }
    }),
    begin: jest.fn(async (_gainDb: number, generation: number) => {
      note(`kt:begin:${generation}`)
      beginSawHost.push(host.open)
      if (!kotlin.foreground) return { ok: false, reason: 'background', queueMs: 0 }
      if (!host.open) return { ok: false, reason: 'route-unknown', queueMs: 0 }
      if (kotlin.refusal !== '') return { ok: false, reason: kotlin.refusal, queueMs: 0 }
      if (kotlin.running || kotlin.otherOwner) return { ok: false, reason: 'busy', queueMs: 0 }
      kotlin.running = true
      kotlin.generation = generation
      kotlin.stopReason = ''
      return { ok: true, reason: '', queueMs: 31 }
    }),
    setGain: jest.fn(async (gainDb: number) => {
      note(`kt:setGain:${gainDb}`)
      return kotlin.running
    }),
    status: jest.fn(async () => {
      note('kt:status')
      return kotlin.running
        ? { running: true, reason: '', queueMs: 31, peak: 0.4, missingFrames: 0, droppedBlocks: 0 }
        : { running: false, reason: kotlin.stopReason, queueMs: 0, peak: 0, missingFrames: 0, droppedBlocks: 0 }
    }),
    end: jest.fn(async (generation: number) => {
      note(`kt:end:${generation}`)
      if (kotlin.running && generation === kotlin.generation) {
        kotlin.running = false
        kotlin.stopReason = ''
        emit({ running: false, reason: '' })
      }
      return { ok: true }
    }),
    /** Android has no lease: the module's method exists and does nothing. */
    setMonitorLease: jest.fn(async () => {
      note('kt:setMonitorLease')
    }),
    addListener: jest.fn(),
    removeListeners: jest.fn()
  }
  /** Training's capture start, as Kotlin's one ownership gate answers it. */
  const trainingStart = (): 'ok' | 'busy' => {
    if (kotlin.running) return 'busy'
    kotlin.otherOwner = true
    return 'ok'
  }

  // --- what the singer and the song's backend do ------------------------------
  /** Play: the host opens inside it, and `playing` turns true once it started. */
  const startPlaying = (): void => {
    note('song:play')
    host.open = true
    backend.playing = true
    notify()
  }
  /** Pause, by the singer: the host stays open. */
  const pauseSong = (): void => {
    note('song:pause')
    backend.playing = false
    notify()
  }
  /** A Play that parks and opens the host again (after a seek, or from stopped)
   * gives it a new generation, which ends a running monitor. `event: false` is the
   * module's end not yet delivered to JS. Does not flip `playing`. */
  const reopenHost = (reopenOptions: { event: boolean }): void => {
    note('host:reopen')
    host.generation++
    host.open = true
    interrupt('device-lost', reopenOptions.event)
  }
  const lateEnd = (): void => emit({ running: false, reason: 'device-lost' })

  // --- Android's permission API -----------------------------------------------
  const permission = {
    granted: (options.permission ?? 'granted') === 'granted',
    requests: 0
  }
  const androidPermission = {
    check: jest.fn(async () => permission.granted),
    request: jest.fn(async () => {
      permission.requests++
      note('permission:request')
      const result = await (options.requestResult ?? true)
      permission.granted = result
      return result
    })
  }

  // --- preferences ------------------------------------------------------------
  let stored = { formatVersion: 1 as const, enabled: false, gainDb: 0, ...options.saved }
  const preferences = {
    load: jest.fn(async () => ({ ...stored })),
    save: jest.fn(async (next: { enabled: boolean; gainDb: number }) => {
      stored = { formatVersion: 1, enabled: next.enabled, gainDb: next.gainDb }
      return stored
    })
  }

  const native: VoiceMonitorNative = createVoiceMonitorNative('android', { VoiceMonitor: module })
  const system = createVoiceMonitorSystem('android', androidPermission)
  const deps: VoiceMonitorDeps = {
    native,
    system,
    preferences,
    acquire: acquireWithoutSession,
    changesSession: false,
    statusPollMs: 50
  }
  const controller = new VoiceMonitorController(deps)
  const detach = controller.attach(song)
  if (options.foreground === false) controller.setForeground(false)

  return {
    calls,
    controller,
    module,
    kotlin,
    host,
    beginSawHost,
    interrupt,
    trainingStart,
    startPlaying,
    pauseSong,
    resumeSong: startPlaying,
    reopenHost,
    lateEnd,
    listenerCount: () => listeners.size,
    permission,
    androidPermission,
    backend,
    song,
    preferences,
    detach,
    stored: () => stored
  }
}

type Rig = ReturnType<typeof rig>

const settle = async (): Promise<void> => {
  for (let i = 0; i < 80; i++) await Promise.resolve()
}

const rigs: Rig[] = []
const trackedRig = (options?: Parameters<typeof rig>[0]): Rig => {
  const r = rig(options)
  rigs.push(r)
  return r
}
/** Engaged by a tap on a song that is playing. */
const engagedRig = async (options?: Parameters<typeof rig>[0]): Promise<Rig> => {
  const r = trackedRig({ playing: true, ...options })
  await r.controller.setEnabled(true, true)
  await settle()
  expect(r.controller.snapshot().engaged).toBe(true)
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
  DeviceEventEmitter.removeAllListeners('voiceMonitorState')
})

describe('Android: engage and release change no session', () => {
  it('a tap on a playing song engages with begin alone: no lease call, no pause, no reopen', async () => {
    const r = trackedRig({ playing: true })
    await r.controller.setEnabled(true, true)
    await settle()

    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, available: true, reason: '', queueMs: 31 })
    expect(r.module.begin).toHaveBeenCalledWith(0, 1)
    expect(r.beginSawHost).toEqual([true])
    expect(r.module.setMonitorLease).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.backend.pause).not.toHaveBeenCalled()
    expect(r.stored()).toMatchObject({ enabled: true })
  })

  it('toggling on and off while the song plays never pauses, reopens or resumes it', async () => {
    const r = trackedRig({ playing: true })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.backend.playing).toBe(true)

    await r.controller.setEnabled(false, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: false, engaged: false })
    expect(r.module.end).toHaveBeenCalledWith(1)
    expect(r.kotlin.running).toBe(false)
    expect(r.backend.playing).toBe(true)

    expect(r.backend.pause).not.toHaveBeenCalled()
    expect(r.song.resume).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
    expect(r.module.setMonitorLease).not.toHaveBeenCalled()
  })

  it('a refused route does not begin, and says why', async () => {
    const r = trackedRig({ playing: true, refusal: 'route-speaker' })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.module.begin).not.toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'route-speaker' })
  })

  it('a begin the module refuses is a line, not an engagement, and holds nothing; the next Play begins', async () => {
    const r = trackedRig({ playing: true })
    r.kotlin.otherOwner = true
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'busy' })
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.module.end).not.toHaveBeenCalled()
    // the failed start left no lease behind: the next Play's edge begins
    r.kotlin.otherOwner = false
    r.pauseSong()
    r.resumeSong()
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
  })
})

describe('Android: the monitor is engaged by the playing edge (ADR 0020, Android amendment)', () => {
  it('the first Play engages once the host is open, and beforePlay reaches no module method', async () => {
    const r = trackedRig({ saved: { enabled: true, gainDb: 3 } })
    await settle() // the attach's route read and the preference load are over
    const mark = r.calls.length

    await r.controller.beforePlay()
    await settle()
    expect(r.calls.slice(mark)).toEqual([])
    expect(r.controller.snapshot().engaged).toBe(false)

    r.startPlaying()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, gainDb: 3, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.module.begin).toHaveBeenCalledWith(3, 1)
    expect(r.beginSawHost).toEqual([true]) // begun only with the host open
    expect(r.backend.pause).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('a song already playing when the controller attaches is engaged without a new edge', async () => {
    const r = trackedRig({ playing: true, saved: { enabled: true, gainDb: 0 } })
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.module.begin).toHaveBeenCalledTimes(1)
  })

  it('a tap before Play prompts, saves the choice and begins nothing; the edge begins', async () => {
    const r = trackedRig({ permission: 'not-granted' })
    await r.controller.setEnabled(true, true)
    await settle()

    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
    expect(r.stored()).toMatchObject({ enabled: true })
    expect(r.module.begin).not.toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, reason: '' })

    r.startPlaying()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.beginSawHost).toEqual([true])
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
  })

  it('a Play that reopens the host ends the monitor; the module saying so first: no line, and the edge begins again', async () => {
    const r = await engagedRig()
    r.pauseSong()
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true) // a running monitor stays through a pause

    r.reopenHost({ event: true }) // the module ends it and says so, before playing turns true
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, available: true, reason: '' })

    r.startPlaying()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
    expect(r.backend.pause).not.toHaveBeenCalled()
  })

  it('a Play that reopens the host ends the monitor; the edge first: the module is asked, the end dropped without a line, and a late event does nothing', async () => {
    const r = await engagedRig()
    r.pauseSong()
    await settle()

    r.reopenHost({ event: false }) // ended, the news not delivered yet
    r.startPlaying() // the edge finds a monitor JS still thinks is engaged
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)

    r.lateEnd() // the earlier end arrives late: the running monitor is not ended by it
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.kotlin.running).toBe(true)
  })

  it('pause and resume issue no end and no begin', async () => {
    const r = await engagedRig()
    const begun = r.module.begin.mock.calls.length
    const ended = r.module.end.mock.calls.length

    r.pauseSong()
    await settle()
    r.resumeSong()
    await settle()
    r.pauseSong()
    r.resumeSong()
    await settle()

    expect(r.module.begin.mock.calls.length).toBe(begun)
    expect(r.module.end.mock.calls.length).toBe(ended)
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.kotlin.running).toBe(true)
  })

  it('an unplug while the song plays shows the line and begins nothing until the next Play, which begins only on an allowed route', async () => {
    const r = await engagedRig()
    r.kotlin.refusal = 'route-speaker' // the audio moves to the speaker
    r.interrupt('device-lost')
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, available: false, reason: 'device-lost' })

    jest.advanceTimersByTime(5000) // time passes: nothing is begun on its own
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)

    r.pauseSong()
    r.resumeSong() // Play on the speaker: refused, and the lease given back
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, available: false, reason: 'route-speaker' })

    r.kotlin.refusal = '' // the headphones are back
    r.pauseSong()
    r.resumeSong()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
    expect(r.backend.pause).not.toHaveBeenCalled()
  })

  it('with the switch off, playing edges reach no module method', async () => {
    const r = trackedRig()
    await settle()
    const mark = r.calls.length
    r.startPlaying()
    r.pauseSong()
    r.resumeSong()
    await settle()
    r.pauseSong()
    await settle()
    expect(r.calls.slice(mark).filter(line => !line.startsWith('song:'))).toEqual([])
    expect(r.androidPermission.check).not.toHaveBeenCalled()
    expect(r.androidPermission.request).not.toHaveBeenCalled()
  })

  it('back from the background to a paused song begins nothing; the next Play begins', async () => {
    const r = await engagedRig()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'background' })
    r.pauseSong()
    await settle()

    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    jest.advanceTimersByTime(5000)
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: false, reason: '' })

    r.resumeSong()
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
  })

  it('a Lock Screen Play while backgrounded keeps what the background left, and the return begins in place', async () => {
    const r = await engagedRig()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.pauseSong()
    r.resumeSong() // Play from the Lock Screen: the monitor stays off behind the home screen
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)

    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
  })

  it('a status read that fails at the edge leaves the state unknown: the monitor is ended, begun again, and no line shows', async () => {
    const r = await engagedRig()
    r.pauseSong()
    await settle()
    r.reopenHost({ event: false }) // the module ended it; JS has not been told
    r.module.status.mockRejectedValueOnce(new Error('bridge down'))
    const ended = r.module.end.mock.calls.length

    r.startPlaying()
    await settle()
    expect(r.module.end).toHaveBeenCalledWith(1) // nothing is left running that JS no longer tracks
    expect(r.module.end.mock.calls.length).toBe(ended + 1)
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
    expect(r.kotlin.running).toBe(true)

    jest.advanceTimersByTime(5000) // the next polls find a running monitor, not a dead one
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
  })

  it('a Play from the notification while backgrounded is engaged when the app returns', async () => {
    const r = trackedRig({ saved: { enabled: true, gainDb: 0 } })
    await settle()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.startPlaying() // the edge is left for the return: nothing is held to begin in place
    await settle()
    expect(r.module.begin).not.toHaveBeenCalled()

    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.beginSawHost).toEqual([true])
  })

  it('the return does not engage again a monitor the module ended while the song played', async () => {
    const r = await engagedRig()
    r.interrupt('device-lost')
    await settle()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    jest.advanceTimersByTime(5000)
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'device-lost' })
  })

  it('a skipped edge is forgotten by a return that ends early, so a later return does not engage an ended monitor', async () => {
    const r = trackedRig({ saved: { enabled: true, gainDb: 0 } })
    await settle()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.startPlaying() // the edge is skipped behind the home screen
    await settle()
    // Switched off while backgrounded (a driver can): the return ends early.
    await r.controller.setEnabled(false, false)
    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    // On again in the foreground while the song plays: engaged, then ended mid-song.
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    const begins = r.module.begin.mock.calls.length
    r.interrupt('device-lost')
    await settle()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(begins)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'device-lost' })
  })

  it('follows the song only on Android: iOS never subscribes, and Android stops following when the song is detached', async () => {
    const subscribe = jest.fn(() => () => undefined)
    const iosSong: VoiceMonitorSong = {
      backend: {
        kind: 'ios-native',
        playing: false,
        pause: jest.fn(),
        subscribe,
        reopenAroundSessionChange: jest.fn(async (change: () => Promise<void>) => change())
      } as unknown as VoiceMonitorSong['backend'],
      resume: jest.fn()
    }
    const native: VoiceMonitorNative = {
      present: true,
      routeFacts: async () => ({ output: 'Headphones', inputUid: 'ios:x', refusal: '' }),
      begin: async () => ({ ok: true, reason: '', queueMs: 11 }),
      setGain: async () => true,
      status: async () => ({ running: true, reason: '', queueMs: 11, peak: 0, missingFrames: 0, droppedBlocks: 0 }),
      end: async () => ({ ok: true }),
      setMonitorLease: async () => undefined,
      subscribeState: () => () => undefined
    }
    const ios = new VoiceMonitorController({
      native,
      system: { checkPermission: async () => 'Granted', requestPermission: async () => 'Granted', openSettings: jest.fn() },
      preferences: { load: async () => ({ formatVersion: 1, enabled: false, gainDb: 0 }), save: jest.fn() },
      acquire: async () => ({ release: async () => undefined })
    })
    const detachIos = ios.attach(iosSong)
    await settle()
    detachIos()
    await settle()
    expect(subscribe).not.toHaveBeenCalled()

    const r = trackedRig({ saved: { enabled: true, gainDb: 0 } })
    expect(r.backend.subscribe).toHaveBeenCalledTimes(1)
    expect(r.listenerCount()).toBe(1)
    r.detach()
    await settle()
    expect(r.listenerCount()).toBe(0)
    r.startPlaying()
    await settle()
    expect(r.module.begin).not.toHaveBeenCalled()
  })
})

describe('iOS keeps its handling of a module-reported background end', () => {
  it('shows it as the reason, and the return does not begin again in place', async () => {
    let status = { running: true, reason: '', queueMs: 11, peak: 0.2, missingFrames: 0, droppedBlocks: 0 }
    const native: VoiceMonitorNative = {
      present: true,
      routeFacts: async () => ({ output: 'wired', inputUid: 'ios:x', refusal: '' }),
      begin: jest.fn(async () => ({ ok: true, reason: '', queueMs: 11 })),
      setGain: async () => true,
      status: jest.fn(async () => status),
      end: jest.fn(async () => ({ ok: true })),
      setMonitorLease: jest.fn(async () => undefined),
      subscribeState: () => () => undefined
    }
    const song: VoiceMonitorSong = {
      backend: {
        kind: 'ios-native',
        playing: false,
        pause: jest.fn(),
        subscribe: jest.fn(() => () => undefined),
        reopenAroundSessionChange: jest.fn(async (change: () => Promise<void>) => change())
      } as unknown as VoiceMonitorSong['backend'],
      resume: jest.fn()
    }
    const controller = new VoiceMonitorController({
      native,
      system: { checkPermission: async () => 'Granted', requestPermission: async () => 'Granted', openSettings: jest.fn() },
      preferences: { load: async () => ({ formatVersion: 1, enabled: false, gainDb: 0 }), save: jest.fn() },
      acquire: acquireWithoutSession // no `changesSession: false`: the iOS path around it
    })
    const detach = controller.attach(song)
    try {
      await controller.setEnabled(true, true)
      await settle()
      expect(controller.snapshot().engaged).toBe(true)

      status = { ...status, running: false, reason: 'background' }
      jest.advanceTimersByTime(1100)
      await settle()
      // as at HEAD: the module's reason is the line, not a background end under a kept lease
      expect(controller.snapshot()).toMatchObject({ engaged: false, reason: 'background' })

      controller.setForeground(false)
      controller.setForeground(true)
      await settle()
      expect(native.begin).toHaveBeenCalledTimes(1)
    } finally {
      detach()
      await settle()
    }
  })
})

describe('Android: off is inert', () => {
  it('with the switch off, Play, stops, app state and a sheet open reach the module for the route only', async () => {
    const r = trackedRig()
    await r.controller.beforePlay()
    await r.controller.afterStop()
    r.controller.setForeground(false)
    r.controller.setForeground(true)
    const unsubscribe = r.controller.subscribe(() => undefined)
    await settle()
    unsubscribe()

    expect(r.module.begin).not.toHaveBeenCalled()
    expect(r.module.end).not.toHaveBeenCalled()
    expect(r.module.status).not.toHaveBeenCalled()
    expect(r.module.setGain).not.toHaveBeenCalled()
    expect(r.module.setMonitorLease).not.toHaveBeenCalled()
    expect(r.androidPermission.check).not.toHaveBeenCalled()
    expect(r.androidPermission.request).not.toHaveBeenCalled()
    expect(r.module.addListener).not.toHaveBeenCalled()
    expect(r.calls.filter(line => line !== 'kt:routeFacts')).toEqual([])
  })
})

describe('Android: the microphone permission', () => {
  it('is requested from the switch tap and from nothing else', async () => {
    const r = trackedRig({ playing: true, permission: 'not-granted', saved: { enabled: true, gainDb: 0 } })
    // Play with the choice saved, a sheet open, the app returning: no prompt
    await r.controller.beforePlay()
    r.pauseSong()
    r.resumeSong()
    r.controller.subscribe(() => undefined)
    r.controller.setForeground(false)
    r.controller.setForeground(true)
    await settle()
    await r.controller.setEnabled(true, false)
    await settle()
    expect(r.androidPermission.request).not.toHaveBeenCalled()
    expect(r.module.begin).not.toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'permission' })

    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, reason: '' })
  })

  it('a denial leaves the saved choice off, shows the permission line and asks only once', async () => {
    const r = trackedRig({ playing: true, permission: 'not-granted', requestResult: false })
    await r.controller.setEnabled(true, true)
    await settle()

    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
    expect(r.module.begin).not.toHaveBeenCalled()
    expect(r.preferences.save).not.toHaveBeenCalled()
    expect(r.stored().enabled).toBe(false)
    expect(r.controller.snapshot()).toMatchObject({ enabled: false, engaged: false, available: true, reason: 'permission' })

    // a second tap looks again and does not prompt again (ADR 0020 decision 11)
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
    expect(r.preferences.save).not.toHaveBeenCalled()
    expect(r.controller.snapshot()).toMatchObject({ enabled: false, reason: 'permission' })
  })

  it('granting in Settings clears the line: the app returning to the front looks again, without asking', async () => {
    const r = trackedRig({ playing: true, permission: 'not-granted', requestResult: false })
    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot().reason).toBe('permission')

    r.permission.granted = true // the singer allowed it in Settings
    r.controller.setForeground(false)
    r.controller.setForeground(true)
    await settle()
    expect(r.controller.snapshot().reason).toBe('')
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)

    await r.controller.setEnabled(true, true)
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
  })

  it('the dialog sends the app to the background and back: one prompt, and it ends engaged', async () => {
    let answer!: (granted: boolean) => void
    const dialog = new Promise<boolean>(resolve => {
      answer = resolve
    })
    const r = trackedRig({ playing: true, permission: 'not-granted', requestResult: dialog })
    const tap = r.controller.setEnabled(true, true)
    await settle()
    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)

    // The dialog pauses the activity: AppState reads background, and the module
    // follows the activity. The activity resumes before the answer reaches JS.
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    r.kotlin.foreground = true
    answer(true)
    await tap
    r.controller.setForeground(true)
    await settle()

    expect(r.androidPermission.request).toHaveBeenCalledTimes(1)
    expect(r.controller.snapshot()).toMatchObject({ enabled: true, engaged: true, reason: '' })
    expect(r.kotlin.running).toBe(true)
    expect(r.stored().enabled).toBe(true)
    expect(r.backend.pause).not.toHaveBeenCalled()
  })
})

describe('Android: the background', () => {
  it('the Player going to the background ends the monitor and keeps going on return, in place', async () => {
    const r = await engagedRig()
    r.controller.setForeground(false)
    r.kotlin.foreground = false
    await settle()
    expect(r.module.end).toHaveBeenCalledWith(1)
    expect(r.kotlin.running).toBe(false)
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'background' })
    expect(r.backend.playing).toBe(true) // the song plays on
    expect(r.backend.pause).not.toHaveBeenCalled()

    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('the module ending itself with the activity first is the same background end', async () => {
    const r = await engagedRig()
    // onHostPause: the module stops the monitor and says so, before AppState does
    r.kotlin.foreground = false
    r.interrupt('background')
    await settle()
    expect(r.controller.snapshot().engaged).toBe(false)

    r.controller.setForeground(false)
    await settle()
    r.kotlin.foreground = true
    r.controller.setForeground(true)
    await settle()

    expect(r.controller.snapshot()).toMatchObject({ engaged: true, reason: '' })
    expect(r.module.begin).toHaveBeenCalledTimes(2)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
    expect(r.backend.playing).toBe(true)
    expect(r.backend.pause).not.toHaveBeenCalled()
  })
})

describe('Android: a lost device', () => {
  it('the module saying so ends the monitor with the device-lost line; nothing is re-admitted', async () => {
    const r = await engagedRig()
    r.interrupt('device-lost')
    await settle()

    expect(r.controller.snapshot()).toMatchObject({
      enabled: true,
      engaged: false,
      available: false,
      reason: 'device-lost',
      queueMs: null
    })
    // time passes: the controller reads nothing more and begins nothing
    jest.advanceTimersByTime(5000)
    await settle()
    expect(r.module.begin).toHaveBeenCalledTimes(1)
    expect(r.backend.playing).toBe(true)
    expect(r.backend.pause).not.toHaveBeenCalled()
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('is also found by the status read when the event is missed', async () => {
    const r = await engagedRig()
    r.interrupt('device-lost', false)
    jest.advanceTimersByTime(5000)
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'device-lost' })
  })

  it('a late event from an earlier session does not end the running one', async () => {
    const r = await engagedRig()
    DeviceEventEmitter.emit('voiceMonitorState', { running: false, reason: 'device-lost' })
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.module.status).toHaveBeenCalled()
  })
})

describe('Android: Training takes the microphone', () => {
  it('the monitor lets go first, and only then can the capture owner be taken', async () => {
    const r = await engagedRig()
    expect(r.trainingStart()).toBe('busy') // the control: the monitor holds the owner

    await r.controller.releaseForMic()
    expect(r.module.end).toHaveBeenCalledWith(1)
    expect(r.trainingStart()).toBe('ok')
    expect(r.controller.snapshot().engaged).toBe(false)
    expect(r.module.setMonitorLease).not.toHaveBeenCalled()
  })

  it('after Training the next Play engages again', async () => {
    const r = await engagedRig()
    await r.controller.releaseForMic()
    expect(r.controller.snapshot().engaged).toBe(false)
    r.pauseSong() // Training stopped the song
    await settle()
    r.resumeSong()
    await settle()
    expect(r.controller.snapshot().engaged).toBe(true)
    expect(r.module.begin).toHaveBeenLastCalledWith(0, 2)
    expect(r.backend.reopenAroundSessionChange).not.toHaveBeenCalled()
  })

  it('while Training holds the microphone a begin is refused as busy and holds nothing', async () => {
    const r = trackedRig({ playing: true, saved: { enabled: true, gainDb: 0 } })
    expect(r.trainingStart()).toBe('ok')
    await settle()
    expect(r.controller.snapshot()).toMatchObject({ engaged: false, reason: 'busy' })
    expect(r.module.end).not.toHaveBeenCalled()
  })
})

describe('acquireWithoutSession', () => {
  const starting = (overrides: Partial<{ ok: boolean; error: string }> = {}) => {
    const start = jest.fn(async (_uid: string) => ({ ok: true, ...overrides }))
    const stop = jest.fn(async () => undefined)
    return { start, stop }
  }

  it('starts once with no device and stops once however often it is released', async () => {
    const { start, stop } = starting()
    const lease = await acquireWithoutSession({ requestPermission: false, start, stop })
    expect(start).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith('')
    expect(stop).not.toHaveBeenCalled()
    await lease.release()
    await lease.release()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('a cancelled acquisition starts nothing', async () => {
    const { start, stop } = starting()
    await expect(
      acquireWithoutSession({ requestPermission: false, shouldContinue: () => false, start, stop })
    ).rejects.toThrow(/cancelled/)
    expect(start).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })

  it('a refused start rejects, with no stop (the start cleans up after itself) and no restore marker', async () => {
    const { start, stop } = starting({ ok: false, error: 'busy' })
    const failure = await acquireWithoutSession({ requestPermission: false, start, stop }).catch(error => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toMatch(/busy/)
    // an error with a cause is how the iOS coordinator says "the session was not restored"
    expect((failure as Error & { cause?: unknown }).cause).toBeUndefined()
    expect(stop).not.toHaveBeenCalled()
  })

  it('a stop that failed is tried again by the next release', async () => {
    const stop = jest.fn().mockRejectedValueOnce(new Error('bridge down')).mockResolvedValue(undefined)
    const lease = await acquireWithoutSession({ requestPermission: false, start: async () => ({ ok: true }), stop })
    await expect(lease.release()).rejects.toThrow('bridge down')
    await lease.release()
    await lease.release()
    expect(stop).toHaveBeenCalledTimes(2)
  })
})

describe('the shared controller on Android', () => {
  type Fresh = typeof import('../src/playback/voice-monitor')

  function loadShared(): {
    fresh: Fresh
    module: ReturnType<typeof rig>['module']
    iosAcquire: jest.Mock
    iosRetry: jest.Mock
    nativeModules: Record<string, unknown>
  } {
    // The module fake with its song host open; the rig's own controller is not used.
    const r = rig({ playing: true })
    r.detach()
    const iosAcquire = jest.fn(async () => {
      throw new Error('the iOS coordinator was used on Android')
    })
    const iosRetry = jest.fn(async () => undefined)
    const stored = { formatVersion: 1, enabled: false, gainDb: 0 }
    const preferences = { load: async () => ({ ...stored }), save: async () => stored }
    let fresh!: Fresh
    let nativeModules!: Record<string, unknown>
    jest.isolateModules(() => {
      jest.doMock('../src/playback/voice-monitor-availability', () => ({
        voiceMonitorShown: (platform: string) => platform === 'android'
      }))
      jest.doMock('../src/ios-audio-input-session', () => ({
        acquireIosVoiceMonitorSession: iosAcquire,
        retryIosAudioInputSessionRelease: iosRetry
      }))
      jest.doMock('../src/android-audio-input-session', () => ({
        androidMicrophonePermission: { check: async () => true, request: async () => true }
      }))
      jest.doMock('../src/playback/preferences', () => ({
        ...jest.requireActual('../src/playback/preferences'),
        voiceMonitorPreference: preferences
      }))
      const rn = require('react-native') as typeof import('react-native')
      nativeModules = rn.NativeModules as unknown as Record<string, unknown>
      nativeModules.VoiceMonitor = r.module
      fresh = require('../src/playback/voice-monitor') as Fresh
    })
    jest.dontMock('../src/playback/voice-monitor-availability')
    jest.dontMock('../src/ios-audio-input-session')
    jest.dontMock('../src/android-audio-input-session')
    jest.dontMock('../src/playback/preferences')
    return { fresh, module: r.module, iosAcquire, iosRetry, nativeModules }
  }

  it('is built on Android when the flag shows it, and engages, releases and hands over without the iOS coordinator', async () => {
    const { fresh, module, iosAcquire, iosRetry, nativeModules } = loadShared()
    try {
      const controller = fresh.sharedVoiceMonitor('android')
      expect(controller).not.toBeNull()
      expect(fresh.sharedVoiceMonitor('ios')).toBeNull()
      const subscribe = jest.fn(() => () => undefined)
      const backend = {
        kind: 'android-native',
        playing: true,
        pause: jest.fn(),
        subscribe,
        reopenAroundSessionChange: jest.fn(async (change: () => Promise<void>) => change())
      }
      const resume = jest.fn()
      controller!.attach({ backend: backend as unknown as VoiceMonitorSong['backend'], resume })
      // the shared Android controller follows the song, and a tap engages on a playing one
      expect(subscribe).toHaveBeenCalledTimes(1)
      await controller!.setEnabled(true, true)
      await settle()

      expect(controller!.snapshot()).toMatchObject({ engaged: true, reason: '' })
      expect(module.begin).toHaveBeenCalledTimes(1)
      expect(module.setMonitorLease).not.toHaveBeenCalled()
      expect(backend.pause).not.toHaveBeenCalled()
      expect(backend.reopenAroundSessionChange).not.toHaveBeenCalled()
      expect(resume).not.toHaveBeenCalled()

      await fresh.releaseVoiceMonitorForMic()
      expect(module.end).toHaveBeenCalledWith(1)
      expect(controller!.snapshot().engaged).toBe(false)
      expect(iosAcquire).not.toHaveBeenCalled()
      expect(iosRetry).not.toHaveBeenCalled()
    } finally {
      delete nativeModules.VoiceMonitor
      jest.clearAllTimers()
    }
  })
})

describe("Training's microphone start on Android releases the voice monitor first", () => {
  type MicModule = typeof import('../src/training/mic')

  function loadMic(
    release: () => Promise<void>,
    acquire: (options: unknown) => Promise<unknown>
  ): MicModule {
    let mic!: MicModule
    jest.isolateModules(() => {
      const rn = require('react-native') as typeof import('react-native')
      rn.Platform.OS = 'android'
      jest.doMock('../src/android-audio-input-session', () => ({
        acquireAndroidAudioInputSession: acquire,
        androidAudioInputStats: async () => null,
        listAndroidAudioInputs: async () => [],
        subscribeAndroidAudioInputFrames: () => () => undefined,
        subscribeAndroidAudioInputState: () => () => undefined
      }))
      jest.doMock('../src/playback/voice-monitor', () => ({ releaseVoiceMonitorForMic: release }))
      mic = require('../src/training/mic') as MicModule
    })
    jest.dontMock('../src/android-audio-input-session')
    jest.dontMock('../src/playback/voice-monitor')
    return mic
  }

  const androidLease = (release: () => Promise<void>) => ({
    generation: 5,
    device: { uid: 'android:7', label: 'Headset', channels: 1, transport: 'wired' },
    channel: 0,
    negotiated: {
      deviceUid: 'android:7',
      sampleRate: 48_000,
      deviceChannels: 1,
      selectedChannel: 0,
      sampleFormat: 'float32',
      sharingMode: 'shared',
      performanceMode: 'low-latency',
      inputPreset: 'voice-performance-verified',
      timestampSource: 'aaudio'
    },
    release,
    retryRelease: release
  })

  it('lets go of the monitor, and only then asks for the capture owner the monitor was holding', async () => {
    const order: string[] = []
    let monitorHolds = true
    const release = jest.fn(async () => {
      order.push('release:begin')
      await Promise.resolve()
      await Promise.resolve()
      monitorHolds = false
      order.push('release:end')
    })
    const leaseRelease = jest.fn(async () => undefined)
    const acquire = jest.fn(async () => {
      order.push('acquire')
      // what Kotlin's one ownership gate answers while the monitor holds it
      if (monitorHolds) throw new Error('Android audio input is already active')
      return androidLease(leaseRelease)
    })
    const { TrainingMicrophone } = loadMic(release, acquire)
    const mic = new TrainingMicrophone()
    await expect(mic.start(() => 0, jest.fn())).resolves.toEqual({ ok: true })
    expect(order).toEqual(['release:begin', 'release:end', 'acquire'])
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ owner: 'vocal-training', requestPermission: true }))
    await mic.stop()
    expect(leaseRelease).toHaveBeenCalledTimes(1)
  })
})

describe('the VoiceMonitor module binding on Android', () => {
  const full = () => ({
    routeFacts: jest.fn(async () => ({ output: 'Headphones', inputUid: 'android:7', refusal: '' })),
    begin: jest.fn(async () => ({ ok: true, reason: '', queueMs: 31 })),
    setGain: jest.fn(async () => true),
    status: jest.fn(async () => ({ running: true, reason: '', queueMs: 31, peak: 7, missingFrames: 2, droppedBlocks: 1 })),
    end: jest.fn(async () => ({ ok: true })),
    setMonitorLease: jest.fn(async () => undefined),
    addListener: jest.fn(),
    removeListeners: jest.fn()
  })

  it('is the module where it exists, and an inert stub where it does not', async () => {
    expect(createVoiceMonitorNative('android', { VoiceMonitor: full() }).present).toBe(true)
    const absent = createVoiceMonitorNative('android', {})
    expect(absent.present).toBe(false)
    await expect(absent.begin(0, 1)).resolves.toMatchObject({ ok: false })
    await expect(absent.routeFacts()).resolves.toMatchObject({ refusal: 'route-unknown' })
    expect(createVoiceMonitorNative('web', { VoiceMonitor: full() }).present).toBe(false)
  })

  it('passes the pinned arguments through and parses what the module answers', async () => {
    const module = full()
    const native = createVoiceMonitorNative('android', { VoiceMonitor: module })
    await expect(native.routeFacts()).resolves.toEqual({ output: 'Headphones', inputUid: 'android:7', refusal: '' })
    await expect(native.begin(-3, 9)).resolves.toEqual({ ok: true, reason: '', queueMs: 31 })
    expect(module.begin).toHaveBeenCalledWith(-3, 9)
    await expect(native.setGain(2)).resolves.toBe(true)
    expect(module.setGain).toHaveBeenCalledWith(2)
    // the peak is a linear level: an out-of-range answer is brought into 0..1
    await expect(native.status()).resolves.toEqual({
      running: true, reason: '', queueMs: 31, peak: 1, missingFrames: 2, droppedBlocks: 1
    })
    await expect(native.end(9)).resolves.toEqual({ ok: true })
    expect(module.end).toHaveBeenCalledWith(9)
  })

  it('has no session lease: the lease call answers without reaching the module', async () => {
    const module = full()
    const native = createVoiceMonitorNative('android', { VoiceMonitor: module })
    await expect(native.setMonitorLease(true)).resolves.toBeUndefined()
    await expect(native.setMonitorLease(false)).resolves.toBeUndefined()
    expect(module.setMonitorLease).not.toHaveBeenCalled()
    // the iOS binding of the same module does pass it on
    await createVoiceMonitorNative('ios', { VoiceMonitor: module }).setMonitorLease(true)
    expect(module.setMonitorLease).toHaveBeenCalledWith(true)
  })

  it('reads a malformed answer as a refusal, never as success', async () => {
    const module = full()
    module.begin.mockResolvedValueOnce({ ok: 'yes' } as never)
    const native = createVoiceMonitorNative('android', { VoiceMonitor: module })
    await expect(native.begin(0, 1)).resolves.toMatchObject({ ok: false })
    module.end.mockResolvedValueOnce(undefined as never)
    await expect(native.end(1)).resolves.toEqual({ ok: false })
    module.setGain.mockResolvedValueOnce('true' as never)
    await expect(native.setGain(0)).resolves.toBe(false)
  })

  it('delivers voiceMonitorState events to the subscriber until it unsubscribes, with the module counting listeners', () => {
    const module = full()
    const native = createVoiceMonitorNative('android', { VoiceMonitor: module })
    const heard: unknown[] = []
    const unsubscribe = native.subscribeState(event => heard.push(event))
    expect(module.addListener).toHaveBeenCalledWith('voiceMonitorState')
    DeviceEventEmitter.emit('voiceMonitorState', { running: false, reason: 'device-lost' })
    DeviceEventEmitter.emit('voiceMonitorState', { running: 'no', reason: 5 })
    expect(heard).toEqual([
      { running: false, reason: 'device-lost' },
      { running: false, reason: '' }
    ])
    unsubscribe()
    expect(module.removeListeners).toHaveBeenCalledWith(1)
    DeviceEventEmitter.emit('voiceMonitorState', { running: false, reason: 'background' })
    expect(heard).toHaveLength(2)
  })
})

describe('the microphone permission and Settings on Android', () => {
  const permissionApi = (granted: boolean, requestResult = true) => {
    const state = { granted }
    return {
      state,
      api: {
        check: jest.fn(async () => state.granted),
        request: jest.fn(async () => {
          state.granted = requestResult
          return requestResult
        })
      }
    }
  }

  it('reads granted as Granted and anything else as Undetermined, so the first tap can ask', async () => {
    const { api } = permissionApi(false)
    const system = createVoiceMonitorSystem('android', api)
    await expect(system.checkPermission()).resolves.toBe('Undetermined')
    expect(api.request).not.toHaveBeenCalled()
    const granted = permissionApi(true)
    await expect(createVoiceMonitorSystem('android', granted.api).checkPermission()).resolves.toBe('Granted')
  })

  it('answers a request by the system, and remembers a refusal until the system reports granted', async () => {
    const { state, api } = permissionApi(false, false)
    const system = createVoiceMonitorSystem('android', api)
    await expect(system.requestPermission()).resolves.toBe('Denied')
    await expect(system.checkPermission()).resolves.toBe('Denied')
    expect(api.request).toHaveBeenCalledTimes(1)
    state.granted = true
    await expect(system.checkPermission()).resolves.toBe('Granted')
    // and it is forgotten: revoked again later, it is undetermined (never the old refusal)
    state.granted = false
    await expect(system.checkPermission()).resolves.toBe('Undetermined')
  })

  it('opens Settings through Linking and never throws if it cannot', async () => {
    const open = jest.spyOn(Linking, 'openSettings').mockRejectedValueOnce(new Error('no activity'))
    try {
      createVoiceMonitorSystem('android', permissionApi(true).api).openSettings()
      await settle()
      expect(open).toHaveBeenCalledTimes(1)
    } finally {
      open.mockRestore()
    }
  })

  it('does not touch the iOS permission path', async () => {
    const { AudioManager } = require('react-native-audio-api') as typeof import('react-native-audio-api')
    const check = jest.spyOn(AudioManager, 'checkRecordingPermissions')
    const request = jest.spyOn(AudioManager, 'requestRecordingPermissions')
    try {
      const system = createVoiceMonitorSystem('android', permissionApi(true).api)
      await system.checkPermission()
      await system.requestPermission()
      expect(check).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
    } finally {
      check.mockRestore()
      request.mockRestore()
    }
  })
})
