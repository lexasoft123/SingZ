import {
  IosAudioInputSessionCoordinator,
  acquireIosVoiceMonitorSession,
  subscribeIosAudioInputFrames,
  subscribeIosAudioInputState,
  type IosAudioInputLeaseNative,
  type IosAudioSessionOwner
} from '../src/ios-audio-input-session'
import { NativeEventEmitter, NativeModules } from 'react-native'

const harness = (permission: 'Undetermined' | 'Denied' | 'Granted' = 'Granted') => {
  const calls: string[] = []
  let currentPermission = permission
  let currentInput = 'built-in'
  let sessionCategory: 'playback' | 'playAndRecord' = 'playback'
  let availableInputs: Array<{ id: string }> | undefined = [
    { id: 'built-in' },
    { id: 'usb' },
    { id: 'usb-interface' }
  ]
  const owner: IosAudioSessionOwner = {
    checkRecordingPermissions: async () => currentPermission,
    requestRecordingPermissions: async () => {
      calls.push('permission:request')
      currentPermission = 'Granted'
      return currentPermission
    },
    setAudioSessionOptions: (options) => {
      calls.push(`options:${options.iosCategory}`)
      sessionCategory = options.iosCategory
    },
    setAudioSessionActivity: async (active) => {
      calls.push(`active:${active}`)
    },
    getDevicesInfo: async () =>
      sessionCategory === 'playback'
        ? { availableInputs: [], currentInputs: [] }
        : { availableInputs, currentInputs: [{ id: currentInput }] },
    setInputDevice: async (id) => {
      calls.push(`input:${id}`)
      if (sessionCategory === 'playback')
        throw new Error('input selection is unavailable in playback mode')
      currentInput = id
    }
  }
  const native: IosAudioInputLeaseNative = {
    prepareCapturePreferences: async (uid, channels, duration, timeout) => {
      calls.push(`preferences:${uid}:${channels}:${duration}:${timeout}`)
      return { ok: true, token: '11' }
    },
    restoreCapturePreferences: async (token) => {
      calls.push(`preferences:restore:${token}`)
    },
    abandonCapturePreferences: async (token) => {
      calls.push(`preferences:abandon:${token}`)
    },
    verifyCaptureSession: async (uid, channels) => {
      calls.push(`verify:capture:${uid}:${channels}`)
    },
    verifyPlaybackSession: async () => {
      calls.push('verify:playback')
    },
    acquireLease: async (uid, channels) => {
      calls.push(`lease:acquire:${uid}:${channels}`)
      return '7'
    },
    releaseLease: async (token) => {
      calls.push(`lease:release:${token}`)
    },
    startCapture: async () => ({ ok: true, sampleRate: 48000 }),
    stopCapture: async () => undefined
  }
  return {
    calls,
    owner,
    native,
    setAvailableInputs: (inputs: Array<{ id: string }> | undefined) => {
      availableInputs = inputs
    }
  }
}

describe('iOS audio input session lease', () => {
  test('subscribes through the native emitter so RCTEventEmitter observes listeners', () => {
    const remove = jest.fn()
    NativeModules.AudioInputSession = {
      addListener: jest.fn(),
      removeListeners: jest.fn()
    }
    const addListener = jest
      .spyOn(NativeEventEmitter.prototype, 'addListener')
      .mockReturnValue(
        { remove } as unknown as ReturnType<NativeEventEmitter['addListener']>
      )
    const frameCallback = jest.fn()
    const stateCallback = jest.fn()
    const unsubscribeFrame = subscribeIosAudioInputFrames(frameCallback)
    const unsubscribeState = subscribeIosAudioInputState(stateCallback)
    expect(addListener.mock.calls[0][0]).toBe('singzAudioInputFrame')
    const frameListener = addListener.mock.calls[0][1] as
      (value: unknown) => void
    frameListener({ startFlags: 0, endFlags: 0 })
    frameListener({ startFlags: -1, endFlags: 0 })
    expect(frameCallback).toHaveBeenCalledTimes(1)
    expect(addListener).toHaveBeenNthCalledWith(
      2,
      'singzAudioInputState',
      stateCallback
    )
    unsubscribeFrame()
    unsubscribeState()
    expect(remove).toHaveBeenCalledTimes(2)
    addListener.mockRestore()
  })

  test('starts generation-bound native capture after the lease and stops it before release', async () => {
    const h = harness()
    h.native.startCapture = async (token, uid, channel, generation) => {
      h.calls.push(`capture:start:${token}:${uid}:${channel}:${generation}`)
      return { ok: true, sampleRate: 48000 }
    }
    h.native.stopCapture = async (generation) => {
      h.calls.push(`capture:stop:${generation}`)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb', channel: 2 })
    expect(lease.generation).toBe(1)
    expect(h.calls.at(-1)).toBe('capture:start:7:ios:usb:2:1')
    await lease.release()
    expect(h.calls.indexOf('capture:stop:1')).toBeLessThan(
      h.calls.indexOf('lease:release:7')
    )
  })

  test('retries a delayed iOS route notification without cycling the owned session', async () => {
    const h = harness()
    let leaseNumber = 7
    let starts = 0
    h.native.acquireLease = async (uid, channels) => {
      const token = String(leaseNumber++)
      h.calls.push(`lease:acquire:${token}:${uid}:${channels}`)
      return token
    }
    h.native.startCapture = async (token, uid, channel, generation) => {
      h.calls.push(`capture:start:${token}:${uid}:${channel}:${generation}`)
      if (++starts === 1)
        throw new Error('iOS audio route changed after the input session was prepared')
      return { ok: true, sampleRate: 48000 }
    }
    h.native.stopCapture = async (generation) => {
      h.calls.push(`capture:stop:${generation}`)
    }

    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb', channel: 2 })

    expect(lease.generation).toBe(1)
    expect(h.calls).toContain('lease:release:7')
    expect(h.calls).toContain('verify:capture:ios:usb:3')
    expect(h.calls.at(-1)).toBe('capture:start:8:ios:usb:2:1')
    expect(h.calls.filter((call) => call === 'options:playAndRecord')).toHaveLength(1)
    expect(h.calls).not.toContain('options:playback')

    await lease.release()
    expect(h.calls.indexOf('capture:stop:1')).toBeLessThan(
      h.calls.indexOf('lease:release:8')
    )
  })

  test('restores playback when a route retry confirms that the selected input is gone', async () => {
    const h = harness()
    let verifications = 0
    h.native.startCapture = async () => {
      throw new Error('iOS audio route changed while opening RemoteIO')
    }
    h.native.verifyCaptureSession = async (uid, channels) => {
      h.calls.push(`verify:capture:${uid}:${channels}`)
      if (++verifications > 1) throw new Error('selected input is no longer active')
    }

    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(
      coordinator.acquire({ deviceUid: 'ios:usb', channel: 2 })
    ).rejects.toThrow('selected input is no longer active')
    expect(h.calls).toContain('lease:release:7')
    expect(h.calls.slice(-4)).toEqual([
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
  })

  test('does not retry an unrelated native capture failure', async () => {
    const h = harness()
    h.native.startCapture = async () => {
      throw new Error('RemoteIO render callback failed')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)

    await expect(coordinator.acquire()).rejects.toThrow(
      'RemoteIO render callback failed'
    )
    expect(
      h.calls.filter((call) => call.startsWith('lease:acquire:'))
    ).toHaveLength(1)
  })

  test('held native stop completion blocks lease, route, and playback cleanup', async () => {
    const h = harness()
    let completeStop!: () => void
    let observeStopStart!: () => void
    const stopStarted = new Promise<void>((resolve) => {
      observeStopStart = resolve
    })
    h.native.stopCapture = (generation) => {
      h.calls.push(`capture:stop:${generation}`)
      observeStopStart()
      return new Promise<void>((resolve) => {
        completeStop = resolve
      })
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    const beforeRelease = h.calls.length
    const releasing = lease.release()
    await stopStarted
    expect(h.calls.slice(beforeRelease)).toEqual(['capture:stop:1'])

    completeStop()
    await releasing
    const cleanup = h.calls.slice(beforeRelease)
    expect(cleanup.indexOf('capture:stop:1')).toBeLessThan(
      cleanup.indexOf('lease:release:7')
    )
    expect(cleanup.indexOf('lease:release:7')).toBeLessThan(
      cleanup.indexOf('preferences:restore:11')
    )
    expect(cleanup.indexOf('preferences:restore:11')).toBeLessThan(
      cleanup.indexOf('options:playback')
    )
  })

  test('deactivates before configuration, exposes USB channel 3, and restores in order', async () => {
    const h = harness()
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({
      deviceUid: 'ios:usb-interface',
      channel: 2
    })
    await lease.release()
    expect(h.calls).toEqual([
      'active:false',
      'options:playAndRecord',
      'active:true',
      'input:usb-interface',
      'preferences:ios:usb-interface:3:0.005:1500',
      'verify:capture:ios:usb-interface:3',
      'lease:acquire:ios:usb-interface:3',
      'lease:release:7',
      'preferences:restore:11',
      'input:built-in',
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
  })

  test('never prompts or mutates the session without an explicit permission request', async () => {
    const h = harness('Undetermined')
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(coordinator.acquire()).rejects.toThrow('must be requested')
    expect(h.calls).toEqual([])
  })

  test('explicit permission request precedes session deactivation', async () => {
    const h = harness('Undetermined')
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ requestPermission: true })
    expect(h.calls.slice(0, 3)).toEqual([
      'permission:request',
      'active:false',
      'options:playAndRecord'
    ])
    await lease.release()
  })

  test('read-only verification catches a swallowed capture configuration error', async () => {
    const h = harness()
    h.native.verifyCaptureSession = async () => {
      h.calls.push('verify:capture:failed')
      throw new Error('play-and-record category was not applied')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(coordinator.acquire()).rejects.toThrow('category was not applied')
    expect(h.calls).toContain('verify:capture:failed')
    expect(h.calls.slice(-4)).toEqual([
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
  })

  test('native lease failure restores preferences, input, and playback', async () => {
    const h = harness()
    h.native.acquireLease = async () => {
      h.calls.push('lease:failed')
      throw new Error('route changed')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(coordinator.acquire({ deviceUid: 'ios:usb' })).rejects.toThrow(
      'route changed'
    )
    expect(h.calls.slice(-6)).toEqual([
      'preferences:restore:11',
      'input:built-in',
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
  })

  test('preserves acquisition and restoration failures and latches recovery until retry', async () => {
    const h = harness()
    let failAcquire = true
    let failPlaybackVerification = true
    h.native.acquireLease = async (uid, channels) => {
      h.calls.push(`lease:acquire:${uid}:${channels}`)
      if (failAcquire) throw new Error('capture route changed')
      return '8'
    }
    h.native.verifyPlaybackSession = async () => {
      h.calls.push('verify:playback')
      if (failPlaybackVerification) throw new Error('playback category mismatch')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(coordinator.acquire()).rejects.toThrow(
      'capture route changed; cleaning up iOS audio input also failed: verify restored playback: playback category mismatch'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    failPlaybackVerification = false
    await coordinator.retryRelease()
    failAcquire = false
    const lease = await coordinator.acquire()
    await lease.release()
  })

  test('unplugged route cleanup is aggregated but verified playback permits future capture', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
      throw new Error('interface unplugged')
    }
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in') {
        h.calls.push(`input:${id}`)
        throw new Error('previous route vanished')
      }
      await originalSetInputDevice(id)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    h.setAvailableInputs([{ id: 'usb' }])
    await expect(lease.release()).rejects.toThrow(
      'restore capture preferences: interface unplugged; restore previous input: previous route vanished'
    )
    expect(h.calls).toContain('preferences:abandon:11')
    expect(h.calls.slice(-4)).toEqual([
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])

    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
    }
    h.owner.setInputDevice = originalSetInputDevice
    const next = await coordinator.acquire()
    await next.release()
  })

  test('present previous input failure stays latched and retry reattempts only pending work', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    let failPreviousInput = true
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('input switch temporarily busy')
      }
      await originalSetInputDevice(id)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    await expect(lease.release()).rejects.toThrow(
      'restore previous input: input switch temporarily busy'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')

    const restorePreferenceCalls = h.calls.filter(
      (call) => call === 'preferences:restore:11'
    ).length
    const releaseLeaseCalls = h.calls.filter(
      (call) => call === 'lease:release:7'
    ).length
    failPreviousInput = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'preferences:restore:11')
    ).toHaveLength(restorePreferenceCalls)
    expect(h.calls.filter((call) => call === 'lease:release:7')).toHaveLength(
      releaseLeaseCalls
    )
    expect(h.calls.filter((call) => call === 'input:built-in')).toHaveLength(2)
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(2)
    expect(h.calls).toContain('verify:capture:ios:usb:1')
    expect(
      h.calls.filter((call) => call === 'lease:acquire:ios:usb:1')
    ).toHaveLength(1)
    const next = await coordinator.acquire()
    await next.release()
  })

  test('known-gone previous input failure does not retain recovery', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in') {
        h.calls.push(`input:${id}`)
        throw new Error('saved input was unplugged')
      }
      await originalSetInputDevice(id)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    h.setAvailableInputs([{ id: 'usb' }])
    await expect(lease.release()).rejects.toThrow(
      'restore previous input: saved input was unplugged'
    )
    h.owner.setInputDevice = originalSetInputDevice
    const next = await coordinator.acquire()
    await next.release()
  })

  test('unknown previous input inventory keeps restoration latched', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    const originalGetDevicesInfo = h.owner.getDevicesInfo
    let failPreviousInput = true
    let failInventory = false
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('input switch unavailable')
      }
      await originalSetInputDevice(id)
    }
    h.owner.getDevicesInfo = async () => {
      if (failInventory) throw new Error('input inventory unavailable')
      return originalGetDevicesInfo()
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    failInventory = true
    await expect(lease.release()).rejects.toThrow(
      'restore previous input: input switch unavailable; classify previous input availability: input inventory unavailable'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    failPreviousInput = false
    await expect(coordinator.retryRelease()).rejects.toThrow(
      're-enter capture session for cleanup: input inventory unavailable'
    )
    expect(h.calls.slice(-4)).toEqual([
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    failInventory = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(3)
    const next = await coordinator.acquire()
    await next.release()
  })

  test('native lease release failure stays latched until retry clears the token', async () => {
    const h = harness()
    let failRelease = true
    h.native.releaseLease = async (token) => {
      h.calls.push(`lease:release:${token}`)
      if (failRelease) throw new Error('native registry busy')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire()
    await expect(lease.release()).rejects.toThrow(
      'release native lease: native registry busy'
    )
    expect(h.calls.slice(-4)).toEqual([
      'active:false',
      'options:playback',
      'active:true',
      'verify:playback'
    ])
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    failRelease = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(1)
    const next = await coordinator.acquire()
    await next.release()
  })

  test('capture stop failure blocks every lease, route, and playback cleanup until retry', async () => {
    const h = harness()
    let stopFails = true
    h.native.stopCapture = async (generation) => {
      h.calls.push(`capture:stop:${generation}`)
      if (stopFails) throw new Error('delivery join failed')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    const beforeRelease = h.calls.length
    await expect(lease.release()).rejects.toThrow(
      'stop native capture: delivery join failed'
    )
    expect(h.calls.slice(beforeRelease)).toEqual(['capture:stop:1'])
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')

    stopFails = false
    const retryStart = h.calls.length
    await coordinator.retryRelease()
    const retryCalls = h.calls.slice(retryStart)
    expect(retryCalls[0]).toBe('capture:stop:1')
    expect(retryCalls.indexOf('capture:stop:1')).toBeLessThan(
      retryCalls.indexOf('lease:release:7')
    )
    expect(retryCalls.indexOf('lease:release:7')).toBeLessThan(
      retryCalls.indexOf('options:playback')
    )
  })

  test('present-route preference failure stays latched when safe abandon rejects', async () => {
    const h = harness()
    let transientFailure = true
    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
      if (transientFailure) throw new Error('buffer duration temporarily busy')
    }
    h.native.abandonCapturePreferences = async (token) => {
      h.calls.push(`preferences:abandon:${token}`)
      throw new Error('saved input route is still present')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire()
    await expect(lease.release()).rejects.toThrow(
      'restore capture preferences: buffer duration temporarily busy; abandon obsolete capture preferences: saved input route is still present'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    transientFailure = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(2)
    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
    }
    const next = await coordinator.acquire()
    await next.release()
  })

  test('cleanup reentry handles a gone capture route with the previous input present', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    let capturedRoutePresent = true
    let failPreviousInput = true
    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
      throw new Error('captured route preference unavailable')
    }
    h.native.abandonCapturePreferences = async (token) => {
      h.calls.push(`preferences:abandon:${token}`)
      if (capturedRoutePresent) throw new Error('captured route is still present')
    }
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('previous input temporarily busy')
      }
      await originalSetInputDevice(id)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    await expect(lease.release()).rejects.toThrow(
      'captured route is still present'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')

    capturedRoutePresent = false
    failPreviousInput = false
    h.setAvailableInputs([{ id: 'built-in' }])
    await expect(coordinator.retryRelease()).rejects.toThrow(
      'restore capture preferences: captured route preference unavailable'
    )
    expect(h.calls).toContain('verify:capture:ios:built-in:1')
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(2)
    h.native.restoreCapturePreferences = async (token) => {
      h.calls.push(`preferences:restore:${token}`)
    }
    const next = await coordinator.acquire()
    await next.release()
  })

  test('pending cleanup reenters capture after playback activation rejected', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    const originalSetAudioSessionOptions = h.owner.setAudioSessionOptions
    const originalSetAudioSessionActivity = h.owner.setAudioSessionActivity
    let failPreviousInput = true
    let restoringPlayback = false
    let failPlaybackActivation = true
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('previous input cleanup pending')
      }
      await originalSetInputDevice(id)
    }
    h.owner.setAudioSessionOptions = (options) => {
      originalSetAudioSessionOptions(options)
      restoringPlayback = options.iosCategory === 'playback'
    }
    h.owner.setAudioSessionActivity = async (active) => {
      await originalSetAudioSessionActivity(active)
      if (active && restoringPlayback && failPlaybackActivation)
        throw new Error('playback activation rejected after options applied')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    await expect(lease.release()).rejects.toThrow(
      'reactivate playback session: playback activation rejected after options applied'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')

    failPreviousInput = false
    failPlaybackActivation = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(2)
    expect(h.calls).toContain('verify:capture:ios:usb:1')
    const next = await coordinator.acquire()
    await next.release()
  })

  test('pending cleanup reenters capture after playback verification failed', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    let failPreviousInput = true
    let failPlaybackVerification = true
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('previous input cleanup pending')
      }
      await originalSetInputDevice(id)
    }
    h.native.verifyPlaybackSession = async () => {
      h.calls.push('verify:playback')
      if (failPlaybackVerification)
        throw new Error('playback verification failed after category switch')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    await expect(lease.release()).rejects.toThrow(
      'verify restored playback: playback verification failed after category switch'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')

    failPreviousInput = false
    failPlaybackVerification = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(2)
    expect(h.calls).toContain('verify:capture:ios:usb:1')
    const next = await coordinator.acquire()
    await next.release()
  })

  test('playback re-restore failure after cleanup stays latched without another capture reentry', async () => {
    const h = harness()
    const originalSetInputDevice = h.owner.setInputDevice
    const originalSetAudioSessionOptions = h.owner.setAudioSessionOptions
    const originalSetAudioSessionActivity = h.owner.setAudioSessionActivity
    let failPreviousInput = true
    let restoringPlayback = false
    let failPlaybackActivation = false
    h.owner.setInputDevice = async (id) => {
      if (id === 'built-in' && failPreviousInput) {
        h.calls.push(`input:${id}`)
        throw new Error('previous input temporarily busy')
      }
      await originalSetInputDevice(id)
    }
    h.owner.setAudioSessionOptions = (options) => {
      originalSetAudioSessionOptions(options)
      restoringPlayback = options.iosCategory === 'playback'
    }
    h.owner.setAudioSessionActivity = async (active) => {
      await originalSetAudioSessionActivity(active)
      if (active && restoringPlayback && failPlaybackActivation)
        throw new Error('playback reactivation failed')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire({ deviceUid: 'ios:usb' })
    await expect(lease.release()).rejects.toThrow(
      'previous input temporarily busy'
    )

    failPreviousInput = false
    failPlaybackActivation = true
    await expect(coordinator.retryRelease()).rejects.toThrow(
      'reactivate playback session: playback reactivation failed'
    )
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    const captureTransitions = h.calls.filter(
      (call) => call === 'options:playAndRecord'
    ).length
    expect(captureTransitions).toBe(2)

    failPlaybackActivation = false
    await coordinator.retryRelease()
    expect(
      h.calls.filter((call) => call === 'options:playAndRecord')
    ).toHaveLength(captureTransitions)
    const next = await coordinator.acquire()
    await next.release()
  })

  test('playback activation failure stays latched even when verification succeeds', async () => {
    const h = harness()
    let restoringPlayback = false
    let failPlaybackActivation = true
    const originalSetAudioSessionOptions = h.owner.setAudioSessionOptions
    h.owner.setAudioSessionOptions = (options) => {
      originalSetAudioSessionOptions(options)
      restoringPlayback = options.iosCategory === 'playback'
    }
    h.owner.setAudioSessionActivity = async (active) => {
      h.calls.push(`active:${active}`)
      if (active && restoringPlayback && failPlaybackActivation)
        throw new Error('playback activation rejected')
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const lease = await coordinator.acquire()
    await expect(lease.release()).rejects.toThrow(
      'reactivate playback session: playback activation rejected'
    )
    expect(h.calls.at(-1)).toBe('verify:playback')
    await expect(coordinator.acquire()).rejects.toThrow('must be retried')
    failPlaybackActivation = false
    await coordinator.retryRelease()
    const next = await coordinator.acquire()
    await next.release()
  })

  test('concurrent release and acquire are serialized without overlapping leases', async () => {
    const h = harness()
    let finishRelease: (() => void) | undefined
    let releaseCalls = 0
    h.native.releaseLease = async (token) => {
      h.calls.push(`lease:release:start:${token}`)
      if (++releaseCalls === 1)
        await new Promise<void>((resolve) => {
          finishRelease = resolve
        })
      h.calls.push(`lease:release:end:${token}`)
    }
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const first = await coordinator.acquire()
    const releasing = first.release()
    const acquiring = coordinator.acquire()
    // Native capture now retires before the lease, so allow the serialized
    // restoration chain to cross that awaited boundary before inspecting it.
    for (let turn = 0; turn < 10 && !finishRelease; ++turn)
      await Promise.resolve()
    expect(finishRelease).toBeDefined()
    finishRelease?.()
    await releasing
    const second = await acquiring
    expect(h.calls.indexOf('lease:release:end:7')).toBeLessThan(
      h.calls.lastIndexOf('lease:acquire:ios:built-in:1')
    )
    await second.release()
  })
})

test('a failed external route is fully retired before built-in microphone and speaker fallback', async () => {
  const h = harness()
  const prepare = h.native.prepareCapturePreferences
  h.native.prepareCapturePreferences = async (...args) => args[0] === 'ios:usb'
    ? { ok: false, error: 'iOS active input route does not match the selected device' }
    : prepare(...args)
  h.native.selectBuiltInRoute = jest.fn(async () => {
    h.calls.push('route:built-in-speaker')
    await h.owner.setInputDevice('built-in')
    return 'ios:built-in'
  })
  const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
  const lease = await coordinator.acquire({ deviceUid: 'ios:usb', fallbackToBuiltIn: true })
  expect(h.native.selectBuiltInRoute).toHaveBeenCalledTimes(1)
  expect(h.calls.indexOf('verify:playback')).toBeLessThan(h.calls.indexOf('route:built-in-speaker'))
  expect(h.calls).toContain('lease:acquire:ios:built-in:1')
  await lease.release()
})

test('fallback does not switch devices when microphone permission is denied', async () => {
  const h = harness('Denied')
  h.native.selectBuiltInRoute = jest.fn(async () => 'ios:built-in')
  await expect(new IosAudioInputSessionCoordinator(h.owner, h.native).acquire({ fallbackToBuiltIn: true })).rejects.toThrow('permission is denied')
  expect(h.native.selectBuiltInRoute).not.toHaveBeenCalled()
})

test('fallback never overlaps a route whose restoration failed', async () => {
  const h = harness()
  h.native.prepareCapturePreferences = async () => ({ ok: false, token: '11', error: 'iOS audio route changed before capture started' })
  h.native.restoreCapturePreferences = async () => { throw new Error('restore failed') }
  h.native.selectBuiltInRoute = jest.fn(async () => 'ios:built-in')
  await expect(new IosAudioInputSessionCoordinator(h.owner, h.native).acquire({ fallbackToBuiltIn: true })).rejects.toThrow('cleaning up')
  expect(h.native.selectBuiltInRoute).not.toHaveBeenCalled()
})

test('returning to CarPlay explicitly selects its input and validates a fresh lease', async () => {
  const h = harness()
  h.native.selectCarPlayRoute = jest.fn(async () => { await h.owner.setInputDevice('car'); return 'ios:car' })
  const lease = await new IosAudioInputSessionCoordinator(h.owner, h.native).acquire({ preferCarPlay: true, fallbackToBuiltIn: true })
  expect(lease.routeKind).toBe('carplay')
  expect(h.calls).toContain('verify:capture:ios:car:1')
  expect(h.calls).toContain('lease:acquire:ios:car:1')
  await lease.release()
})

test('a CarPlay route that disappears during return falls back to built-in audio', async () => {
  const h = harness()
  h.native.selectCarPlayRoute = jest.fn(async () => { throw new Error('iOS CarPlay microphone is unavailable') })
  h.native.selectBuiltInRoute = jest.fn(async () => 'ios:built-in')
  const lease = await new IosAudioInputSessionCoordinator(h.owner, h.native).acquire({ preferCarPlay: true, fallbackToBuiltIn: true })
  expect(lease.routeKind).toBe('built-in')
  expect(h.native.selectBuiltInRoute).toHaveBeenCalledTimes(1)
  await lease.release()
})

describe('lease-only acquisition for the voice monitor (ADR 0020 decision 4)', () => {
  const nativeWithCapture = (h: ReturnType<typeof harness>) => {
    const startCapture = jest.fn(async () => ({ ok: true, sampleRate: 48000 }))
    const stopCapture = jest.fn(async () => undefined)
    h.native.startCapture = startCapture
    h.native.stopCapture = stopCapture
    h.native.selectBuiltInRoute = jest.fn(async () => 'ios:built-in')
    h.native.selectCarPlayRoute = jest.fn(async () => 'ios:car')
    return { startCapture, stopCapture }
  }

  test('runs the caller start after the lease and its stop before the release, never native capture', async () => {
    const h = harness()
    const { startCapture, stopCapture } = nativeWithCapture(h)
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const start = jest.fn(async (uid: string) => {
      h.calls.push(`monitor:start:${uid}`)
      return { ok: true }
    })
    const stop = jest.fn(async () => {
      h.calls.push('monitor:stop')
    })
    const lease = await coordinator.acquireVoiceMonitor({ requestPermission: false, start, stop })
    expect(h.calls.indexOf('lease:acquire:ios:built-in:1')).toBeGreaterThanOrEqual(0)
    expect(h.calls.indexOf('lease:acquire:ios:built-in:1')).toBeLessThan(h.calls.indexOf('monitor:start:ios:built-in'))
    expect(start).toHaveBeenCalledTimes(1)
    await lease.release()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(h.calls.indexOf('monitor:stop')).toBeLessThan(h.calls.indexOf('lease:release:7'))
    expect(startCapture).not.toHaveBeenCalled()
    expect(stopCapture).not.toHaveBeenCalled()
    // the session is playback again
    expect(h.calls).toContain('verify:playback')
  })

  test('the same coordinator still starts native capture for an ordinary acquire', async () => {
    const h = harness()
    const { startCapture, stopCapture } = nativeWithCapture(h)
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const monitor = await coordinator.acquireVoiceMonitor({
      requestPermission: false,
      start: async () => ({ ok: true }),
      stop: async () => undefined
    })
    await monitor.release()
    expect(startCapture).not.toHaveBeenCalled()
    const training = await coordinator.acquire({ requestPermission: false })
    expect(startCapture).toHaveBeenCalledTimes(1)
    await training.release()
    expect(stopCapture).toHaveBeenCalledTimes(1)
  })

  test('a start that is refused restores the playback session and never runs stop', async () => {
    const h = harness()
    const { startCapture } = nativeWithCapture(h)
    const stop = jest.fn(async () => undefined)
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    await expect(
      coordinator.acquireVoiceMonitor({
        requestPermission: false,
        start: async () => ({ ok: false, error: 'monitor refused' }),
        stop
      })
    ).rejects.toThrow('monitor refused')
    expect(stop).not.toHaveBeenCalled()
    expect(startCapture).not.toHaveBeenCalled()
    expect(h.calls).toContain('verify:playback')
    // the coordinator is free again
    const again = await coordinator.acquireVoiceMonitor({
      requestPermission: false,
      start: async () => ({ ok: true }),
      stop: async () => undefined
    })
    await again.release()
  })

  test('never takes the built-in or CarPlay route: a route failure is the monitor failure', async () => {
    const h = harness()
    nativeWithCapture(h)
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    // A message a restored route failure turns into the recoverable error the
    // built-in fallback listens for, were the fallback ever asked for.
    const start = jest.fn(async () => {
      throw new Error('iOS audio route unavailable')
    })
    await expect(
      coordinator.acquireVoiceMonitor({
        requestPermission: false,
        start,
        stop: async () => undefined,
        // Options the lease-only entry has no way to carry.
        ...({ fallbackToBuiltIn: true, preferBuiltIn: true, preferCarPlay: true } as object)
      })
    ).rejects.toThrow('iOS audio route unavailable')
    expect(start).toHaveBeenCalledTimes(1)
    expect(h.native.selectBuiltInRoute).not.toHaveBeenCalled()
    expect(h.native.selectCarPlayRoute).not.toHaveBeenCalled()
    expect(h.calls.filter(call => call.startsWith('lease:acquire'))).toHaveLength(1)
  })

  test('a held monitor lease refuses an ordinary acquire, and the lease-only entry is exported', async () => {
    expect(typeof acquireIosVoiceMonitorSession).toBe('function')
    const h = harness()
    nativeWithCapture(h)
    const coordinator = new IosAudioInputSessionCoordinator(h.owner, h.native)
    const monitor = await coordinator.acquireVoiceMonitor({
      requestPermission: false,
      start: async () => ({ ok: true }),
      stop: async () => undefined
    })
    await expect(coordinator.acquire({ requestPermission: false })).rejects.toThrow(
      'An iOS audio input session is already active'
    )
    await monitor.release()
  })
})
