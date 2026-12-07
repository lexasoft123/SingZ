/**
 * `MultitrackEngine.nativeAheadSettled` — what a progressive open's statistics
 * scan waits on before it reads a lane the graph's prepare is also reading.
 * It only OBSERVES the prepare-ahead: these tests hold that to its three
 * promises — it waits for an armed or running prepare, it never waits for
 * ever, and it never spins the microtask queue while it waits (the renderer's
 * main thread is the open's).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

class Param { value = 0; setValueAtTime(): void {}; linearRampToValueAtTime(): void {}; setTargetAtTime(): void {} }
class Gain { gain = new Param(); connect(): void {}; disconnect(): void {} }
class Source {
  buffer = null; playbackRate = { value: 1 }; frequency = new Param(); loop = false; loopStart = 0; loopEnd = 0
  onended = null; connect(): void {}; disconnect(): void {}; start(): void {}; stop(): void {}
}
class FakeAudioContext {
  currentTime = 10; state = 'running'; sampleRate = 48000; outputLatency = 0; destination = {}
  createGain(): Gain { return new Gain() }
  createOscillator(): Source { return new Source() }
  createBufferSource(): Source { return new Source() }
  async resume(): Promise<void> {}
  async suspend(): Promise<void> {}
  async setSinkId(): Promise<void> {}
}

describe('MultitrackEngine.nativeAheadSettled', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  async function engineWithPrepare() {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('navigator', { platform: 'MacIntel', mediaDevices: { enumerateDevices: vi.fn(async () => []) } })
    vi.stubGlobal('window', { singz: {
      audioHostDevices: vi.fn(async () => ({ ok: true, devices: [] })),
      configureDesktopTrainingOutput: vi.fn(async () => ({ ok: true }))
    } })
    const { MultitrackEngine } = await import('../../src/renderer/src/audio/engine')
    const engine = new MultitrackEngine({})
    let finish!: () => void
    const building = new Promise<void>((resolve) => { finish = resolve })
    const client = { active: false, recoveryPending: false, preparedAhead: false, retainedPrepared: false,
      discardAhead: vi.fn(async () => { client.preparedAhead = false }) }
    const prepareAhead = vi.fn(async () => { await building; client.preparedAhead = true; return true })
    const internals = engine as unknown as { nativePlayback: typeof client; ensureNativePlayback(): Promise<unknown> }
    internals.nativePlayback = client
    internals.ensureNativePlayback = async () => ({ client, prepareAhead })
    const load = (): void => engine.load([{ id: 'vocals', buffer: { duration: 120 } as AudioBuffer, duration: 120, path: '/vocals.flac' }])
    return { engine, finish, load, prepareAhead }
  }

  const settledFlag = (promise: Promise<void>): { done: boolean } => {
    const flag = { done: false }
    void promise.then(() => { flag.done = true })
    return flag
  }

  it('resolves at once when no prepare is armed or running', async () => {
    const { engine } = await engineWithPrepare()
    const flag = settledFlag(engine.nativeAheadSettled(60_000))
    await Promise.resolve()
    await Promise.resolve()
    expect(flag.done).toBe(true)
    engine.setNativeAheadAllowed(false)
  })

  it('waits for the armed prepare to start and finish, and then lets go', async () => {
    const { engine, finish, load, prepareAhead } = await engineWithPrepare()
    try {
      load()
      const flag = settledFlag(engine.nativeAheadSettled(60_000))
      // Armed (400 ms debounce), then running: still waiting through both.
      await vi.advanceTimersByTimeAsync(399)
      expect(flag.done).toBe(false)
      await vi.advanceTimersByTimeAsync(1000)
      expect(prepareAhead).toHaveBeenCalledTimes(1)
      expect(flag.done).toBe(false)
      finish()
      await vi.advanceTimersByTimeAsync(200)
      expect(flag.done).toBe(true)
    } finally { engine.setNativeAheadAllowed(false) }
  })

  it('gives up at its ceiling when the prepare never finishes', async () => {
    const { engine, load } = await engineWithPrepare()
    try {
      load()
      const flag = settledFlag(engine.nativeAheadSettled(2000))
      await vi.advanceTimersByTimeAsync(1800)
      expect(flag.done).toBe(false)
      await vi.advanceTimersByTimeAsync(400)
      expect(flag.done).toBe(true)
    } finally { engine.setNativeAheadAllowed(false) }
  })

  it('lets go when the song it was asked about is replaced', async () => {
    const { engine, load } = await engineWithPrepare()
    try {
      load()
      const flag = settledFlag(engine.nativeAheadSettled(60_000))
      await vi.advanceTimersByTimeAsync(1000)
      expect(flag.done).toBe(false)
      engine.load([], { graphDocument: null })
      await vi.advanceTimersByTimeAsync(100)
      expect(flag.done).toBe(true)
    } finally { engine.setNativeAheadAllowed(false) }
  })
})
