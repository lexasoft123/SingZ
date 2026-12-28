/**
 * `MultitrackEngine.relocateLanePaths` — what the engine does when the project
 * folder under the open song moves (a rename, an import-move): the lanes read
 * the files where they are now, and nothing else about the song changes.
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
  async decodeAudioData(): Promise<unknown> { return { duration: 120, length: 48000, sampleRate: 48000, numberOfChannels: 2 } }
  async resume(): Promise<void> {}
  async suspend(): Promise<void> {}
  async setSinkId(): Promise<void> {}
}

describe('MultitrackEngine.relocateLanePaths', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  async function loadedEngine() {
    vi.useFakeTimers()
    vi.stubGlobal('AudioContext', FakeAudioContext)
    vi.stubGlobal('navigator', { platform: 'MacIntel', mediaDevices: { enumerateDevices: vi.fn(async () => []) } })
    vi.stubGlobal('window', { singz: {
      audioHostDevices: vi.fn(async () => ({ ok: true, devices: [] })),
      configureDesktopTrainingOutput: vi.fn(async () => ({ ok: true }))
    } })
    const { MultitrackEngine } = await import('../../src/renderer/src/audio/engine')
    const engine = new MultitrackEngine({})
    const reads: string[] = []
    engine.setLaneReader(async (path) => { reads.push(path); return new ArrayBuffer(8) })
    engine.load([
      { id: 'vocals', buffer: null, duration: 120, path: '/lib/Old/stems/vocals.flac' },
      { id: 'drums', buffer: null, duration: 120, path: '/lib/Old/stems/drums.flac' },
      { id: 'inline', buffer: { duration: 120 } as AudioBuffer, duration: 120 }
    ])
    const ahead = vi.spyOn(engine as unknown as { scheduleNativePrepareAhead(): void }, 'scheduleNativePrepareAhead')
    return { engine, reads, ahead }
  }

  it('re-reads a released lane from the folder it moved to', async () => {
    const { engine, reads, ahead } = await loadedEngine()
    try {
      engine.relocateLanePaths(new Map([['vocals', '/lib/New/stems/vocals.flac']]))
      await engine.ensureTrackBuffer('vocals')
      await engine.ensureTrackBuffer('drums')
      expect(reads).toEqual(['/lib/New/stems/vocals.flac', '/lib/Old/stems/drums.flac'])
      expect(ahead).toHaveBeenCalledTimes(1) // the prepared graph named the old path
    } finally { engine.setNativeAheadAllowed(false) }
  })

  it('lists the file of EVERY lane in its graph, one nothing else shows included', async () => {
    const { engine } = await loadedEngine()
    try {
      expect([...engine.lanePaths()]).toEqual([
        ['vocals', '/lib/Old/stems/vocals.flac'],
        ['drums', '/lib/Old/stems/drums.flac']
      ]) // a lane with no file ('inline') has none to list
      engine.relocateLanePaths(new Map([['drums', '/lib/New/stems/drums.flac']]))
      expect(engine.lanePaths().get('drums')).toBe('/lib/New/stems/drums.flac')
    } finally { engine.setNativeAheadAllowed(false) }
  })

  it('changes only paths: not the lanes, their mix, or a lane that has none', async () => {
    const { engine, ahead } = await loadedEngine()
    try {
      engine.setSolo('drums', true)
      ahead.mockClear()
      const before = engine.getTrackStates()
      engine.relocateLanePaths(new Map([['inline', '/lib/New/inline.flac'], ['ghost', '/lib/New/ghost.flac'], ['drums', '/lib/New/stems/drums.flac']]))
      expect(engine.getTrackStates()).toEqual(before)
      expect(engine.getTrackBuffer('inline')).not.toBeNull()
      expect(ahead).toHaveBeenCalledTimes(1)
    } finally { engine.setNativeAheadAllowed(false) }
  })

  it('does nothing — and prepares nothing — when no lane is at an old path', async () => {
    const { engine, ahead } = await loadedEngine()
    try {
      engine.relocateLanePaths(new Map([['vocals', '/lib/Old/stems/vocals.flac']]))
      engine.relocateLanePaths(new Map())
      expect(ahead).not.toHaveBeenCalled()
    } finally { engine.setNativeAheadAllowed(false) }
  })
})
