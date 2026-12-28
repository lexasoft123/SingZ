import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { MultitrackEngine } from '../../src/renderer/src/audio/engine'
import PlaybackFailurePanel from '../../src/renderer/src/components/PlaybackFailurePanel'
import { NATIVE_PLAYBACK_FAILURE_KEYS, nativePlaybackFailureCopy, type DesktopNativePlaybackFailureCode } from '../../src/renderer/src/audio/native-playback-failure'
import { DesktopNativePlaybackClient, DesktopNativePlaybackError, decideDesktopNativePlayback, prepareDesktopNativePlaybackAhead, type DesktopNativePlaybackEngineRequest } from '../../src/renderer/src/audio/desktop-native-playback'
import { sanitizeAudioPrefs } from '../../src/renderer/src/model'
import { MET_DEFAULTS } from '../../src/renderer/src/audio/beat'
import { retainedStatus } from '../shared/box-retained-native-fixture'
import { DESKTOP_PLAYBACK_CAPABILITY, DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS, DESKTOP_PLAYBACK_CODEC_BASE_MASK, DESKTOP_PLAYBACK_CODEC_BASE_TAG, type DesktopPlaybackErrorCode, type DesktopPlaybackResult, type SingzApi } from '../../src/shared/types'

const started = vi.fn(() => { throw new Error('Web Audio source must never start') })
const source = vi.fn(() => ({ buffer: null, playbackRate: { value: 1 }, connect() {}, disconnect() {}, stop() {}, start: started }))
class Context {
  currentTime = 0; sampleRate = 48000; state = 'suspended'; destination = {}
  createGain() { return { gain: { value: 1, setTargetAtTime() {}, setValueAtTime() {} }, connect() {}, disconnect() {} } }
  createBufferSource = source
}
const codes = Object.keys(NATIVE_PLAYBACK_FAILURE_KEYS) as DesktopNativePlaybackFailureCode[]
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('AudioContext', Context)
  vi.stubGlobal('navigator', { platform: 'MacIntel' })
  vi.stubGlobal('window', { singz: {} })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  source.mockClear(); started.mockClear()
})
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('native-only blocking failure contract', () => {
  it.each(codes)('%s shows its translated reason and cannot start a browser source', async code => {
    const failure = { code, detail: `diagnostic-${code}`, ...(code === 'format-unreadable' ? { laneId: 'guide', format: 'm4a' } : {}) }
    const engine = new MultitrackEngine()
    engine.setNativeAheadAllowed(false)
    engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: { duration: 10 } as AudioBuffer }])
    const client = { active: false, recoveryPending: false, lastFailure: failure }
    Object.assign(engine, { ensureNativePlayback: async () => ({ client, tryStart: async () => false }) })
    await expect(engine.play()).rejects.toThrow(failure.detail)
    expect(engine.playing).toBe(false)
    expect(engine.playbackError?.failure).toEqual(failure)
    expect(engine.playbackError?.userInitiated).toBe(true)
    const markup = renderToStaticMarkup(<PlaybackFailurePanel error={engine.playbackError!} onRetry={() => engine.retryPlayback()} onChooseDevice={() => {}} />)
    expect(markup).toContain('role="alertdialog"')
    expect(markup).toContain(`data-failure-code="${code}"`)
    expect(markup).toContain(nativePlaybackFailureCopy(failure))
    expect(markup).toContain('Retry')
    expect(markup).toContain('Choose device')
    expect(source).not.toHaveBeenCalled()
    expect(started).not.toHaveBeenCalled()
    expect(engine.getTrackBuffer('guide')).not.toBeNull()
    expect(engine.playbackError).not.toBeNull()
    await engine.teardown()
  })

  it('ignores and never writes either old preference store on failure or retry', async () => {
    const storage = { getItem: vi.fn(() => '0'), setItem: vi.fn(), removeItem: vi.fn() }
    vi.stubGlobal('localStorage', storage)
    expect(sanitizeAudioPrefs({ nativePlayback: false })).toEqual({})
    expect(sanitizeAudioPrefs({ nativePlayback: true })).toEqual({})
    const engine = new MultitrackEngine()
    engine.setNativeAheadAllowed(false)
    engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: null }])
    const client = { active: false, recoveryPending: false, lastFailure: { code: 'addon-unavailable', detail: 'addon' } }
    const tryStart = vi.fn(async () => false)
    Object.assign(engine, { ensureNativePlayback: async () => ({ client, tryStart }) })
    await expect(engine.play()).rejects.toThrow()
    await expect(engine.retryPlayback()).rejects.toThrow()
    expect(tryStart).toHaveBeenCalledTimes(2)
    expect(storage.getItem).not.toHaveBeenCalledWith('singz.desktop.native-playback')
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(storage.removeItem).not.toHaveBeenCalled()
    const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
    expect(app).not.toContain('audioPrefs.nativePlayback')
    expect(app).not.toContain('singz.desktop.native-playback')
    await engine.teardown()
  })

  it('keeps retry and device actions independent from dismissible app toasts', () => {
    const app = readFileSync('src/renderer/src/App.tsx', 'utf8')
    expect(app).toContain('setEnginePlaybackError(engine.playbackError)')
    expect(app).toContain('onRetry={() => engine.retryPlayback()}')
    expect(app).toContain('setSettingsAudioRouteFocus(true); setShowSettings(true)')
    expect(app).toContain('if (engine.playbackError) return')
    expect(app).not.toContain('playbackErrorToast')
    for (const path of ['src/renderer/src/audio/engine.ts', 'src/renderer/src/audio/desktop-native-playback.ts']) {
      const text = readFileSync(path, 'utf8')
      for (const removed of ['setSinkId', 'releaseLegacyOutput', 'restoreLegacyOutput', 'setDesktopPlaybackNativeOutputCurrent', 'browserOutputId', "'native:'"]) expect(text).not.toContain(removed)
    }
  })
})

const wireCodes: Exclude<DesktopPlaybackErrorCode, 'none'>[] = ['invalid-generation', 'invalid-state', 'invalid-configuration', 'cancelled', 'decode-failure', 'limit-exceeded', 'resource-exhausted', 'graph-failure', 'host-failure', 'provider-failure', 'queue-full', 'teardown-uncertain', 'unsupported-playback-rate', 'native-audio-busy', 'platform-not-ready', 'unauthorized-path', 'path-too-long']
describe('bridge failure preservation', () => {
  it.each(wireCodes)('preserves prepare result %s through the native client', async errorCode => {
    const result: DesktopPlaybackResult = { ok: false, errorCode, error: `refused-${errorCode}`, generation: '0', state: 'unloaded', format: retainedStatus().format, latency: retainedStatus().latency }
    const api = {
      desktopPlaybackProviders: async () => [{ id: 'coreaudio', available: true }],
      audioHostDevices: async () => ({ ok: true, provider: 'coreaudio', defaultOutputUid: 'speaker', devices: [{ uid: 'speaker', outputChannels: 2, nominalSampleRate: 48000, bufferFrames: { preferredFrames: 128, minimumFrames: 32, maximumFrames: 1024, fundamentalFrames: 1 } }] }),
      prepareDesktopPlayback: vi.fn(async () => result),
      openDesktopPlayback: vi.fn()
    }
    vi.stubGlobal('window', { singz: api as unknown as SingzApi })
    const client = new DesktopNativePlaybackClient(() => {})
    await expect(client.prepareAndStart({ provider: 'coreaudio', lanes: [{ id: 'guide', path: '/song/guide.flac', gain: 1, muted: false, solo: false }], beat: null, metronome: { ...MET_DEFAULTS }, countIn: false, positionSeconds: 0, durationSeconds: 10, sampleRate: 48000, masterGain: 1, playbackRate: 1, transpose: 0, training: null, loop: null })).rejects.toMatchObject({ failure: { code: errorCode } })
    expect(client.lastFailure?.code).toBe(errorCode)
    expect(api.openDesktopPlayback).not.toHaveBeenCalled()
    await client.unload()
  })
})

it('Retry discards a prepared native graph and prepares again instead of resuming it', async () => {
  const engine = new MultitrackEngine()
  engine.setNativeAheadAllowed(false)
  engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: null }])
  const client = { active: false, preparedAhead: true, recoveryPending: false,
    discardAhead: vi.fn(async () => { client.preparedAhead = false }), resume: vi.fn() }
  const tryStart = vi.fn(async () => true)
  Object.assign(engine, { nativePlayback: client, ensureNativePlayback: async () => ({ client, tryStart }) })
  await engine.retryPlayback()
  expect(client.discardAhead).toHaveBeenCalledOnce()
  expect(tryStart).toHaveBeenCalledOnce()
  expect(client.resume).not.toHaveBeenCalled()
  expect(engine.playbackError).toBeNull()
  expect(started).not.toHaveBeenCalled()
  Object.assign(engine, { nativePlayback: null })
  await engine.teardown()
})

it('a failed prepared-graph cleanup retains its generation for explicit Retry cleanup', async () => {
  const status = retainedStatus('7')
  let clean = false
  const unload = vi.fn(async (generation: string) => ({ ok: clean, errorCode: clean ? 'none' : 'teardown-uncertain', error: clean ? '' : 'cleanup not proven', generation, state: 'unloaded', format: status.format, latency: status.latency, cleanupComplete: clean }))
  const api = {
    desktopPlaybackProviders: async () => [{ id: 'coreaudio', available: true }],
    audioHostDevices: async () => ({ ok: true, provider: 'coreaudio', defaultOutputUid: 'speaker', devices: [{ uid: 'speaker', outputChannels: 2, nominalSampleRate: 48000, bufferFrames: { preferredFrames: 128 } }] }),
    prepareDesktopPlayback: async () => ({ ok: true, errorCode: 'none', error: '', generation: '7', state: 'prepared', format: status.format, latency: status.latency }),
    unloadDesktopPlayback: unload
  }
  vi.stubGlobal('window', { singz: api as unknown as SingzApi })
  const client = new DesktopNativePlaybackClient(() => {})
  expect(await client.prepareAhead({ provider: 'coreaudio', lanes: [{ id: 'guide', path: '/song/guide.flac', gain: 1, muted: false, solo: false }], beat: null, metronome: { ...MET_DEFAULTS }, countIn: false, positionSeconds: 0, durationSeconds: 10, sampleRate: 48000, masterGain: 1, playbackRate: 1, transpose: 0, training: null, loop: null })).toBe(true)
  await expect(client.discardAhead()).rejects.toMatchObject({ failure: { code: 'recovery-required' } })
  expect(client.recoveryMode).toBe('cleanup-required')
  expect(client.active).toBe(true)
  clean = true
  await client.cleanupForRetry()
  expect(unload.mock.calls).toEqual([['7'], ['7']])
  expect(client.recoveryMode).toBe('prepare-retry')
  await client.unload()
  expect(client.active).toBe(false)
})

it('a Retry cleanup failure replaces the previous reason and stays blocked', async () => {
  const engine = new MultitrackEngine()
  engine.setNativeAheadAllowed(false)
  engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: null }])
  const failure = { code: 'recovery-required', detail: 'Previous native generation is still retained' }
  const cause = Object.assign(new Error(failure.detail), { failure })
  Object.assign(engine, { nativePlayback: { active: true, discardAhead: async () => { throw cause } } })
  await expect(engine.retryPlayback()).rejects.toBe(cause)
  expect(engine.playbackError?.failure).toEqual(failure)
  expect(engine.playing).toBe(false)
  expect(started).not.toHaveBeenCalled()
  Object.assign(engine, { nativePlayback: null })
  await engine.teardown()
})


it('marks a prepare-ahead failure as background work, preserving the editor focus policy', async () => {
  const engine = new MultitrackEngine()
  const failure = { code: 'addon-unavailable', detail: 'Prepare ahead could not load audio' }
  const client = { active: false, recoveryPending: false, preparedAhead: false, lastFailure: failure }
  Object.assign(engine, { ensureNativePlayback: async () => ({ client, prepareAhead: async () => false }) })
  engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: null }])
  await vi.advanceTimersByTimeAsync(400)
  expect(engine.playbackError).toMatchObject({ failure, userInitiated: false })
  await engine.teardown()
})

const baseCapability = async () => ({ available: true, playbackCapability: DESKTOP_PLAYBACK_CAPABILITY,
  mediaCodec: { abiVersion: 1, formatMask: DESKTOP_PLAYBACK_CODEC_BASE_MASK, dynamicallyLinkedFfmpeg: false,
    runtimeVersion: '', capabilityTag: DESKTOP_PLAYBACK_CODEC_BASE_TAG, profile: '', target: '',
    extensions: [...DESKTOP_PLAYBACK_CODEC_BASE_EXTENSIONS] } })

function busyAhead(failures: number, code: 'native-audio-busy' | 'recovery-required' = 'native-audio-busy') {
  const engine = new MultitrackEngine()
  const failure = { code, detail: 'Native preparation is busy or awaiting recovery' }
  const client = { active: false, recoveryPending: false, preparedAhead: false,
    lastFailure: null as typeof failure | null,
    // A standing generation here is never the next request's (the tests that
    // reach one add a lane or change the song); the real comparison is pinned
    // against the real client in engine-prepare-ahead.test.ts.
    aheadMatches: vi.fn(async () => false),
    discardAhead: vi.fn(async () => { client.preparedAhead = false }) }
  let attempts = 0
  const prepareAhead = vi.fn(async (_client: unknown, _request: DesktopNativePlaybackEngineRequest) => {
    if (++attempts <= failures) { client.lastFailure = failure; return false }
    client.lastFailure = null
    client.preparedAhead = true
    return true
  })
  const tryStart = vi.fn(async () => true)
  Object.assign(engine, { nativePlayback: client, ensureNativePlayback: async () => ({ client, prepareAhead, tryStart, decide: decideDesktopNativePlayback }) })
  engine.load([{ id: 'guide', path: '/song/guide.flac', duration: 10, buffer: null }])
  return { engine, client, failure, prepareAhead, tryStart }
}

describe('transient native prepare-ahead ownership', () => {
  it.each([1, 2])('retries %i busy answers without showing a panel or starting Web Audio', async count => {
    const { engine, client, prepareAhead } = busyAhead(count)
    await vi.advanceTimersByTimeAsync(400)
    expect(prepareAhead).toHaveBeenCalledOnce()
    expect(engine.playbackError).toBeNull()
    await vi.advanceTimersByTimeAsync(count === 1 ? 100 : 300)
    expect(prepareAhead).toHaveBeenCalledTimes(count + 1)
    expect(client.preparedAhead).toBe(true)
    expect(engine.playbackError).toBeNull()
    expect(source).not.toHaveBeenCalled()
    expect(started).not.toHaveBeenCalled()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it.each(['native-audio-busy', 'recovery-required'] as const)('blocks persistent %s after six attempts and 2.7 seconds of backoff', async code => {
    const { engine, failure, prepareAhead } = busyAhead(Infinity, code)
    await vi.advanceTimersByTimeAsync(400 + 2699)
    expect(prepareAhead).toHaveBeenCalledTimes(5)
    expect(engine.playbackError).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(prepareAhead).toHaveBeenCalledTimes(6)
    expect(engine.playbackError).toMatchObject({ failure, userInitiated: false })
    const markup = renderToStaticMarkup(<PlaybackFailurePanel error={engine.playbackError!} onRetry={() => engine.retryPlayback()} onChooseDevice={() => {}} />)
    expect(markup).toContain(`data-failure-code="${code}"`)
    expect(markup).toContain('Retry')
    expect(started).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5000)
    expect(prepareAhead).toHaveBeenCalledTimes(6)
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('waits for recovery to settle and then prepares automatically', async () => {
    const { engine, client, prepareAhead } = busyAhead(0)
    client.recoveryPending = true
    await vi.advanceTimersByTimeAsync(400)
    expect(prepareAhead).not.toHaveBeenCalled()
    expect(engine.playbackError).toBeNull()
    client.recoveryPending = false
    await vi.advanceTimersByTimeAsync(100)
    expect(client.preparedAhead).toBe(true)
    expect(engine.playbackError).toBeNull()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('ends persistent pending recovery at the same bound', async () => {
    const { engine, client, prepareAhead } = busyAhead(0)
    client.recoveryPending = true
    await vi.advanceTimersByTimeAsync(400 + 2700)
    expect(prepareAhead).not.toHaveBeenCalled()
    expect(engine.playbackError).toMatchObject({ failure: { code: 'recovery-required' } })
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('still presents a malformed lane failure on the first background attempt', async () => {
    const { engine, client, prepareAhead } = busyAhead(0)
    const failure = { code: 'malformed-data', detail: 'guide.flac is malformed' }
    prepareAhead.mockImplementation(async () => { Object.assign(client, { lastFailure: failure }); return false })
    await vi.advanceTimersByTimeAsync(400)
    expect(prepareAhead).toHaveBeenCalledOnce()
    expect(engine.playbackError).toMatchObject({ failure, userInitiated: false })
    expect(started).not.toHaveBeenCalled()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('Play joins a transient background prepare and plays its resulting graph', async () => {
    const { engine, client, tryStart } = busyAhead(2)
    Object.assign(client, { prepareRetainedForPlay: vi.fn(async () => {}) })
    await vi.advanceTimersByTimeAsync(400)
    const play = engine.play()
    await vi.advanceTimersByTimeAsync(299)
    expect(tryStart).not.toHaveBeenCalled()
    expect(engine.playbackError).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await play
    expect(tryStart).toHaveBeenCalledOnce()
    expect(engine.playing).toBe(true)
    expect(engine.playbackError).toBeNull()
    expect(started).not.toHaveBeenCalled()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('cancels retries when the song is retired', async () => {
    const { engine, prepareAhead } = busyAhead(Infinity)
    await vi.advanceTimersByTimeAsync(400)
    engine.retireForSongSwitch()
    await vi.advanceTimersByTimeAsync(5000)
    expect(prepareAhead).toHaveBeenCalledOnce()
    expect(engine.playbackError).toBeNull()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('serializes loader prepare with a saved-take prepare and publishes the newest graph', async () => {
    vi.stubGlobal('window', { singz: { desktopPlaybackCapability: baseCapability } })
    const { engine, client, prepareAhead } = busyAhead(0)
    let release!: () => void
    const first = new Promise<void>(resolve => { release = resolve })
    let inFlight = 0, maximum = 0
    const paths: (string | undefined)[] = []
    prepareAhead.mockImplementation(async (_client: unknown, request: DesktopNativePlaybackEngineRequest) => {
      maximum = Math.max(maximum, ++inFlight)
      paths.push(request.voiceTake?.path)
      if (paths.length === 1) await first
      client.preparedAhead = true
      --inFlight
      return true
    })
    await vi.advanceTimersByTimeAsync(400)
    const take = engine.setVoiceTakeLane({ path: '/cache/take-three.wav' })
    await vi.advanceTimersByTimeAsync(0)
    expect(prepareAhead).toHaveBeenCalledOnce()
    release()
    await take
    expect(maximum).toBe(1)
    expect(paths).toEqual([undefined, '/cache/take-three.wav'])
    expect(client.preparedAhead).toBe(true)
    expect(engine.playbackError).toBeNull()
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('does not omit an optional take or prepare twice for an ownership-busy answer', async () => {
    vi.stubGlobal('window', { singz: { desktopPlaybackCapability: baseCapability } })
    const { engine, client, prepareAhead } = busyAhead(Infinity)
    const onVoiceTakeState = vi.fn()
    Object.assign(client, { prepareAhead })
    const request = (engine as any).nativePlaybackRequest(false) as DesktopNativePlaybackEngineRequest
    expect(await prepareDesktopNativePlaybackAhead(client as unknown as DesktopNativePlaybackClient,
      { ...request, voiceTake: { path: '/cache/take.wav', gain: 1, muted: false, solo: false, suppressed: false }, onVoiceTakeState })).toBe(false)
    expect(prepareAhead).toHaveBeenCalledOnce()
    expect(onVoiceTakeState).not.toHaveBeenCalledWith({ status: 'error', reason: 'prepare-failed' })
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })

  it('logs typed codes and messages as text instead of object coercions', async () => {
    new DesktopNativePlaybackError('native-audio-busy', 'Native queue is busy')
    expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining('"code":"native-audio-busy"'))
    expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining('Native queue is busy'))
    const { engine } = busyAhead(Infinity)
    await vi.advanceTimersByTimeAsync(3100)
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('"code":"native-audio-busy"'))
    expect(console.error).toHaveBeenLastCalledWith(expect.stringContaining('Native preparation is busy or awaiting recovery'))
    Object.assign(engine, { nativePlayback: null })
    await engine.teardown()
  })
})
