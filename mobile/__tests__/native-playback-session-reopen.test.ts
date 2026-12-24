import { NativeModules } from 'react-native';
import type { MultitrackEngine } from '../src/engine';
import type { ProjectDoc } from '../src/model';
import type { LoadedProject, NativePlaybackHandle, ProjectEntry } from '../src/projects';
import { createPlaybackBackend } from '../src/playback/backend';
import {
  IosNativePlaybackCoordinator,
  type NativePlaybackCapability,
  type NativePlaybackResult,
  type NativePlaybackUnloadResult,
} from '../src/playback/native';
import type { IosNativePlaybackPreferenceStore } from '../src/playback/preferences';
import { VoiceMonitorController } from '../src/playback/voice-monitor';

/* ADR 0020 decision 5: `reopenAroundSessionChange` releases the song's
 * generation, parks the shared output, runs an iOS session change, and prepares
 * the song again where it was. The fixtures below are the b2 suite's, trimmed:
 * that file's harness is file-local. */

const doc = (overrides: Partial<ProjectDoc['settings']> = {}): ProjectDoc => ({
  version: 2,
  name: 'Test Song',
  songFile: 'song.flac',
  savedAt: '2026-08-31T00:00:00.000Z',
  settings: { transpose: 0, tracks: {}, ...overrides },
});

const entry = (
  settings: Partial<ProjectDoc['settings']> = {},
): ProjectEntry => ({
  dir: 'Test Song',
  doc: doc(settings),
  stems: { vocals: 'flac', drums: 'wav' },
  cached: true,
  bytes: 200,
  hasLyrics: false,
});

const result = (
  generation: number,
  state: string,
  ok = true,
): NativePlaybackResult => ({
  ok,
  error: ok ? 'none' : 'provider-failure',
  generation,
  state,
  sampleRate: 48_000,
  maximumFrames: 4096,
  nominalBufferFrames: 256,
  outputChannels: 2,
  message: ok ? '' : 'injected failure',
});

const unload = (
  generation: number,
  lease: number,
): NativePlaybackUnloadResult => ({
  ...result(generation, 'unloaded'),
  cleanup: {
    safety: 'complete',
    error: 'none',
    generation,
    state: 'unloaded',
    retainedBytes: 0,
    physicalOwnershipRetained: false,
    processQuarantineRetainedBytes: 0,
    processQuarantineReserved: false,
    processQuarantinePoisoned: false,
    terminalReason: 'none',
    coordinatorState: 'fallback-leased',
    handoffLease: lease,
    globallyComplete: true,
    fallbackSafe: true,
  },
});

/** What a RETAINING unload actually answers — shaped from what the core
 *  produces, not from what a healthy unload looks like.
 *
 *  Parked lanes make the session NOT locally empty, so acquireFallbackLease
 *  refuses: safety is 'uncertain', error is 'teardown-uncertain',
 *  coordinatorState stays 'native-owned' and handoffLease is 0, while the
 *  command itself resolves ok. Those are alarming words for the healthy path,
 *  and that is exactly why the park proof cannot read them — a plausible
 *  follow-up ("the proof should also require safety complete") would pass a
 *  fake that said 'complete' here and then refuse every rebuild on both
 *  phones. The parked bytes are counted inside retainedBytes. */
const parkedUnload = (
  generation: number,
  parkedBytes: number,
): NativePlaybackUnloadResult => ({
  ...result(generation, 'unloaded'),
  cleanup: {
    safety: 'uncertain',
    error: 'teardown-uncertain',
    generation,
    state: 'unloaded',
    retainedBytes: parkedBytes,
    parkedLaneBytes: parkedBytes,
    physicalOwnershipRetained: false,
    processQuarantineRetainedBytes: 0,
    processQuarantineReserved: false,
    processQuarantinePoisoned: false,
    terminalReason: 'none',
    coordinatorState: 'native-owned',
    handoffLease: 0,
    globallyComplete: false,
    fallbackSafe: false,
  },
});

const capability = (
  generation = 0,
  state = 'unloaded',
  cursor = 0,
  platform: 'ios' | 'android' = 'ios',
): NativePlaybackCapability => ({
  available: true,
  interfaceVersion: 3,
  playbackContractVersion: 2,
  graph: true,
  audioHostAdapter: true,
  playbackSession: true,
  playbackCleanupProof: true,
  playbackHandoffLease: true,
  playbackTransport: true,
  scheduledCues: true,
  timePitch: true,
  playbackSwap: false,
  mediaCodec: {
    abiVersion: 1,
    formatMask: 0x1ff,
    dynamicallyLinkedFfmpeg: true,
    runtimeVersion: '8.0.1',
    capabilityTag: 'singz-prepared-audio-fd-ffmpeg-full-matrix-v3',
  },
  buildId:
    platform === 'android'
      ? 'singz.android.zdsp_runtime.phase-android-q32-time-pitch-v3'
      : 'singz.ios.zdsp_runtime.phase-ios-q32-time-pitch-v3',
  playbackBuild: 'singz.native.playback-session.anchored-preview.v4',
  ownership: state === 'unloaded' ? 'legacy' : 'native',
  activation: 'experimental',
  outputs: [
    {
      uid: platform === 'android' ? 'android:7' : 'ios-output:speaker',
      label: platform === 'android' ? 'Android speaker' : 'iPhone Speaker',
      default: true,
      channels: 2,
      sampleRate: 48_000,
    },
  ],
  session: {
    generation,
    state,
    hostState: state === 'running' ? 'running' : 'closed',
    terminalReason: 'none',
    terminalOrdinal: 0,
    sampleRate: 48_000,
    maximumFrames: 4096,
    nominalBufferFrames: 256,
    outputChannels: 2,
    renderedFrames: cursor,
    audibleFrames: cursor,
    transportGeneration: generation,
    transportTelemetryQuality: 'current',
    lastTransportBoundary: 'none',
    transportState:
      state === 'running' ? 'playing' : state === 'stopped' ? 'stopped' : 'stopped',
    renderedProjectFrame: cursor,
    audibleProjectFrame: cursor - 304,
    audibleProjectionQuality: 'current',
    continuousFrame: cursor,
    durationFrames: 96_000,
    remainingPreRollFrames: 0,
    cueEventsCompleted: 0,
    nextCueEventIndex: 0,
    countInEventCount: 0,
    countInBeatsPerBar: 0,
    laneDecodeFallback: '',
    loopEnabled: false,
    loopStartFrame: 0,
    loopEndFrame: 0,
    loopCount: 0,
    seekCount: 0,
    transportDiscontinuities: 0,
    presentationLatencyFrames: 304,
    playbackRate: 1,
    transposeSemitones: 0,
    graphLatencyFrames: 0,
    devicePresentationLatencyFrames: 304,
    totalPresentationLatencyFrames: 304,
    preparedStartProjectFrame: 0,
    swapPendingGeneration: 0,
    retiringSwapGeneration: 0,
    swapLandings: 0,
    swapLateLandings: 0,
    swapPrimeNs: 0,
    swapLandingFrames: 0,
    retainedBytes: state === 'unloaded' ? 0 : 384_000,
    graphArenaBytes: state === 'unloaded' ? 0 : 128_000,
    masterGain: 1,
    referenceGain: 0,
    trainingEnabled: false,
    trainingLanes: [],
    preRollFrames: 0,
    cueEventCount: 0,
    graphNodeCount: state === 'unloaded' ? 0 : 10,
    graphConnectionCount: state === 'unloaded' ? 0 : 9,
    latencyCompensatedEdgeCount: 0,
    topology:
      state === 'unloaded'
        ? ''
        : 'fixture source→map→gain→mix→limiter→output',
    xruns: 0,
    deadlineMisses: 0,
    discontinuities: 0,
    renderFailures: 0,
    graphStatusCode: 0,
    graphStatusDetail: 0,
    timePitchAnchorOutcome: 0,
    adapterRenderFailures: 0,
    terminalRenderFailures: 0,
    parameterOverflows: 0,
    nonFiniteSamples: 0,
    rejectedBlocks: 0,
    previewClicksEnqueued: 0,
    previewClicksStarted: 0,
    previewClicksCompleted: 0,
    previewClicksPending: 0,
    timePitchAnchorsPrepared: 0,
    timePitchAnchorsPublished: 0,
    timePitchAnchorMisses: 0,
    timePitchReplacementReady: true,
    timePitchLoopPriming: true,
    latency: {
      outputDeviceFrames: 48,
      bufferFrames: 256,
      externalRouteFrames: 0,
      presentationFrames: 304,
    },
    lanes: [
      {
        id: 'vocals',
        cursorFrames: cursor,
        totalFrames: 96_000,
        gain: 1,
        muted: false,
        solo: false,
      },
      {
        id: 'drums',
        cursorFrames: cursor,
        totalFrames: 96_000,
        gain: 1,
        muted: false,
        solo: false,
      },
    ],
    message: '',
  },
});

/** The handle's reopen: the iOS handle has it, the shared interface does not. */
const reopenOf = (handle: NativePlaybackHandle) =>
  (
    handle as unknown as {
      reopenAroundSessionChange(change: () => Promise<void>): Promise<void>;
    }
  ).reopenAroundSessionChange.bind(handle);

const harnesses: IosNativePlaybackCoordinator[] = [];

function harness(options: { platform?: 'ios' | 'android'; prepareFailsOnCall?: number } = {}) {
  const platform = options.platform ?? 'ios';
  const calls: string[] = [];
  let generation = 0;
  let state = 'unloaded';
  let nextLease = 40;
  let prepareCount = 0;
  /** Where the prepared graph sits: the core reports the frame it prepared at. */
  let cursor = 0;
  const prepareRequests: Array<Record<string, unknown>> = [];
  const status = jest.fn(async () => capability(generation, state, cursor, platform));
  const native = {
    status,
    session: jest.fn(async () => {
      calls.push('native.session');
      return (await status()).session;
    }),
    prepare: jest.fn(async (next: number, request: Record<string, unknown>) => {
      calls.push(`native.prepare:${next}`);
      prepareRequests.push(request);
      prepareCount++;
      generation = next;
      cursor =
        typeof request.preparedStartProjectFrame === 'number'
          ? request.preparedStartProjectFrame
          : 0;
      if (options.prepareFailsOnCall === prepareCount) {
        state = 'unloaded';
        return result(next, 'unloaded', false);
      }
      state = 'prepared';
      return result(next, 'prepared');
    }),
    configureOutputSession: jest.fn(async (next: number) => {
      calls.push(`native.configure:${next}`);
      return result(next, 'prepared');
    }),
    openOutput: jest.fn(async (next: number) => {
      calls.push(`native.open:${next}`);
      state = 'output-open';
      return result(next, state);
    }),
    start: jest.fn(async (next: number) => {
      calls.push(`native.start:${next}`);
      state = 'running';
      return result(next, state);
    }),
    transport: jest.fn(async (next: number, command: { kind: string }) => {
      calls.push(`native.transport:${next}:${command.kind}`);
      return result(next, state);
    }),
    setControl: jest.fn(async (next: number) => result(next, state)),
    previewClick: jest.fn(async (next: number) => result(next, state)),
    lanePeaks: jest.fn(async (next: number) => ({
      ok: true,
      error: 'none',
      generation: next,
      bucketCount: 96,
      lanes: [],
      message: '',
    })),
    stop: jest.fn(async (next: number) => {
      calls.push(`native.stop:${next}`);
      state = 'stopped';
      return result(next, state);
    }),
    unload: jest.fn(async (next: number) => {
      calls.push(`native.unload:${next}`);
      state = 'unloaded';
      return unload(next, ++nextLease);
    }),
    unloadRetainingLanes: jest.fn(async (next: number) => {
      calls.push(`native.unloadRetainingLanes:${next}`);
      state = 'unloaded';
      return parkedUnload(next, 140_000_000);
    }),
  };
  const engine = {
    sampleRate: 48_000,
    unload: jest.fn(() => calls.push('legacy.unload')),
    suspendOutputForNativePlayback: jest.fn(async () => {
      calls.push('legacy.suspend');
    }),
    allowLegacyOutputAfterNativeCleanup: jest.fn(() => {
      calls.push('legacy.allow');
    }),
  } as unknown as MultitrackEngine;
  const legacyProject: LoadedProject = {
    name: 'Legacy Test Song',
    doc: doc(),
    lyrics: null,
    stems: [],
  };
  const preferences = {
    load: jest.fn(async () => ({ formatVersion: 1 as const, enabled: true })),
    save: jest.fn(),
  } as unknown as IosNativePlaybackPreferenceStore;
  const coordinator = new IosNativePlaybackCoordinator({
    platform,
    native: native as never,
    preferences,
    legacyLoad: (async () => legacyProject) as never,
    now: () => 10,
  });
  const load = () =>
    coordinator.load({
      entry: entry(),
      engine,
      sampleRate: 48_000,
      onStep: jest.fn(),
      isCurrent: () => true,
    });
  const park = jest.fn(async () => {
    calls.push('park');
    return true;
  });
  NativeModules.NativeAudioRuntime = {
    parkSharedOutput: park,
    scheduleTrainingPcm: jest.fn(),
    cancelTrainingPcm: jest.fn(async () => undefined),
    setTrainingPcmGain: jest.fn(async () => undefined),
  };
  harnesses.push(coordinator);
  return {
    coordinator,
    native,
    engine,
    calls,
    load,
    park,
    prepareRequests,
    /** The state the host would see: a generation is prepared, or not. */
    hostState: () => state,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function flush(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

beforeEach(() => {
  (NativeModules.FolderAccess as Record<string, unknown>).localFile = jest.fn(
    async (_project: string, file: string) => `/app/${file}`,
  );
  (NativeModules.FolderAccess as Record<string, unknown>).readText = jest.fn(
    async () => '{"lines":[]}',
  );
  (NativeModules.FolderAccess as Record<string, unknown>).statFile = jest.fn(
    async () => ({ md5: '', size: 0, mtimeMs: 0 }),
  );
});

afterEach(async () => {
  // A song left prepared would keep its telemetry poll alive past the suite.
  for (const coordinator of harnesses.splice(0))
    await coordinator.stopForOwnership('test cleanup').catch(() => undefined);
  delete (NativeModules as Record<string, unknown>).NativeAudioRuntime;
});

describe('reopenAroundSessionChange (ADR 0020 decision 5)', () => {
  it('releases the generation and parks the output before the change, and prepares the song again after it', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    expect(handle.snapshot().phase).toBe('paused');
    let hostStateAtChange = '';
    const mark = h.calls.length;
    await reopenOf(handle)(async () => {
      hostStateAtChange = h.hostState();
      h.calls.push('change');
    });
    const since = h.calls.slice(mark);
    // park the generation, then the shared output, then the change, then the song again
    const at = (call: string): number => since.indexOf(call);
    expect(at('native.stop:1')).toBeGreaterThanOrEqual(0);
    expect(at('native.stop:1')).toBeLessThan(at('native.unloadRetainingLanes:1'));
    expect(at('native.unloadRetainingLanes:1')).toBeLessThan(at('park'));
    expect(at('park')).toBeLessThan(at('change'));
    expect(at('change')).toBeLessThan(at('native.prepare:2'));
    // the session read behind the park is the barrier that tells it has run
    expect(since.slice(at('park'), at('change')).includes('native.session')).toBe(true);
    // at the change no generation is prepared and no host is open
    expect(hostStateAtChange).toBe('unloaded');
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', generation: 2, error: null });
    expect(h.native.prepare).toHaveBeenCalledTimes(2);
    await handle.stop('reopen test complete');
  });

  it('prepares again at the position the song was paused at; Play starts there and a later seek is kept', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    h.native.status.mockResolvedValueOnce(capability(1, 'running', 72_000, 'ios'));
    await reopenOf(handle)(async () => undefined);
    expect(h.prepareRequests).toHaveLength(2);
    // 72 000 frames at 48 kHz: 1.5 s, the spot the singer paused at
    expect(h.prepareRequests[0]).not.toHaveProperty('preparedStartProjectFrame');
    expect(h.prepareRequests[1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    expect(handle.snapshot().positionSec).toBeCloseTo(1.5, 1);
    // Play prepares at the remembered spot again (as for a scrub before Play)
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    await handle.pause();
    // a seek after the reopen is the singer's latest word, not shadowed
    await handle.seek(3);
    expect(handle.snapshot().positionSec).toBeCloseTo(3, 1);
    await handle.stop('reopen test complete');
  });

  it('a song loaded and never played is prepared again after the change too', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', generation: 1 });
    const mark = h.calls.length;
    await reopenOf(handle)(async () => {
      h.calls.push('change');
    });
    const since = h.calls.slice(mark);
    expect(since.indexOf('native.unloadRetainingLanes:1')).toBeLessThan(since.indexOf('change'));
    expect(since.indexOf('change')).toBeLessThan(since.indexOf('native.prepare:2'));
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', generation: 2 });
    // and Play starts it on the new generation, not the old one
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.native.start).toHaveBeenLastCalledWith(2);
    expect(h.calls.filter(call => call === 'native.start:1')).toHaveLength(0);
    await handle.stop('reopen test complete');
  });

  it('a stopped song is parked and changed but not prepared: Play prepares it, and Training has the legacy output', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await h.coordinator.stopForOwnership('training takes the output');
    expect(handle.snapshot().phase).toBe('stopped');
    const prepares = h.native.prepare.mock.calls.length;
    const suspends = (h.engine.suspendOutputForNativePlayback as jest.Mock).mock.calls.length;
    const change = jest.fn(async () => undefined);
    await reopenOf(handle)(change);
    expect(change).toHaveBeenCalledTimes(1);
    expect(h.park).toHaveBeenCalled();
    expect(h.native.prepare.mock.calls.length).toBe(prepares);
    expect((h.engine.suspendOutputForNativePlayback as jest.Mock).mock.calls.length).toBe(suspends);
  });

  it('a change that fails leaves no generation claimed, reports its error and leaves the song stopped', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const prepares = h.native.prepare.mock.calls.length;
    await expect(
      reopenOf(handle)(async () => {
        throw new Error('the iOS session change failed');
      }),
    ).rejects.toThrow('the iOS session change failed');
    expect(h.native.prepare.mock.calls.length).toBe(prepares);
    expect(handle.snapshot()).toMatchObject({ phase: 'stopped', error: 'the iOS session change failed' });
    expect(h.hostState()).toBe('unloaded');
    // Play still works: it prepares afresh on its own generation and starts
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('reopen test complete');
  });

  it('a prepare that fails after the change rejects and does not leave a half-prepared song', async () => {
    const h = harness({ prepareFailsOnCall: 2 });
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const change = jest.fn(async () => undefined);
    await expect(reopenOf(handle)(change)).rejects.toThrow();
    expect(change).toHaveBeenCalledTimes(1);
    expect(['stopped', 'error']).toContain(handle.snapshot().phase);
    expect(handle.snapshot().error).not.toBeNull();
  });

  it('a Play issued directly while the change runs is refused, not started on the old generation', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const gate = deferred();
    const reopening = reopenOf(handle)(async () => {
      h.calls.push('change:begin');
      await gate.promise;
      h.calls.push('change:end');
    });
    await flush();
    expect(h.calls).toContain('change:begin');
    const during = handle.start();
    await flush();
    gate.resolve();
    await reopening;
    await expect(during).resolves.toEqual({
      kind: 'failed',
      error: expect.stringContaining('already starting'),
    });
    // nothing was started on generation 1 after the change began, nor on 2 by the refused Play
    expect(h.calls.slice(h.calls.indexOf('change:begin')).filter(call => call.startsWith('native.start:'))).toEqual([]);
    expect(h.calls.slice(h.calls.indexOf('change:begin')).filter(call => /transport:1:resume/.test(call))).toEqual([]);
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', generation: 2 });
    await handle.stop('reopen test complete');
  });

  it('through the backend, a Play issued during the change queues behind it and starts on the new generation', async () => {
    const h = harness();
    const project = await h.load();
    const backend = createPlaybackBackend(h.engine, project);
    await backend.play();
    backend.pause();
    await flush();
    const gate = deferred();
    const reopening = backend.reopenAroundSessionChange!(async () => {
      h.calls.push('change:begin');
      await gate.promise;
      h.calls.push('change:end');
    });
    await flush();
    const playing = backend.play();
    await flush();
    // the Play has not reached the native module while the change runs
    expect(h.calls.filter(call => call === 'native.start:2' || call === 'native.transport:1:resume')).toHaveLength(0);
    gate.resolve();
    await reopening;
    await playing;
    const afterChange = h.calls.slice(h.calls.indexOf('change:end'));
    expect(afterChange.some(call => call === 'native.transport:1:resume')).toBe(false);
    expect(afterChange).toEqual(expect.arrayContaining(['native.prepare:2']));
    expect(backend.playing).toBe(true);
    // started on the new generation, after the change, never on the old one
    expect(h.calls.lastIndexOf('native.start:2')).toBeGreaterThan(h.calls.indexOf('change:end'));
    expect(h.calls.lastIndexOf('native.start:1')).toBeLessThan(h.calls.indexOf('change:begin'));
    await backend.stop();
  });

  it('refuses to change the session under a song that is playing', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    const change = jest.fn(async () => undefined);
    await expect(reopenOf(handle)(change)).rejects.toThrow(/pause it/);
    expect(change).not.toHaveBeenCalled();
    expect(handle.snapshot().phase).toBe('playing');
    await handle.stop('reopen test complete');
  });

  it('just runs the change for a song that is no longer the active one', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.unload('closed');
    const change = jest.fn(async () => undefined);
    const prepares = h.native.prepare.mock.calls.length;
    await reopenOf(handle)(change);
    expect(change).toHaveBeenCalledTimes(1);
    expect(h.native.prepare.mock.calls.length).toBe(prepares);
  });

  it('Android has no host to reopen: it only runs the change', async () => {
    const h = harness({ platform: 'android' });
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const mark = h.calls.length;
    const change = jest.fn(async () => {
      h.calls.push('change');
    });
    await reopenOf(handle)(change);
    expect(h.calls.slice(mark)).toEqual(['change']);
    expect(h.park).not.toHaveBeenCalled();
    await handle.stop('reopen test complete');
  });

  it('tolerates a build without the shared-output park', async () => {
    const h = harness();
    delete (NativeModules as Record<string, unknown>).NativeAudioRuntime;
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const change = jest.fn(async () => undefined);
    await reopenOf(handle)(change);
    expect(change).toHaveBeenCalledTimes(1);
    expect(handle.snapshot().phase).toBe('prepared');
    await handle.stop('reopen test complete');
  });
});

describe('the voice monitor controller on the real backend and coordinator', () => {
  function controllerOn(h: ReturnType<typeof harness>, project: LoadedProject) {
    const backend = createPlaybackBackend(h.engine, project);
    const native = {
      present: true,
      routeFacts: jest.fn(async () => ({ output: 'wired', inputUid: 'ios:built-in', refusal: '' })),
      begin: jest.fn(async (_gain: number, generation: number) => {
        h.calls.push(`vm:begin:${generation}`);
        return { ok: true, reason: '', queueMs: 12 };
      }),
      setGain: jest.fn(async () => true),
      status: jest.fn(async () => ({
        running: true, reason: '', queueMs: 12, peak: 0.2, missingFrames: 0, droppedBlocks: 0,
      })),
      end: jest.fn(async (generation: number) => {
        h.calls.push(`vm:end:${generation}`);
        return { ok: true };
      }),
      setMonitorLease: jest.fn(async (held: boolean) => {
        h.calls.push(`vm:lease:${held}`);
      }),
      subscribeState: jest.fn(() => () => undefined),
    };
    const controller = new VoiceMonitorController({
      native,
      system: {
        checkPermission: async () => 'Granted',
        requestPermission: async () => 'Granted',
        openSettings: jest.fn(),
      },
      preferences: {
        load: async () => ({ formatVersion: 1 as const, enabled: false, gainDb: 0 }),
        save: async next => ({ formatVersion: 1 as const, ...next }),
      },
      // The lease-only coordinator is covered in its own suite; here the session
      // change is a recorded step between the song's release and its prepare.
      acquire: async options => {
        h.calls.push('session:acquire');
        const started = await options.start('ios:built-in');
        if (!started.ok) throw new Error(started.error ?? 'start refused');
        return {
          generation: 1,
          release: async () => {
            await options.stop();
            h.calls.push('session:release');
          },
        };
      },
      statusPollMs: 1_000_000,
    });
    const detach = controller.attach({
      backend,
      resume: () => {
        void backend.play();
      },
    });
    return { backend, controller, detach, native };
  }

  const inOrder = (calls: string[], lines: string[], from = 0): void => {
    let at = from;
    for (const line of lines) {
      const found = calls.indexOf(line, at);
      if (found < 0) throw new Error(`"${line}" is not after ${at} in ${JSON.stringify(calls)}`);
      at = found + 1;
    }
  };

  it('toggled on and off during play: pause, release the generation, park, change, prepare, play; each way', async () => {
    const h = harness();
    const project = await h.load();
    const { backend, controller, detach } = controllerOn(h, project);
    await backend.play();
    expect(backend.playing).toBe(true);

    await controller.setEnabled(true, true);
    await flush();
    inOrder(h.calls, [
      'native.transport:1:pause',
      'native.unloadRetainingLanes:1',
      'park',
      'session:acquire',
      'vm:lease:true',
      'vm:begin:1',
      'native.prepare:2',
      'native.start:2',
    ]);
    expect(controller.snapshot()).toMatchObject({ enabled: true, engaged: true });
    expect(backend.playing).toBe(true);
    expect(h.calls.filter(call => call === 'native.start:1')).toHaveLength(1);

    const mark = h.calls.length;
    await controller.setEnabled(false, true);
    await flush();
    inOrder(
      h.calls,
      [
        'native.transport:2:pause',
        'native.unloadRetainingLanes:2',
        'park',
        'vm:end:1',
        'vm:lease:false',
        'session:release',
        'native.prepare:3',
        'native.start:3',
      ],
      mark,
    );
    expect(controller.snapshot()).toMatchObject({ enabled: false, engaged: false });
    expect(backend.playing).toBe(true);
    detach();
    await flush();
    await backend.stop();
  });

  it('a Play pressed while the change is running starts on the new generation', async () => {
    const h = harness();
    const project = await h.load();
    const { backend, controller, detach } = controllerOn(h, project);
    // paused, not started: the switch is turned on and Play follows at once
    const toggling = controller.setEnabled(true, true);
    await flush(3);
    const pressed = controller.beforePlay().then(() => backend.play());
    await toggling;
    await pressed;
    await flush();
    expect(h.calls.filter(call => call === 'native.start:1')).toHaveLength(0);
    expect(h.calls).toContain('native.start:2');
    inOrder(h.calls, ['session:acquire', 'vm:begin:1', 'native.prepare:2', 'native.start:2']);
    // the monitor's status poll must not outlive the test
    await controller.releaseForMic();
    detach();
    await backend.stop();
  });
});
