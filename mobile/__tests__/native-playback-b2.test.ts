import { NativeModules } from 'react-native';
import type { MultitrackEngine } from '../src/engine';
import { onLogLine } from '../src/log';
import type { ProjectDoc } from '../src/model';
import type { LoadedProject, ProjectEntry } from '../src/projects';
import {
  IosNativePlaybackCoordinator,
  NativePlaybackCommandError,
  nativePlaybackEligibility,
  NATIVE_CLOCK_PROJECTION_LIMIT_SEC,
  NATIVE_PRE_ROLL_POLL_MS,
  NATIVE_TELEMETRY_IDLE_POLL_MS,
  NATIVE_TELEMETRY_HELD_POLL_MS,
  NATIVE_TELEMETRY_POLL_MS,
  NATIVE_TELEMETRY_PROJECTION_LIMIT_SEC,
  parseNativePlaybackCapability,
  parseNativePlaybackLanePeaks,
  rebuildIosNativePlaybackCues,
  rebuildNativePlaybackCues,
  type NativePlaybackCapability,
  type NativePlaybackSessionStatus,
  type NativePlaybackResult,
  type NativePlaybackUnloadResult,
} from '../src/playback/native';
import type { IosNativePlaybackPreferenceStore } from '../src/playback/preferences';
import { playbackCountInDisplay } from '../src/playback/count-in-display';
import { md5Text, utf8TextByteLength } from '../src/md5';
import { WaveformStore } from '../src/waveform-store';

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

const androidEntry = (
  settings: Partial<ProjectDoc['settings']> = {},
): ProjectEntry => ({
  ...entry(settings),
  stems: {
    vocals: 'flac',
    drums: 'wav',
    bass: 'flac',
    guitar: 'flac',
    piano: 'flac',
    other: 'flac',
  },
});

const legacyOnlyEntry = (): ProjectEntry =>
  entry({
    custom: [
      {
        id: 'custom-caf',
        label: 'CAF fixture',
        color: '#ffffff',
        file: 'stems/custom-caf.caf',
      },
    ],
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

function harness(
  options: {
    waveforms?: Pick<WaveformStore, 'seed' | 'remember'>;
    prepareOk?: boolean;
    cleanupComplete?: boolean;
    current?: () => boolean;
    suspendRejectOnce?: boolean;
    suspendRejectOnCall?: number;
    suspendWait?: Promise<void>;
    suspendWaitOnCall?: number;
    transportError?: NativePlaybackResult['error'];
    transportReject?: Error;
    /** Drop unloadRetainingLanes from the bridge, the way a native build
     *  older than this JS has it. A rebuild must still work, by decoding. */
    noLaneRetention?: boolean;
    /** Parked bytes a retaining unload reports, and how much it says it still
     *  retains. Equal is the healthy shape; a mismatch is a graph that did not
     *  go away and must be refused. */
    parkedLaneBytes?: number;
    retainedOnPark?: number;
    platform?: 'ios' | 'android';
    /** Give the bridge the synchronous clock (`positionNow`), the way a
     *  native build with the method has it. Tests shape what it answers with
     *  `setPositionNow`; the default harness has no clock, the way an older
     *  build has none, so everything else keeps exercising the polled path. */
    syncClock?: boolean;
    /** Drop suspendOutput/resumeOutput from the bridge, the way a native
     *  build older than the background hold has it. */
    noStreamHold?: boolean;
    /** The host refuses to hold (iOS, or a duplex stream): suspendOutput
     *  answers a failed result and the stream keeps rendering. */
    refuseStreamHold?: boolean;
    /** The bridge says `playbackSwap` and its prepare accepts
     *  `swapFromGeneration`: the generation moves while the state stays
     *  running, the way the core arms a seam. The default harness has no
     *  swap, the way a binary older than it has none, so every other test
     *  keeps exercising the six-call rebuild. */
    swapCapable?: boolean;
    /** With swapCapable: the core refuses the swap (invalid-state — a held
     *  stream, a stream that is not running) and the facade must rebuild. */
    refuseSwap?: boolean;
  } = {},
) {
  const platform = options.platform ?? 'ios';
  const calls: string[] = [];
  let generation = 0;
  let state = 'unloaded';
  let nextLease = 40;
  const prepareRequests: Array<Record<string, unknown>> = [];
  const status = jest.fn(async () => ({
    ...capability(generation, state, 0, platform),
    playbackSwap: options.swapCapable === true,
  }));
  let positionNow: Record<string, unknown> | null = null;
  const native = {
    status,
    // The poll and the seek-receipt wait read session(); it derives from
    // status() here so a test that shapes the status (reportCompleted, the
    // terminal and retirement cases) shapes what the poll sees too. The real
    // bridge's session() never touches status() — the contract suite pins
    // that at the wrapper.
    session: jest.fn(async () => (await status()).session),
    ...(options.syncClock === true
      ? {
          syncClock: true,
          positionNow: jest.fn(() => positionNow),
        }
      : {}),
    ...(options.noStreamHold === true
      ? {}
      : {
          suspendOutput: jest.fn(async (next: number) => {
            calls.push(`native.suspendOutput:${next}`);
            if (options.refuseStreamHold === true)
              return result(next, state, false);
            return result(next, state);
          }),
          resumeOutput: jest.fn(async (next: number) => {
            calls.push(`native.resumeOutput:${next}`);
            return result(next, state);
          }),
        }),
    prepare: jest.fn(async (next: number, request: Record<string, unknown>) => {
      calls.push(`native.prepare:${next}`);
      prepareRequests.push(request);
      if (typeof request.swapFromGeneration === 'number') {
        // A swap prepare: the song keeps running under the old generation
        // until the seam; a refusal leaves everything exactly as it was.
        if (options.swapCapable !== true || options.refuseSwap === true)
          return {
            ...result(next, state, false),
            error: 'invalid-state',
            message: 'Native playback cannot replace that generation on its stream',
          };
        generation = next;
        return result(next, state);
      }
      generation = next;
      if (options.prepareOk === false) {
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
      if (options.transportReject) throw options.transportReject;
      if (options.transportError && options.transportError !== 'none')
        return {
          ...result(next, state, false),
          error: options.transportError,
          message: `injected ${options.transportError}`,
        };
      return result(next, state);
    }),
    setControl: jest.fn(async (next: number, control: Record<string, unknown>) => {
      calls.push(
        `native.control:${next}:${'laneId' in control ? 'lane' : 'master'}`,
      );
      return result(next, state);
    }),
    previewClick: jest.fn(async (next: number, sound: 0 | 1) => {
      calls.push(`native.preview:${next}:${sound === 1 ? 'accent' : 'ordinary'}`);
      return result(next, state);
    }),
    lanePeaks: jest.fn(async (next: number) => {
      calls.push(`native.lanePeaks:${next}`);
      return {
        ok: true,
        error: 'none',
        generation: next,
        bucketCount: 96,
        lanes: [
          { id: 'vocals', peaksValid: true, peaks: new Array<number>(96).fill(0.5) },
          { id: 'drums', peaksValid: true, peaks: new Array<number>(96).fill(0.25) },
        ],
        message: '',
      };
    }),
    stop: jest.fn(async (next: number) => {
      calls.push(`native.stop:${next}`);
      state = 'stopped';
      return result(next, state);
    }),
    unload: jest.fn(async (next: number) => {
      calls.push(`native.unload:${next}`);
      state = 'unloaded';
      const receipt = unload(next, ++nextLease);
      if (options.cleanupComplete === false) {
        return {
          ...receipt,
          cleanup: {
            ...receipt.cleanup,
            globallyComplete: false,
            fallbackSafe: false,
            safety: 'uncertain',
            handoffLease: 0,
            physicalOwnershipRetained: true,
          },
        };
      }
      return receipt;
    }),
    ...(options.noLaneRetention === true
      ? {}
      : {
          unloadRetainingLanes: jest.fn(async (next: number) => {
            calls.push(`native.unloadRetainingLanes:${next}`);
            state = 'unloaded';
            const parked = options.parkedLaneBytes ?? 140_000_000;
            const receipt = parkedUnload(next, parked);
            if (options.retainedOnPark === undefined) return receipt;
            return {
              ...receipt,
              cleanup: {
                ...receipt.cleanup,
                retainedBytes: options.retainedOnPark,
              },
            };
          }),
        }),
  };
  let outputHeldForNativePlayback = false;
  let suspensionRejected = false;
  let suspensionCount = 0;
  const engine = {
    sampleRate: 48_000,
    unload: jest.fn(() => calls.push('legacy.unload')),
    suspendOutputForNativePlayback: jest.fn(async () => {
      calls.push('legacy.suspend');
      outputHeldForNativePlayback = true;
      suspensionCount++;
      if (
        !suspensionRejected &&
        (options.suspendRejectOnce ||
          options.suspendRejectOnCall === suspensionCount)
      ) {
        suspensionRejected = true;
        throw new Error('injected legacy suspension rejection');
      }
      if (
        options.suspendWaitOnCall === undefined ||
        options.suspendWaitOnCall === suspensionCount
      )
        await options.suspendWait;
    }),
    allowLegacyOutputAfterNativeCleanup: jest.fn(() => {
      calls.push('legacy.allow'), (outputHeldForNativePlayback = false);
    }),
    get outputHeldForNativePlayback() {
      return outputHeldForNativePlayback;
    },
  } as unknown as MultitrackEngine;
  const releasePcm = jest.fn();
  const legacyProject: LoadedProject = {
    name: 'Legacy Test Song',
    doc: doc(),
    lyrics: null,
    stems: [
      {
        id: 'vocals',
        label: 'Vocals',
        color: '#fff',
        buffer: {
          buffer: { release: releasePcm },
        } as never,
      },
    ],
  };
  const legacyLoad = jest.fn(async () => {
    calls.push('legacy.decode');
    return legacyProject;
  });
  const preferenceLoad = jest.fn(async () => ({
    formatVersion: 1 as const,
    enabled: true,
  }));
  const preferences = {
    load: preferenceLoad,
    save: jest.fn(),
  } as unknown as IosNativePlaybackPreferenceStore;
  const coordinator = new IosNativePlaybackCoordinator({
    platform,
    native: native as never,
    preferences,
    waveforms: options.waveforms,
    legacyLoad: legacyLoad as never,
    now: () => 10,
  });
  const current = options.current ?? (() => true);
  const openingSteps = jest.fn();
  const load = (
    nextEntry: ProjectEntry = platform === 'android' ? androidEntry() : entry(),
    isCurrent: () => boolean = current,
  ) =>
    coordinator.load({
      entry: nextEntry,
      engine,
      sampleRate: 48_000,
      onStep: openingSteps,
      isCurrent,
    });
  return {
    coordinator,
    openingSteps,
    native,
    engine,
    legacyLoad,
    legacyProject,
    calls,
    load,
    prepareRequests,
    releasePcm,
    preferences,
    preferenceLoad,
    /** What the synchronous clock answers next (a `syncClock` harness). The
     *  parsed shape, already shaped like the bridge's answer. */
    setPositionNow: (next: Record<string, unknown> | null) => {
      positionNow = next;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error('condition did not become true');
}

beforeEach(() => {
  delete (NativeModules.FolderAccess as Record<string, unknown>).fileIdentity;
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

describe.each(['ios', 'android'] as const)(
  '%s Phase 4B product coordinator',
  platform => {
    it('persists content-bound envelopes queued before a same-song generation rebuild', async () => {
      (NativeModules.FolderAccess as Record<string, unknown>).fileIdentity = jest.fn(
        async (path: string) => ({ path, md5: md5Text(path), size: 1, mtimeMs: 1 }),
      );
      let stored: string | null = null;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const store = new WaveformStore({
        getPreference: async () => stored,
        setPreference: async (_key, value) => { stored = value; },
      });
      const remember = jest.fn(async (...args: Parameters<WaveformStore['remember']>) => {
        await gate;
        await store.remember(...args);
      });
      const h = harness({ platform, waveforms: { seed: md5 => store.seed(md5), remember } });
      const project = await h.load(platform === 'android' ? androidEntry() : entry());
      const handle = project.nativePlayback!;
      await handle.lanePeaks();
      expect(remember).toHaveBeenCalledTimes(1);
      await rebuildNativePlaybackCues(handle, null, {
        click: false, countInBars: 0, volume: 0, accent: true,
      });
      expect(h.native.prepare).toHaveBeenCalledTimes(2);
      release();
      await remember.mock.results[0].value;
      expect(stored).not.toBeNull();
      const persisted = JSON.parse(stored!);
      expect(persisted.entries.length).toBeGreaterThan(0);
      for (const envelope of persisted.entries) {
        expect(await new WaveformStore({ getPreference: async () => stored, setPreference: async () => {} }).seed(envelope.md5))
          .toMatchObject({ sourceMd5: envelope.md5, peaks: envelope.peaks });
      }
      await handle.unload('queued waveform rebuild complete');
    });

    it('reuses private measured envelopes across restarts of a picked folder with stale document hashes', async () => {
      const prepared = (h: ReturnType<typeof harness>) => h.prepareRequests[0].lanes as Array<{ id: string; contentMd5?: string; waveform?: { sourceMd5: string; peaks: readonly number[] } }>;
      let stored: string | null = null;
      const api = {
        getPreference: async (_key: string) => stored,
        setPreference: async (_key: string, value: string) => { stored = value; },
      };
      let vocalHash = 'a'.repeat(32);
      (NativeModules.FolderAccess as Record<string, unknown>).fileIdentity = jest.fn(
        async (path: string) => ({ path, md5: path.includes('vocals.') ? vocalHash : md5Text(path), size: 1, mtimeMs: 1 }),
      );
      const picked = platform === 'android' ? androidEntry() : entry();
      picked.metronomeRef = { source: 'picked', dir: picked.dir, root: 'picked-root' };
      picked.doc.stemHashes = { 'vocals.flac': { md5: 'f'.repeat(32), size: 1, mtimeMs: 1 } };
      picked.doc.waveforms = { vocals: { md5: 'f'.repeat(32), peaks: Array(96).fill(0.9) } };
      const external = JSON.stringify(picked.doc.waveforms);
      const first = harness({ platform, waveforms: new WaveformStore(api) });
      const loaded = await first.load(picked);
      first.native.lanePeaks = jest.fn(async generation => ({ ok: true, error: 'none', generation, bucketCount: 96, lanes: prepared(first).map(lane => ({ id: lane.id, peaksValid: true, peaks: Array(96).fill(0.5) })), message: '' }));
      expect(prepared(first).every(lane => lane.waveform === undefined)).toBe(true);
      const measured = await loaded.nativePlayback!.lanePeaks();
      await until(() => stored !== null);
      await loaded.nativePlayback!.unload('private waveform first process');

      const restart = harness({ platform, waveforms: new WaveformStore(api) });
      const restored = await restart.load(picked);
      for (const lane of prepared(restart)) {
        expect(lane.waveform?.peaks).toEqual(measured!.lanes.find(old => old.id === lane.id)!.peaks);
        expect(lane.waveform?.sourceMd5).toBe(lane.contentMd5);
      }
      await restored.nativePlayback!.unload('private waveform second process');

      // Same-size/restored-mtime replacement with unchanged external metadata.
      vocalHash = 'e'.repeat(32);
      const replaced = harness({ platform, waveforms: new WaveformStore(api) });
      const changed = await replaced.load(picked);
      expect(prepared(replaced).find(lane => lane.id === 'vocals')!.waveform).toBeUndefined();
      expect(prepared(replaced).filter(lane => lane.id !== 'vocals').every(lane => lane.waveform != null)).toBe(true);
      await changed.nativePlayback!.lanePeaks();
      await until(() => stored?.includes(vocalHash) === true);
      await changed.nativePlayback!.unload('private waveform replacement');
      const third = harness({ platform, waveforms: new WaveformStore(api) });
      const reopened = await third.load(picked);
      expect(prepared(third).find(lane => lane.id === 'vocals')!.waveform?.sourceMd5).toBe(vocalHash);
      expect(JSON.stringify(picked.doc.waveforms)).toBe(external);
      await reopened.nativePlayback!.unload('private waveform third process');
    });

    it('selects one native owner with a whole-song cue DTO and no JS PCM decode', async () => {
      const h = harness({ platform });
      const project = await h.load();

      expect(project.nativePlayback?.kind).toBe(`${platform}-native`);
      expect(project.stems).toEqual([]);
      expect(h.legacyLoad).not.toHaveBeenCalled();
      expect(h.native.prepare).toHaveBeenCalledTimes(1);
      expect(h.prepareRequests[0]).toMatchObject({
        outputDeviceUid:
          platform === 'android' ? 'android:7' : 'ios-output:speaker',
        playback: {
          version: 2,
          transport: { entrySeconds: 0, playbackRate: 1 },
          cues: {
            click: false,
            countInBars: 0,
            volume: 0.7,
            accent: true,
          },
        },
      });
      expect(h.prepareRequests[0]).not.toHaveProperty('events');
      expect(h.native.previewClick).toBeDefined();
      await project.nativePlayback?.unload('cross-platform contract cleanup');
    });

    it('seeds only valid actual-content lanes, including custom file mappings', async () => {
      const hashes = {
        vocals: 'a'.repeat(32),
        drums: 'b'.repeat(32),
        custom: 'c'.repeat(32),
        stale: 'd'.repeat(32),
      };
      const settings = {
        custom: [{
          id: 'custom-studio-id',
          label: 'Studio double',
          color: '#ffffff',
          file: 'stems/custom-take-7.mp3',
        }],
      };
      const projectDoc = doc(settings);
      projectDoc.stemHashes = {
        'vocals.flac': { md5: hashes.vocals, size: 1, mtimeMs: 1 },
        'drums.wav': { md5: hashes.drums, size: 1, mtimeMs: 1 },
        'custom-take-7.mp3': { md5: hashes.custom, size: 1, mtimeMs: 1 },
      };
      projectDoc.waveforms = {
        vocals: {
          version: 1,
          policy: 'singz.native.streaming-envelope.rms96-v1',
          md5: hashes.vocals,
          peaks: new Array(96).fill(0.5),
        },
        drums: {
          version: 1,
          policy: 'singz.native.streaming-envelope.rms96-v1',
          md5: hashes.stale,
          peaks: new Array(96).fill(0.25),
        },
        'custom-studio-id': {
          md5: hashes.custom,
          peaks: new Array(96).fill(0.4),
        },
      };
      const projectEntry = platform === 'android'
        ? androidEntry(settings)
        : entry(settings);
      projectEntry.doc = projectDoc;
      const identity = jest.fn(async (path: string) => ({
        path,
        md5: path.includes('vocals.')
          ? hashes.vocals
          : path.includes('drums.')
            ? hashes.drums
            : hashes.custom,
        size: 1,
        mtimeMs: 1,
      }));
      (NativeModules.FolderAccess as Record<string, unknown>).fileIdentity = identity;
      const h = harness({ platform });
      const project = await h.load(projectEntry);
      const lanes = h.prepareRequests[0].lanes as Array<{
        id: string;
        contentMd5?: string;
        waveform?: {
          version: number;
          policy: string;
          sourceMd5: string;
          bucketCount: number;
        };
      }>;
      const byId = Object.fromEntries(lanes.map(lane => [lane.id, lane]));

      expect(byId.vocals.contentMd5).toBe(hashes.vocals);
      expect(byId.vocals.waveform?.sourceMd5).toBe(hashes.vocals);
      expect(byId.drums.contentMd5).toBe(hashes.drums);
      // Negative control: trusting the document's stale hash or discarding the
      // whole set would either seed the wrong drums or lose the two valid hits.
      expect(byId.drums).not.toHaveProperty('waveform');
      expect(byId['custom-studio-id'].waveform).toMatchObject({
        version: 1,
        policy: 'singz.native.streaming-envelope.rms96-v1',
        sourceMd5: hashes.custom,
        bucketCount: 96,
      });
      expect(byId['custom-take-7']).toBeUndefined();
      expect(identity).toHaveBeenCalledTimes(lanes.length);
      await project.nativePlayback?.unload('waveform seed test cleanup');
    });

    it('queues an accent preview click on the exact running generation', async () => {
      const h = harness({ platform });
      const project = await h.load();
      const handle = project.nativePlayback!;
      await handle.start();

      await handle.previewClick(true);

      expect(h.native.previewClick).toHaveBeenCalledWith(1, 1);
      expect(h.calls).toContain('native.preview:1:accent');
      await handle.stop('preview click cleanup');
    });

    it('rebuilds structural cues at the signed project frame without replaying count-in', async () => {
      const h = harness({ platform });
      const beat = {
        beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
        bpm: 120,
        beatsPerBar: 4,
        downbeat: 0,
        downbeats: [0, 4],
        source: 'manual' as const,
      };
      const settings = {
        beat,
        metronome: {
          click: true,
          countInBars: 1,
          volume: 0.6,
          accent: true,
        },
      };
      const project = await h.load(
        platform === 'android' ? androidEntry(settings) : entry(settings),
      );
      h.native.status.mockResolvedValueOnce(
        capability(1, 'prepared', 72_000, platform),
      );

      await rebuildNativePlaybackCues(project.nativePlayback!, beat, {
        click: true,
        countInBars: 2,
        volume: 0.25,
        accent: false,
      });

      expect(h.prepareRequests[1]).toMatchObject({
        preparedStartProjectFrame: 72_000,
        playback: {
          transport: { entrySeconds: 0, playbackRate: 1 },
          cues: {
            click: true,
            countInBars: 2,
            volume: 0.25,
            accent: false,
          },
        },
      });
      expect(h.prepareRequests[1]).not.toHaveProperty('events');
      expect(h.calls).not.toContain('native.start:2');
      expect(h.legacyLoad).not.toHaveBeenCalled();
      await project.nativePlayback?.unload('cross-platform rebuild cleanup');
    });

    it('prepares one frame-domain training schedule instead of streaming duck ticks', async () => {
      const h = harness({ platform });
      const project = await h.load();
      h.native.status.mockResolvedValueOnce(
        capability(1, 'prepared', 48_000, platform),
      );

      await project.nativePlayback!.setTraining({
        mode: 'windows',
        windows: [
          { s: 0.25, e: 0.5 },
          { s: 1, e: 1.5 },
        ],
        stems: ['vocals'],
      });

      expect(h.prepareRequests[1]).toMatchObject({
        preparedStartProjectFrame: 48_000,
        training: {
          mode: 'windows',
          windows: [
            { startProjectFrame: 12_000, endProjectFrame: 24_000 },
            { startProjectFrame: 48_000, endProjectFrame: 72_000 },
          ],
          laneIds: ['vocals'],
          enabled: true,
        },
      });
      expect(h.native.setControl).not.toHaveBeenCalled();
      expect(h.native).not.toHaveProperty('setTrainingTick');
      await project.nativePlayback!.unload('training schedule cleanup');
    });

    it('never falls back after native ownership when output start fails', async () => {
      const h = harness({ platform });
      const project = await h.load();
      h.native.start.mockResolvedValueOnce(result(1, 'terminal', false));

      await expect(project.nativePlayback!.start()).resolves.toMatchObject({
        kind: 'failed',
      });

      expect(project.nativePlayback?.kind).toBe(`${platform}-native`);
      expect(h.legacyLoad).not.toHaveBeenCalled();
    });
  },
);

describe('Android Phase 4B product boundary', () => {
  it('keeps an iOS-tagged or missing Android capability on legacy before ownership', async () => {
    const h = harness({ platform: 'android' });
    h.native.status.mockResolvedValue(capability(0, 'unloaded', 0, 'ios'));

    const project = await h.load();

    expect(project.nativePlayback).toBeUndefined();
    expect(h.native.prepare).not.toHaveBeenCalled();
    expect(h.legacyLoad).toHaveBeenCalledTimes(1);
    expect(h.calls).toEqual(['legacy.decode']);
  });

  it.each([0, 1])(
    'keeps audio-focus or route retirement with status generation %i stopped and retryable on the native owner',
    async retiredGeneration => {
      const h = harness({ platform: 'android' });
      const project = await h.load();
      const handle = project.nativePlayback!;
      await handle.start();
      await until(() => !((handle as unknown as { polling: boolean }).polling));
      h.native.status.mockResolvedValueOnce(
        capability(retiredGeneration, 'unloaded', 0, 'android'),
      );

      await h.coordinator.pollHandle(handle as never);

      expect(handle.snapshot()).toMatchObject({
        phase: 'stopped',
        error: expect.stringMatching(/Tap Play to retry/i),
      });
      expect(h.calls).toContain('native.unload:1');
      expect(h.legacyLoad).not.toHaveBeenCalled();
    },
  );

  it('polls the session block, not the whole status, once the owner is up', async () => {
    const h = harness({ platform: 'android' });
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await until(() => !((handle as unknown as { polling: boolean }).polling));
    // The interval must not race the explicit poll below.
    (handle as unknown as { stopPolling(): void }).stopPolling();
    h.native.session.mockClear();
    h.native.status.mockClear();

    await h.coordinator.pollHandle(handle as never);

    // The harness derives session() from status(), so status is reached
    // exactly once, through session — never by the poll itself. The real
    // bridge's session() never calls status() at all (the contract suite).
    expect(h.native.session).toHaveBeenCalledTimes(1);
    expect(h.native.status).toHaveBeenCalledTimes(1);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 1 });
  });
});

describe.each(['ios', 'android'] as const)(
  '%s route/interruption recovery',
  platform => {
    it('retires the exact generation and requires an explicit Play retry on the new route', async () => {
      const h = harness({ platform });
      const project = await h.load(entry({
        transpose: 2,
        tempo: 0.9,
        beat: {
          beats: [0, 0.5, 1, 1.5],
          bpm: 120,
          beatsPerBar: 4,
          downbeat: 0,
          source: 'manual',
        },
        metronome: {
          click: true,
          countInBars: 1,
          volume: 0.7,
          accent: true,
        },
      }));
      const handle = project.nativePlayback!;
      await handle.start();
      await until(() => !((handle as unknown as { polling: boolean }).polling));
      await handle.setLaneControl('vocals', 0.35, true, false);
      await handle.setMasterGain(0.55);
      await handle.setLoop(0.25, 1.25);
      const terminal = capability(1, 'terminal', 24_000, platform);
      Object.assign(terminal.session as unknown as Record<string, unknown>, {
        terminalReason: 'interrupted',
        transportState: 'playing',
        playbackRate: 0.9,
        transposeSemitones: 2,
        masterGain: 0.55,
        loopEnabled: true,
        loopStartFrame: 12_000,
        loopEndFrame: 60_000,
        lanes: terminal.session.lanes.map(lane =>
          lane.id === 'vocals'
            ? { ...lane, gain: 0.35, muted: true, solo: false }
            : lane,
        ),
      });
      h.native.status.mockResolvedValueOnce(terminal);

      await h.coordinator.pollHandle(handle as never);

      expect(handle.snapshot()).toMatchObject({
        phase: 'stopped',
        error: expect.stringMatching(/interrupted.*Tap Play to retry/i),
      });
      expect(h.calls).toContain('native.unload:1');
      expect(h.native.start).toHaveBeenCalledTimes(1);

      await expect(handle.start()).resolves.toEqual({ kind: 'started' });
      expect(h.prepareRequests).toHaveLength(2);
      expect(h.prepareRequests[0]).not.toHaveProperty(
        'preparedStartProjectFrame',
      );
      expect(h.prepareRequests[1]).toMatchObject({
        handoffLease: 41,
        // Play after the interruption counts in again from where the song
        // stopped, as legacy does on every Play: the ordinary start with the
        // paused spot as the count-in's anchor, not a flat structural start
        // (decided 2026-09-05, with Play after a pause). The anchor is where
        // the BAR is — a stopped transport shows the render head untouched,
        // so the count-in lands exactly there.
        playback: {
          transport: { playbackRate: 0.9, transposeSemitones: 2, countInAnchorSeconds: 0.5 },
          cues: { countInBars: 1 },
        },
        masterGain: 0.55,
        lanes: [
          expect.objectContaining({
            id: 'vocals',
            gain: 0.35,
            muted: true,
            solo: false,
          }),
          expect.objectContaining({ id: 'drums' }),
        ],
        initialTransport: {
          state: 'playing',
          loop: {
            startProjectFrame: 12_000,
            endProjectFrame: 60_000,
          },
        },
      });
      expect(h.prepareRequests[1]).not.toHaveProperty('preparedStartProjectFrame');
      expect(h.native.start).toHaveBeenCalledTimes(2);
      expect(h.legacyLoad).not.toHaveBeenCalled();
      await handle.stop('route recovery test cleanup');
    });
  },
);

describe('iOS B2 backend selection and ownership', () => {
  it('reports a sampled presentation estimate with route latency, never detected sound onset', async () => {
    const lines: string[] = [];
    const off = onLogLine(e => { if (e.source === 'dsp') lines.push(e.line); });
    const h = harness();
    const project = await h.load();
    try {
      await project.nativePlayback!.start();
      const telemetry = project.nativePlayback as unknown as {
        publishTelemetry(session: NativePlaybackSessionStatus): void;
      };
      const sample = { ...capability(1, 'running', 48_000).session!,
        audibleFrames: 0, graphLatencyFrames: 0,
        devicePresentationLatencyFrames: 96_000, presentationLatencyFrames: 96_000,
        totalPresentationLatencyFrames: 96_000,
      };
      telemetry.publishTelemetry(sample);
      expect(lines.some(line => line.startsWith('presentation counter first observed'))).toBe(false);
      telemetry.publishTelemetry({ ...sample, renderedFrames: 144_000, audibleFrames: 48_000 });
      const observed = lines.find(line => line.startsWith('presentation counter first observed'));
      expect(observed).toContain('estimated presented 48000 frames · rendered 144000 frames');
      expect(observed).toContain('presentation latency 96000 frames (graph 0, route 96000)');
      expect(observed).toContain('48000 Hz');
      expect(observed).toContain('status polling');
      expect(lines.some(line => line.startsWith('first audible callback'))).toBe(false);
    } finally {
      off();
      await project.nativePlayback!.unload('presentation estimate diagnostic test');
    }
  });

  it('records explicit DSP initialization, graph, AudioHost and render evidence', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(logEntry => {
      if (logEntry.source === 'dsp') lines.push(logEntry.line);
    });
    try {
      const h = harness();
      const project = await h.load();
      h.native.status.mockResolvedValue(capability(1, 'running', 48_000));
      await project.nativePlayback?.start();
      await until(() => lines.some(line => line.startsWith('render health')));

      expect(lines).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /iOS runtime ready.*phase-ios-q32-time-pitch-v3.*anchored-preview\.v4.*zdsp graph.*zcore AudioHost adapter/i,
          ),
          expect.stringMatching(
            /preparing graph.*transport v2 entry 0\.000 s.*cues click off, count-in 0 bars/i,
          ),
          expect.stringMatching(/graph ready.*10 nodes\/9 connections/i),
          expect.stringMatching(/iOS audio session ready.*48 kHz.*256 frame/i),
          expect.stringMatching(/zcore AudioHost open.*iPhone Speaker/i),
          expect.stringMatching(
            /rendering started.*zdsp graph owns native output/i,
          ),
          expect.stringMatching(
            /presentation counter first observed.*estimated presented.*presentation latency/i,
          ),
          expect.stringMatching(/render health.*1\.0 s processed.*xruns 0/i),
        ]),
      );
      await project.nativePlayback?.stop('logging test complete');
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/graph released.*callback ownership released/i),
          expect.stringMatching(/rendering stopped.*logging test complete/i),
        ]),
      );
    } finally {
      unsubscribe();
    }
  });

  it('selects and prepares native before any legacy decode and owns zero JS song buffers', async () => {
    const h = harness();
    const project = await h.load();

    expect(project.nativePlayback?.kind).toBe('ios-native');
    expect(project.stems).toEqual([]);
    expect(h.legacyLoad).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['native.prepare:1']);
    expect(h.prepareRequests[0]).toMatchObject({
      outputDeviceUid: 'ios-output:speaker',
      outputChannels: [0, 1],
      sampleRate: 48_000,
      lanes: [
        expect.objectContaining({
          id: 'vocals',
          path: '/app/stems/vocals.flac',
        }),
        expect.objectContaining({ id: 'drums', path: '/app/stems/drums.wav' }),
      ],
      playback: {
        version: 2,
        transport: { entrySeconds: 0, playbackRate: 1 },
        cues: {
          click: false,
          countInBars: 0,
          volume: 0.7,
          accent: true,
        },
      },
    });
    expect(h.prepareRequests[0]).not.toHaveProperty('durationSeconds');
    expect(h.prepareRequests[0]).not.toHaveProperty('preparedStartProjectFrame');
  });

  it('quiesces legacy output before configuring/opening and starts only at frame zero', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback?.start();

    expect(h.calls).toEqual([
      'native.prepare:1',
      'legacy.unload',
      'legacy.suspend',
      'native.configure:1',
      'native.open:1',
      'native.start:1',
    ]);
    await project.nativePlayback?.stop('test complete');
  });

  it('keeps a failed selected project native after a complete cleanup proof', async () => {
    const h = harness({ prepareOk: false });
    const project = await h.load();

    expect(project.nativePlayback).toBeDefined();
    expect(project.nativePlayback?.snapshot()).toMatchObject({
      phase: 'stopped',
      error: expect.stringMatching(/prepare refused/i),
    });
    expect(h.calls).toEqual([
      'native.prepare:1',
      'native.unload:1',
      'legacy.allow',
    ]);
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it.each(['configureOutputSession', 'openOutput'] as const)(
    'stays native when pre-start %s delivery fails',
    async command => {
      const h = harness();
      const project = await h.load();
      h.native[command].mockRejectedValueOnce(new Error('injected delivery'));

      const outcome = await project.nativePlayback?.start();

      expect(outcome).toMatchObject({
        kind: 'failed',
        error: expect.stringMatching(/remains stopped on the native backend/i),
      });
      expect(h.calls).toContain('native.unload:1');
      expect(h.legacyLoad).not.toHaveBeenCalled();
      expect(h.calls).not.toContain('native.start:1');
    },
  );

  /* The route a graph is prepared for and the route the phone is actually
     on are two different things, and a phone moves between them whenever it
     likes: a car connects, headphones come out, a call ends somewhere else.
     The graph is prepared when the song OPENS, so Play can be minutes later.
     Field log, twice on one iPhone two days apart: prepared for the speaker,
     Play refused with "The active iOS output route does not match the
     prepared device", and the player sat stopped with an error until the
     song was closed and reopened — the reopen prepared for whatever was live
     by then and played first time. */
  it('follows the output route when it moves between the prepare and Play', async () => {
    const h = harness();
    const project = await h.load();
    h.native.configureOutputSession.mockResolvedValueOnce({
      ...result(1, 'prepared', false),
      error: 'invalid-configuration',
      message: 'The active iOS output route does not match the prepared device',
    });
    // Only the ROUTE moves: the rest of the status stays the harness's own,
    // so the generation the re-prepare claims still agrees with it.
    const published = h.native.status.getMockImplementation()!;
    h.native.status.mockImplementation(async () => ({
      ...(await published()),
      outputs: [
        {
          uid: 'ios-output:carplay',
          label: 'CarPlay',
          default: true,
          channels: 2,
          sampleRate: 48_000,
        },
      ],
    }));

    const outcome = await project.nativePlayback?.start();

    expect(outcome).toMatchObject({ kind: 'started' });
    // The graph aimed at the speaker is released, one is prepared for the
    // route the singer is listening on, and THAT one plays.
    expect(h.calls).toContain('native.unload:1');
    expect(h.calls).toContain('native.prepare:2');
    expect(h.calls).toContain('native.start:2');
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({
      outputDeviceUid: 'ios-output:carplay',
    });
    expect(h.legacyLoad).not.toHaveBeenCalled();
    // This is the one route test that reaches 'playing', so it owns the
    // telemetry poll and has to give it back — a live interval keeps the
    // whole jest process alive after the suite passes.
    await project.nativePlayback?.stop('route test complete');
  });

  it('treats a route that merely grew a channel as the same route', async () => {
    const h = harness();
    const project = await h.load();
    h.native.configureOutputSession.mockResolvedValueOnce({
      ...result(1, 'prepared', false),
      error: 'invalid-configuration',
      message: 'The active iOS output route does not match the prepared device',
    });
    // Same device, same rate, one more channel than the prepare saw. The
    // prepared indices still fit, so the session check would not refuse for
    // THAT, and rebuilding here would be a rebuild bought on a refusal that
    // was about something else.
    const published = h.native.status.getMockImplementation()!;
    h.native.status.mockImplementation(async () => ({
      ...(await published()),
      outputs: [
        {
          uid: 'ios-output:speaker',
          label: 'iPhone Speaker',
          default: true,
          channels: 4,
          sampleRate: 48_000,
        },
      ],
    }));

    const outcome = await project.nativePlayback?.start();

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/remains stopped on the native backend/i),
    });
    expect(h.calls).not.toContain('native.prepare:2');
  });

  it('reports a pre-start refusal that is not the route without preparing again', async () => {
    const h = harness();
    const project = await h.load();
    // The same refusal shape, with the route exactly where the graph left
    // it: nothing here is the route, so nothing is rebuilt and the singer
    // gets the refusal.
    h.native.configureOutputSession.mockResolvedValueOnce({
      ...result(1, 'prepared', false),
      error: 'invalid-configuration',
      message: 'The iOS playback session is not active',
    });

    const outcome = await project.nativePlayback?.start();

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/remains stopped on the native backend/i),
    });
    expect(h.calls).not.toContain('native.prepare:2');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('follows a moved route ONCE, then reports the refusal', async () => {
    const h = harness();
    const project = await h.load();
    // Every configure refuses and the route keeps moving: one retry, never a
    // loop chasing a route that will not settle.
    h.native.configureOutputSession.mockImplementation(async (next: number) => {
      h.calls.push(`native.configure:${next}`);
      return {
        ...result(next, 'prepared', false),
        error: 'invalid-configuration',
        message:
          'The active iOS output route does not match the prepared device',
      };
    });
    let moves = 0;
    const published = h.native.status.getMockImplementation()!;
    h.native.status.mockImplementation(async () => ({
      ...(await published()),
      outputs: [
        {
          uid: `ios-output:moving-${++moves}`,
          label: `Route ${moves}`,
          default: true,
          channels: 2,
          sampleRate: 48_000,
        },
      ],
    }));

    const outcome = await project.nativePlayback?.start();

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/remains stopped on the native backend/i),
    });
    expect(h.calls.filter(call => call.startsWith('native.prepare:'))).toEqual([
      'native.prepare:1',
      'native.prepare:2',
    ]);
    expect(h.calls).not.toContain('native.start:2');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('never falls back after the native start command may have rendered', async () => {
    const h = harness();
    const project = await h.load();
    h.native.start.mockRejectedValueOnce(new Error('injected start delivery'));

    const outcome = await project.nativePlayback?.start();

    expect(outcome).toMatchObject({ kind: 'failed' });
    expect(h.calls).toContain('native.unload:1');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('keeps a stopped native owner native when a later restart cannot reopen output', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.stop('first native run complete');
    h.native.configureOutputSession.mockRejectedValueOnce(
      new Error('route disappeared during restart'),
    );

    const outcome = await handle.start();

    expect(outcome).toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/remains stopped on the native backend/i),
    });
    expect(handle.snapshot()).toMatchObject({ phase: 'stopped' });
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('blocks fallback when native cleanup is uncertain', async () => {
    const h = harness({ prepareOk: false, cleanupComplete: false });
    await expect(h.load()).rejects.toThrow(
      /cleanup did not authorize|cleanup is uncertain/i,
    );
    expect(h.legacyLoad).not.toHaveBeenCalled();
    expect(h.calls).toEqual(['native.prepare:1', 'native.unload:1']);
  });

  it('consumes the exact fallback lease after suspending legacy and never replays it', async () => {
    const h = harness({ prepareOk: false });
    await h.load();
    h.native.prepare.mockImplementation(
      async (next: number, request: Record<string, unknown>) => {
        h.calls.push(`native.prepare:${next}`);
        h.prepareRequests.push(request);
        return result(next, 'prepared');
      },
    );
    h.native.status.mockResolvedValue(capability(2, 'prepared'));

    const project = await h.load();
    expect(project.nativePlayback).toBeDefined();
    expect(h.calls.slice(-3)).toEqual([
      'legacy.unload',
      'legacy.suspend',
      'native.prepare:2',
    ]);
    expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
    expect(h.prepareRequests[0]).not.toHaveProperty('handoffLease');
  });

  it('rolls back an unclaimed owner when legacy suspension rejects and can recover', async () => {
    const h = harness({ suspendRejectOnce: true });
    const first = await h.load();
    await first.nativePlayback!.stop('obtain fallback lease');

    await expect(h.load()).rejects.toThrow(
      /could not suspend legacy output before claiming/i,
    );

    expect(h.native.prepare).toHaveBeenCalledTimes(1);
    expect(h.engine.outputHeldForNativePlayback).toBe(false);
    await expect(
      h.coordinator.stopForOwnership('Train after pre-claim rollback'),
    ).resolves.toBe(true);

    const legacy = await h.load(legacyOnlyEntry());
    expect(legacy).toBe(h.legacyProject);

    const recovered = await h.load();
    expect(recovered.nativePlayback).toBeDefined();
    expect(h.native.prepare).toHaveBeenCalledTimes(2);
    expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
    await recovered.nativePlayback!.stop('recovery complete');
  });

  it('rolls back cancellation after legacy suspension and reuses the same lease', async () => {
    const suspension = deferred<void>();
    const h = harness({ suspendWait: suspension.promise });
    const first = await h.load();
    await first.nativePlayback!.stop('obtain fallback lease');

    const staleLoad = h.load();
    const staleResult =
      expect(staleLoad).rejects.toThrow(/cancelled|superseded/i);
    await until(
      () => h.calls.filter(call => call === 'legacy.suspend').length === 1,
    );
    const leaving = h.coordinator.unloadActive(
      'Back while legacy suspension is pending',
    );
    const recoveredLoad = h.load();

    suspension.resolve();
    await staleResult;
    await expect(leaving).resolves.toBeUndefined();
    const recovered = await recoveredLoad;

    expect(recovered.nativePlayback).toBeDefined();
    expect(h.native.prepare).toHaveBeenCalledTimes(2);
    expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
    expect(h.calls).toEqual(
      expect.arrayContaining([
        'legacy.suspend',
        'legacy.allow',
        'native.prepare:2',
      ]),
    );
    expect(h.calls.indexOf('legacy.allow')).toBeLessThan(
      h.calls.lastIndexOf('legacy.suspend'),
    );
    await recovered.nativePlayback!.stop('recovery complete');
  });

  it('unloads a stale prepared generation instead of attaching it to another song', async () => {
    let current = true;
    const h = harness({ current: () => current });
    h.native.prepare.mockImplementation(async (next: number) => {
      h.calls.push(`native.prepare:${next}`);
      current = false;
      return result(next, 'prepared');
    });
    await expect(h.load()).rejects.toThrow(/superseded/);
    expect(h.calls).toContain('native.unload:1');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('stops and unloads native ownership for app/training lifecycle handoff', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback?.start();
    await expect(
      h.coordinator.stopForOwnership('test lifecycle'),
    ).resolves.toBe(true);

    expect(h.calls).toContain('native.stop:1');
    expect(h.calls).toContain('native.unload:1');
    expect(h.calls.indexOf('native.stop:1')).toBeLessThan(
      h.calls.indexOf('native.unload:1'),
    );
  });

  it('turns a stopped restart prepare failure into an actionable error state', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.stop('prepare restart test');
    h.native.prepare.mockImplementationOnce(async (next: number) => {
      h.calls.push(`native.prepare:${next}`);
      return result(next, 'unloaded', false);
    });

    const outcome = await handle.start();

    expect(outcome).toMatchObject({ kind: 'failed' });
    expect(handle.snapshot()).toMatchObject({
      phase: 'error',
      error: expect.stringMatching(/prepare|refused/i),
    });
  });

  it('passes the hash-bound portable graph projection to native without opaque fields', async () => {
      const graph = {
        format: 1,
        engine: 'singz-dsp',
        nodes: [{
          id: '1',
          type: '73696e677a2d6473700000000000000d',
          typeVersion: 7,
          execution: 'vendor-bridge',
          unavailable: 'silence',
          ports: { inputs: [], outputs: [{ id: 'out', channels: 2 }] },
          parameters: { depth: 0.25 },
          adapterState: {
            encoding: 'base64',
            data: '',
            bytes: 0,
            sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          },
          vendorOpaque: { keep: true },
        }],
        connections: [],
      };
      const text = JSON.stringify(graph);
      const graphMd5 = md5Text(text);
      const graphBytes = utf8TextByteLength(text);
      const next = entry();
      next.doc = {
        ...next.doc,
        graphHash: {
          format: 1,
          md5: graphMd5,
          size: graphBytes,
          mtimeMs: 1,
        },
      };
      (NativeModules.FolderAccess as Record<string, jest.Mock>).statFile.mockResolvedValue({
        md5: graphMd5, size: graphBytes, mtimeMs: 1,
      });
      (NativeModules.FolderAccess as Record<string, jest.Mock>).readText.mockImplementation(
        async (_project: string, file: string) => file === 'graph.json' ? text : '{"lines":[]}',
      );
      const h = harness();
      const project = await h.load(next);
      expect(project.graph?.kind).toBe('known');
      expect(h.prepareRequests[0]).toMatchObject({
        graphDocument: {
          format: 1,
          engine: 'singz-dsp',
          nodes: [expect.objectContaining({ id: '1', unavailable: 'silence' })],
          connections: [],
        },
      });
      expect(
        ((h.prepareRequests[0].graphDocument as { nodes: Record<string, unknown>[] }).nodes[0]),
      ).not.toHaveProperty('adapterState');
      expect(
        ((h.prepareRequests[0].graphDocument as { nodes: Record<string, unknown>[] }).nodes[0]),
      ).not.toHaveProperty('vendorOpaque');
  });

  it('restores the stopped restart lease when pre-claim suspension rejects', async () => {
    const h = harness({ suspendRejectOnCall: 2 });
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.stop('restart suspension rejection setup');

    await expect(handle.start()).resolves.toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/restart preparation|suspension rejection/i),
    });

    expect(handle.snapshot()).toMatchObject({
      phase: 'stopped',
      error: expect.stringMatching(/restart preparation|suspension rejection/i),
    });
    expect(h.engine.outputHeldForNativePlayback).toBe(false);
    expect(h.native.prepare).toHaveBeenCalledTimes(1);

    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
    await handle.stop('restart suspension rejection recovery');
  });

  it.each(['Train', 'Back'] as const)(
    'restores the stopped restart lease when %s cancels deferred suspension',
    async action => {
      const suspension = deferred<void>();
      const h = harness({
        suspendWait: suspension.promise,
        suspendWaitOnCall: 2,
      });
      const project = await h.load();
      const handle = project.nativePlayback!;
      await handle.start();
      await handle.stop(`restart ${action} cancellation setup`);

      const restarting = handle.start();
      await until(
        () => h.calls.filter(call => call === 'legacy.suspend').length === 2,
      );
      const handoff =
        action === 'Train'
          ? h.coordinator.stopForOwnership('Train during restart suspension')
          : handle.unload('Back during restart suspension');
      suspension.resolve();

      await expect(restarting).resolves.toMatchObject({ kind: 'failed' });
      await expect(handoff).resolves.toBe(
        action === 'Train' ? true : undefined,
      );
      expect(h.engine.outputHeldForNativePlayback).toBe(false);
      expect(h.native.prepare).toHaveBeenCalledTimes(1);

      const recovered =
        action === 'Train' ? handle : (await h.load()).nativePlayback!;
      await expect(recovered.start()).resolves.toEqual({ kind: 'started' });
      expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
      await recovered.stop(`restart ${action} cancellation recovery`);
    },
  );

  it('keeps Back native-only after a pre-start output refusal', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    h.native.configureOutputSession.mockResolvedValueOnce(
      result(1, 'prepared', false),
    );
    const starting = handle.start();
    await until(() => h.calls.includes('native.unload:1'));
    const leaving = handle.unload('Back pressed during fallback');

    await expect(starting).resolves.toMatchObject({ kind: 'failed' });
    await expect(leaving).resolves.toBeUndefined();
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('keeps native ownership published while retirement proof is pending', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback!.start();
    const proof = deferred<NativePlaybackUnloadResult>();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      return proof.promise;
    });

    const legacy = h.load(legacyOnlyEntry());
    await until(() => h.calls.includes('native.unload:1'));
    expect(h.legacyLoad).not.toHaveBeenCalled();
    expect(h.engine.outputHeldForNativePlayback).toBe(true);
    proof.resolve(unload(1, 77));

    await expect(legacy).resolves.toBe(h.legacyProject);
    expect(h.calls.indexOf('legacy.decode')).toBeGreaterThan(
      h.calls.indexOf('native.unload:1'),
    );
  });

  it('publishes preparing ownership before the native claim can settle', async () => {
    const h = harness();
    const preparing = deferred<NativePlaybackResult>();
    h.native.status
      .mockResolvedValueOnce(capability())
      .mockResolvedValueOnce(capability(1, 'prepared'));
    h.native.prepare.mockImplementationOnce(async next => {
      h.calls.push(`native.prepare:${next}`);
      return preparing.promise;
    });

    const loading = h.load();
    await until(() => h.calls.includes('native.prepare:1'));
    let handoffSettled = false;
    const handoff = h.coordinator
      .stopForOwnership('training during prepare')
      .then(value => {
        handoffSettled = true;
        return value;
      });
    await Promise.resolve();
    expect(handoffSettled).toBe(false);
    preparing.resolve(result(1, 'prepared'));

    await expect(loading).resolves.toMatchObject({ nativePlayback: {} });
    await expect(handoff).resolves.toBe(true);
    expect(h.calls).toContain('native.unload:1');
  });

  it('keeps training, mic and legacy blocked after uncertain retirement', async () => {
    const h = harness({ cleanupComplete: false });
    const project = await h.load();
    await project.nativePlayback!.start();

    await expect(h.load(legacyOnlyEntry())).rejects.toThrow(
      /cleanup is uncertain/i,
    );
    await expect(
      h.coordinator.stopForOwnership('training requested'),
    ).resolves.toBe(false);
    expect(h.legacyLoad).not.toHaveBeenCalled();
    expect(h.engine.outputHeldForNativePlayback).toBe(true);
  });

  it('cancels Stop during each Start await without fallback or late Playing publication', async () => {
    for (const command of [
      'configureOutputSession',
      'openOutput',
      'start',
    ] as const) {
      const h = harness();
      const project = await h.load();
      const handle = project.nativePlayback!;
      const pending = deferred<NativePlaybackResult>();
      h.native[command].mockImplementationOnce(async next => {
        h.calls.push(
          `native.${
            command === 'configureOutputSession' ? 'configure' : command
          }:${next}`,
        );
        return pending.promise;
      });

      const starting = handle.start();
      await until(() => h.native[command].mock.calls.length === 1);
      const stopping = h.coordinator.stopForOwnership(`stop during ${command}`);
      pending.resolve(
        result(
          1,
          command === 'start'
            ? 'running'
            : command === 'openOutput'
            ? 'output-open'
            : 'prepared',
        ),
      );

      await expect(starting).resolves.toMatchObject({ kind: 'failed' });
      await expect(stopping).resolves.toBe(true);
      expect(h.legacyLoad).not.toHaveBeenCalled();
      expect(handle.snapshot().phase).toBe('stopped');
    }
  });

  it('does not republish Prepared when Stop cancels a restart prepare await', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.stop('prepare cancellation setup');
    const preparing = deferred<NativePlaybackResult>();
    h.native.prepare.mockImplementationOnce(async next => {
      h.calls.push(`native.prepare:${next}`);
      return preparing.promise;
    });

    const restarting = handle.start();
    await until(() => h.native.prepare.mock.calls.length === 2);
    const stopping = h.coordinator.stopForOwnership('stop during prepare');
    preparing.resolve(result(2, 'prepared'));

    await expect(restarting).resolves.toMatchObject({ kind: 'failed' });
    await expect(stopping).resolves.toBe(true);
    expect(handle.snapshot().phase).toBe('stopped');
    expect(h.native.configureOutputSession).toHaveBeenCalledTimes(1);
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('does not publish a restart-prepare catch after Back cancels its cleanup await', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.stop('restart catch setup');
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(null as never);
    const proof = deferred<NativePlaybackUnloadResult>();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      return proof.promise;
    });

    const restarting = handle.start();
    await until(() =>
      h.native.unload.mock.calls.some(([generation]) => generation === 2),
    );
    const leaving = handle.unload('Back during restart cleanup');
    proof.resolve(unload(2, 104));

    await expect(restarting).resolves.toMatchObject({ kind: 'failed' });
    await expect(leaving).resolves.toBeUndefined();
    expect(handle.snapshot().phase).toBe('stopped');
  });

  it.each([
    ['Stop', 'result'],
    ['Back', 'throw'],
  ] as const)(
    'does not publish a native start %s failure after %s cancels its cleanup await',
    async (action, failure) => {
      const h = harness();
      const project = await h.load();
      const handle = project.nativePlayback!;
      if (failure === 'result')
        h.native.start.mockImplementationOnce(async next => {
          h.calls.push(`native.start:${next}`);
          return result(next, 'output-open', false);
        });
      else
        h.native.start.mockImplementationOnce(async next => {
          h.calls.push(`native.start:${next}`);
          throw new Error('injected start delivery');
        });
      const proof = deferred<NativePlaybackUnloadResult>();
      h.native.unload.mockImplementationOnce(async next => {
        h.calls.push(`native.unload:${next}`);
        return proof.promise;
      });

      const starting = handle.start();
      await until(() => h.calls.includes('native.unload:1'));
      const teardown =
        action === 'Stop'
          ? h.coordinator.stopForOwnership('Stop during failed start cleanup')
          : handle.unload('Back during failed start cleanup');
      proof.resolve(unload(1, 105));

      await expect(starting).resolves.toMatchObject({ kind: 'failed' });
      await expect(teardown).resolves.toBe(
        action === 'Stop' ? true : undefined,
      );
      expect(handle.snapshot().phase).toBe('stopped');
    },
  );

  it('rejects a duplicate Start tap before a second native transition can queue', async () => {
    const h = harness();
    const project = await h.load();
    const pending = deferred<NativePlaybackResult>();
    h.native.configureOutputSession.mockImplementationOnce(async next => {
      h.calls.push(`native.configure:${next}`);
      return pending.promise;
    });

    const first = project.nativePlayback!.start();
    await until(() => h.native.configureOutputSession.mock.calls.length === 1);
    await expect(project.nativePlayback!.start()).resolves.toMatchObject({
      kind: 'failed',
      error: expect.stringMatching(/already starting/i),
    });
    pending.resolve(result(1, 'prepared'));
    await expect(first).resolves.toEqual({ kind: 'started' });
    expect(h.native.openOutput).toHaveBeenCalledTimes(1);
    expect(h.native.start).toHaveBeenCalledTimes(1);
    await project.nativePlayback!.stop('duplicate Start test complete');
  });

  it('deduplicates concurrent generation cleanup before a restart consumes its lease', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    const proof = deferred<NativePlaybackUnloadResult>();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      return proof.promise;
    });

    const firstStop = handle.stop('first stop');
    await until(() => h.calls.includes('native.unload:1'));
    const secondStop = handle.stop('duplicate stop');
    proof.resolve(unload(1, 88));
    await Promise.all([firstStop, secondStop]);
    expect(h.native.unload).toHaveBeenCalledTimes(1);

    await handle.start();
    expect(h.prepareRequests.at(-1)).toMatchObject({ handoffLease: 88 });
    expect(h.engine.outputHeldForNativePlayback).toBe(true);
    expect(h.native.unload).toHaveBeenCalledTimes(1);
    await handle.stop('cleanup dedupe test complete');
  });

  it('accepts authoritative nested cleanup when the root stays attributed to an older failed command', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback!.start();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      return {
        ...unload(next, 61),
        ok: false,
        error: 'provider-failure' as const,
        generation: next - 1,
      };
    });

    await expect(
      h.coordinator.stopForOwnership('nested cleanup authority'),
    ).resolves.toBe(true);
    expect(h.engine.outputHeldForNativePlayback).toBe(false);
  });

  it('rejects root success without an exact globally safe nested cleanup proof', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback!.start();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      const receipt = unload(next, 61);
      return {
        ...receipt,
        ok: true,
        cleanup: {
          ...receipt.cleanup,
          globallyComplete: false,
          fallbackSafe: false,
          physicalOwnershipRetained: true,
          handoffLease: 0,
        },
      };
    });

    await expect(
      h.coordinator.stopForOwnership('nested cleanup incomplete'),
    ).resolves.toBe(false);
    expect(h.engine.outputHeldForNativePlayback).toBe(true);
  });

  it('rejects a mismatched nested cleanup generation', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback!.start();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      const receipt = unload(next, 61);
      return {
        ...receipt,
        cleanup: { ...receipt.cleanup, generation: next + 1 },
      };
    });

    await expect(
      h.coordinator.stopForOwnership('mismatched nested cleanup'),
    ).resolves.toBe(false);
    expect(h.engine.outputHeldForNativePlayback).toBe(true);
  });

  it('recovers rejected stop delivery only through exact unload proof', async () => {
    const h = harness();
    const project = await h.load();
    await project.nativePlayback!.start();
    h.native.stop.mockRejectedValueOnce(new Error('lost stop delivery'));

    await expect(h.coordinator.stopForOwnership('interruption')).resolves.toBe(
      true,
    );
    expect(h.native.unload).toHaveBeenCalledWith(1);
    expect(h.engine.outputHeldForNativePlayback).toBe(false);
  });

  it('drops a stale legacy selection after awaited native retirement', async () => {
    const h = harness();
    await h.load();
    let stale = true;
    const proof = deferred<NativePlaybackUnloadResult>();
    h.native.unload.mockImplementationOnce(async next => {
      h.calls.push(`native.unload:${next}`);
      return proof.promise;
    });

    const oldLoad = h.load(legacyOnlyEntry(), () => stale);
    await until(() => h.calls.includes('native.unload:1'));
    stale = false;
    proof.resolve(unload(1, 93));

    await expect(oldLoad).rejects.toThrow(/superseded/);
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('drops a stale selection immediately after the preference await', async () => {
    const h = harness();
    let current = true;
    const preference = deferred<{ formatVersion: 1; enabled: boolean }>();
    h.preferenceLoad.mockImplementationOnce(async () => preference.promise);

    const loading = h.load(entry(), () => current);
    await until(() => h.preferenceLoad.mock.calls.length === 1);
    current = false;
    preference.resolve({ formatVersion: 1, enabled: true });

    await expect(loading).rejects.toThrow(/superseded/);
    expect(h.native.status).not.toHaveBeenCalled();
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('drops a stale selection immediately after the capability await', async () => {
    const h = harness();
    let current = true;
    const status = deferred<NativePlaybackCapability>();
    h.native.status.mockImplementationOnce(async () => status.promise);

    const loading = h.load(entry(), () => current);
    await until(() => h.native.status.mock.calls.length === 1);
    current = false;
    status.resolve(capability());

    await expect(loading).rejects.toThrow(/superseded/);
    expect(h.legacyLoad).not.toHaveBeenCalled();
    expect(
      (NativeModules.FolderAccess as Record<string, jest.Mock>).localFile,
    ).not.toHaveBeenCalled();
  });

  it('queues Train behind a native load already queued while legacy decode owns the fence', async () => {
    const h = harness();
    const legacyDecode = deferred<LoadedProject>();
    h.legacyLoad.mockImplementationOnce(async () => {
      h.calls.push('legacy.decode');
      return legacyDecode.promise;
    });

    const legacyLoading = h.load(legacyOnlyEntry());
    await until(() => h.calls.includes('legacy.decode'));
    const nativeLoading = h.load();
    await until(
      () =>
        (NativeModules.FolderAccess as Record<string, jest.Mock>).localFile.mock
          .calls.length >= 2,
    );
    await Promise.resolve();
    await Promise.resolve();
    let trainSettled = false;
    const train = h.coordinator
      .stopForOwnership('Train behind queued load')
      .then(safe => {
        trainSettled = true;
        return safe;
      });
    await Promise.resolve();
    expect(trainSettled).toBe(false);

    legacyDecode.resolve(h.legacyProject);
    await expect(legacyLoading).resolves.toBe(h.legacyProject);
    await expect(nativeLoading).resolves.toMatchObject({ nativePlayback: {} });
    await expect(train).resolves.toBe(true);
    expect(h.calls.indexOf('native.prepare:1')).toBeLessThan(
      h.calls.indexOf('native.unload:1'),
    );
  });

  it('delivers generation-bound pause, resume, seek, loop and reanchor commands', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    await handle.start();
    await handle.seek(2);
    await handle.setLoop(1, 1.5);
    await handle.clearLoop();
    await handle.reanchorTransport();

    expect(h.native.transport.mock.calls).toEqual([
      [1, { kind: 'pause' }],
      [1, { kind: 'resume' }],
      [1, { kind: 'seek', projectFrame: 96_000 }],
      [
        1,
        {
          kind: 'set-loop',
          startProjectFrame: 48_000,
          endProjectFrame: 72_000,
        },
      ],
      [1, { kind: 'clear-loop' }],
      [1, { kind: 'reanchor' }],
    ]);
    expect(h.legacyLoad).not.toHaveBeenCalled();
    await h.coordinator.stopForOwnership('transport test cleanup');
  });

  it.each(['invalid-generation', 'queue-full'] as const)(
    'keeps %s transport failures typed and on the native owner',
    async nativeCode => {
      const h = harness({ transportError: nativeCode });
      const project = await h.load();
      await project.nativePlayback!.start();

      await expect(project.nativePlayback!.pause()).rejects.toEqual(
        expect.objectContaining({
          name: 'NativePlaybackCommandError',
          code: 'NATIVE_PLAYBACK_COMMAND_FAILED',
          nativeCode,
          command: 'pause',
          generation: 1,
        }) as NativePlaybackCommandError,
      );
      expect(project.nativePlayback!.kind).toBe('ios-native');
      expect(h.legacyLoad).not.toHaveBeenCalled();
      expect(h.native.unload).not.toHaveBeenCalled();
      await h.coordinator.stopForOwnership('transport failure test cleanup');
    },
  );

  it('keeps a rejected scalar control visible without falsely terminating playback', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    h.native.setControl.mockResolvedValueOnce({
      ...result(1, 'running', false),
      error: 'queue-full',
      message: 'The native parameter queue is full.',
    });

    await expect(handle.setMasterGain(0.4)).rejects.toEqual(
      expect.objectContaining({
        name: 'NativePlaybackCommandError',
        nativeCode: 'queue-full',
        command: 'master-gain',
      }) as NativePlaybackCommandError,
    );
    expect(handle.snapshot()).toMatchObject({
      phase: 'playing',
      error: 'The native parameter queue is full.',
    });
    await handle.stop('control rejection cleanup');
  });

  it('logs a burst of accepted ramps as one line, not one per command', async () => {
    // A fader drag sends one ramp per update; the phone keeps 400 log lines,
    // and a field log was ~250 lines of `ramp queued` (2026-09-23).
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    await handle.start();
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp' && /ramp/.test(entry.line)) lines.push(entry.line);
    });
    try {
      for (let i = 0; i < 9; i++) await handle.setMasterGain(0.5 + i * 0.05);
      expect(lines).toEqual([]);
      // The burst closes after 1.5 s of quiet.
      await new Promise(resolve => setTimeout(resolve, 1_700));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        /^master-gain ramps queued · generation 1 · 9 accepted over (\d+ ms|[\d.]+ s) · slowest \d+ ms$/,
      );
    } finally {
      unsubscribe();
    }
    await handle.stop('ramp burst cleanup');
  });

  it('publishes truthful pre-roll time without inventing dots from a variable meter', async () => {
    const h = harness();
    const project = await h.load();
    project.doc.settings.beat = {
      beats: [0, 0.48, 1.03, 1.51, 2.02, 2.63, 3.11, 3.6],
      bpm: 117,
      beatsPerBar: 4,
      downbeat: 0,
      downbeats: [0, 4, 7],
      source: 'manual',
    };
    project.doc.settings.metronome = {
      click: false,
      countInBars: 1,
      volume: 0.7,
      accent: true,
    };
    const status = capability(1, 'running', 40_000);
    const session = status.session as unknown as Record<string, unknown>;
    session.transportState = 'pre-roll';
    session.renderedProjectFrame = -2_000;
    session.audibleProjectFrame = -2_304;
    session.preRollFrames = 4_800;
    session.remainingPreRollFrames = 2_000;
    session.cueEventsCompleted = 1;
    session.nextCueEventIndex = 1;
    session.lanes = [{
      ...status.session.lanes[0],
      cursorFrames: 88_000,
    }, status.session.lanes[1]];
    h.native.status.mockResolvedValue(status);

    await h.coordinator.pollHandle(project.nativePlayback as never);
    const snapshot = project.nativePlayback!.snapshot();
    expect(snapshot).toMatchObject({
      phase: 'playing',
      positionSec: -2_304 / 48_000,
      renderedPositionSec: -2_000 / 48_000,
      displayLatencySec: 304 / 48_000,
      countInStatus: { kind: 'time', remainingSeconds: 2_304 / 48_000 },
    });
    expect(snapshot.countInStatus).not.toHaveProperty('total');
    expect(snapshot.countInStatus).not.toHaveProperty('done');
    expect(snapshot.countInStatus).not.toHaveProperty('perBar');
    const display = playbackCountInDisplay(snapshot.countInStatus!);
    expect(display.beatDots).toBe(false);
    expect(display.text).not.toMatch(/[●○]/);
  });
});

describe('iOS Phase 4B structural cue rebuild', () => {
  const beat: NonNullable<ProjectDoc['settings']['beat']> = {
    beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
    bpm: 120,
    beatsPerBar: 4,
    downbeat: 0,
    downbeats: [0, 4],
    source: 'manual',
  };
  const initialMetronome = {
    click: true,
    countInBars: 1,
    volume: 0.5,
    accent: true,
  } as const;

  it('passes persisted beat/metronome intent to the actual first prepare', async () => {
    const h = harness();
    await h.load(entry({ beat, metronome: initialMetronome }));

    expect(h.prepareRequests).toHaveLength(1);
    expect(h.prepareRequests[0]).toMatchObject({
      playback: {
        version: 2,
        transport: { entrySeconds: 0, playbackRate: 1 },
        cues: {
          click: true,
          countInBars: 1,
          volume: 0.5,
          accent: true,
          beatGrid: {
            beats: beat.beats,
            beatsPerBar: 4,
            downbeat: 0,
            downbeats: [0, 4],
          },
        },
      },
    });
    expect(h.prepareRequests[0]).not.toHaveProperty('durationSeconds');
    expect(h.prepareRequests[0]).not.toHaveProperty('events');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('passes a gridless count-in-only plan without JS click events', async () => {
    const h = harness();
    await h.load(
      entry({
        metronome: {
          click: false,
          countInBars: 2,
          volume: 0.25,
          accent: false,
        },
      }),
    );

    expect(h.prepareRequests[0]).toMatchObject({
      playback: {
        transport: { entrySeconds: 0, playbackRate: 1 },
        cues: {
          click: false,
          countInBars: 2,
          volume: 0.25,
          accent: false,
        },
      },
    });
    expect(
      (h.prepareRequests[0].playback as { cues: Record<string, unknown> }).cues,
    ).not.toHaveProperty('beatGrid');
    expect(h.native.previewClick).toBeDefined();
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('rebuilds from the trustworthy signed project frame and preserves play, loop and controls', async () => {
    const h = harness();
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = capability(1, 'running', 72_000);
    const session = old.session as unknown as Record<string, unknown>;
    session.transportState = 'playing';
    session.transportTelemetryQuality = 'lastGood';
    session.renderedProjectFrame = 72_000;
    session.audibleProjectFrame = 71_696;
    session.loopEnabled = true;
    session.loopStartFrame = 48_000;
    session.loopEndFrame = 96_000;
    session.masterGain = 0.8;
    session.lanes = [
      { ...old.session.lanes[0], gain: 0.4, muted: true, solo: false },
      { ...old.session.lanes[1], gain: 0.75, muted: false, solo: true },
    ];
    const resumed = capability(2, 'running', 72_000);
    const resumedSession = resumed.session as unknown as Record<string, unknown>;
    resumedSession.loopEnabled = true;
    resumedSession.loopStartFrame = 48_000;
    resumedSession.loopEndFrame = 96_000;
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(resumed);

    await rebuildIosNativePlaybackCues(handle, beat, {
      click: true,
      countInBars: 2,
      volume: 0.3,
      accent: false,
    });

    expect(h.prepareRequests).toHaveLength(2);
    // A PARKING unload issues no lease — the session is still holding this
    // song's decoded lanes, so it has not proved itself empty and legacy must
    // not be let back in. The adopting prepare passes 0, which is what the
    // core's own retention test does, and prepareRequest OMITS the key at 0
    // rather than sending it: absence is the assertion, not a zero.
    expect(h.prepareRequests[1]).not.toHaveProperty('handoffLease');
    expect(h.prepareRequests[1]).toMatchObject({
      preparedStartProjectFrame: 72_000,
      initialTransport: {
        state: 'playing',
        loop: { startProjectFrame: 48_000, endProjectFrame: 96_000 },
      },
      masterGain: 0.8,
      lanes: [
        expect.objectContaining({ id: 'vocals', gain: 0.4, muted: true }),
        expect.objectContaining({ id: 'drums', gain: 0.75, solo: true }),
      ],
      playback: {
        transport: { entrySeconds: 0, playbackRate: 1 },
        cues: {
          click: true,
          countInBars: 2,
          volume: 0.3,
          accent: false,
          beatGrid: expect.objectContaining({ beats: beat.beats }),
        },
      },
    });
    // The three legacy transitions are GONE from a rebuild, and their absence
    // is the point rather than an omission: releasing outright handed the
    // output back to legacy and took it away again on the next line, three
    // times per cue change, for a graph that was never going to be legacy's.
    expect(h.calls.slice(-6)).toEqual([
      'native.stop:1',
      'native.unloadRetainingLanes:1',
      'native.prepare:2',
      'native.configure:2',
      'native.open:2',
      'native.start:2',
    ]);
    expect(h.calls).not.toContain('legacy.allow');
    expect(h.calls).not.toContain('native.unload:1');
    expect(h.native.transport).not.toHaveBeenCalled();
    expect(handle.snapshot()).toMatchObject({
      phase: 'playing',
      generation: 2,
      regionState: { start: 1, end: 2, loop: true },
    });
    expect(h.legacyLoad).not.toHaveBeenCalled();
    await handle.stop('structural rebuild test complete');
  });

  /* Decoded-lane retention across a rebuild.
   *
   * Re-decoding six lanes IS the cost of a structural rebuild: measured on an
   * emulator with a 122 s song, 2.96 s of a 3.2 s rebuild, against 206 ms for
   * the release itself. The core has parked and adopted lanes since Phase 4B
   * and both phone bridges expose the call; nothing in JS asked for it, so
   * every cue, pitch/tempo and training change paid the decode again.
   *
   * These pin the three things that can go wrong in a way no timing does. */
  const rebuildOnce = async (h: ReturnType<typeof harness>) => {
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = capability(1, 'running', 48_000);
    const session = old.session as unknown as Record<string, unknown>;
    session.transportState = 'playing';
    session.transportTelemetryQuality = 'lastGood';
    session.renderedProjectFrame = 48_000;
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 48_000));
    return { handle, rebuild: () =>
      rebuildIosNativePlaybackCues(handle, beat, {
        ...initialMetronome,
        volume: 0.42,
      }) };
  };

  it('parks the decoded lanes across a cue rebuild instead of decoding again', async () => {
    const h = harness();
    const { handle, rebuild } = await rebuildOnce(h);
    await rebuild();
    expect(h.native.unloadRetainingLanes).toHaveBeenCalledWith(1);
    expect(h.native.unload).not.toHaveBeenCalledWith(1);
    expect(h.prepareRequests).toHaveLength(2);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('lane retention test complete');
  });

  it('still rebuilds against a native build whose bridge cannot park', async () => {
    // Metro serves this JS to whatever binary is installed. An app built
    // before the bridge gained the method must decode as before, not fail.
    const h = harness({ noLaneRetention: true });
    const { handle, rebuild } = await rebuildOnce(h);
    await rebuild();
    expect(h.native).not.toHaveProperty('unloadRetainingLanes');
    expect(h.native.unload).toHaveBeenCalledWith(1);
    expect(h.prepareRequests).toHaveLength(2);
    // The ordinary release still hands its lease to the adopting prepare.
    expect(h.prepareRequests[1]).toHaveProperty('handoffLease');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('lane retention fallback test complete');
  });

  it('frees the parked lanes when no prepare is ever delivered', async () => {
    /* The park's failure mode is not a slow rebuild, it is ~140 MB of decoded
       PCM held with no graph, on a phone that is killed for holding it. There
       are several exits between the park and the delivered prepare — an
       unproved park, a cancelled or superseded prepare, no output to choose
       during a route change, any throw in between — and prepareHandle returns
       from some of them BEFORE claiming a generation, so the core never sees
       a command and its own RAII release never runs.

       Here prepare finds no output at all, which is what Android publishes
       mid-route-change. Nothing may be left parked afterwards. */
    const h = harness();
    const { handle, rebuild } = await rebuildOnce(h);
    const outputless = capability(1, 'unloaded');
    (outputless as unknown as Record<string, unknown>).outputs = [];
    h.native.status.mockReset();
    const old = capability(1, 'running', 48_000);
    const session = old.session as unknown as Record<string, unknown>;
    session.transportState = 'playing';
    session.transportTelemetryQuality = 'lastGood';
    session.renderedProjectFrame = 48_000;
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValue(outputless);

    await expect(rebuild()).rejects.toMatchObject({
      name: 'NativePlaybackCommandError',
      command: 'rebuild-cues',
    });
    expect(h.native.unloadRetainingLanes).toHaveBeenCalledWith(1);
    expect(h.prepareRequests).toHaveLength(1);
    // The whole point: the abandoned park was handed back.
    expect(h.native.unload).toHaveBeenCalledWith(1);
    /* And its receipt was CONSUMED. Releasing a park makes the session
       locally empty, so the core mints a fallback lease and flips the
       process-global coordinator to FallbackLeased; dropping that token
       leaves every later prepare sending lease 0 into the FallbackLeased arm,
       refused ResourceExhausted — "graph build refused" for this song and
       every song after it. */
    expect(h.calls).toContain('legacy.allow');

    /* legacy.allow alone only says the gate reopened. The half that wedges is
       the TOKEN surviving in this.fallbackLease, so close the loop: the next
       prepare must actually carry it. Without this, dropping the assignment
       and keeping the engine call passes. */
    // mockReset destroys the harness's live implementation and there is no way
    // to restore it from here, so the follow-on statuses are spelled out: the
    // first is read before the generation is claimed, the rest after, and they
    // have to AGREE with it or prepareHandle exits on inconsistent session
    // status and the start proves nothing about consumption.
    h.native.status.mockReset();
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValue(capability(2, 'prepared'));
    const restarted = await handle.start();
    // 'started' exactly, not merely "not failed": the outcome has a third arm,
    // 'fallback', which means native gave up and handed back a decoded legacy
    // project — a pass this test must not accept, since the whole question is
    // whether NATIVE could prepare again after the abandoned park.
    expect(restarted.kind).toBe('started');
    expect(h.prepareRequests).toHaveLength(2);
    // The exact token, not merely a nonzero one: one unload ran before this
    // prepare and the harness mints from 40, so 41 pins the provenance to that
    // receipt rather than to any lease that happened to be lying around.
    expect(h.prepareRequests[1]).toMatchObject({ handoffLease: 41 });
    // And the observable end state, the way the sibling rebuild tests close.
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    // A start that gets this far starts the real telemetry poll.
    await handle.stop('abandoned park lease test complete');
  });

  it('refuses a park that still retains more than the lanes it parked', async () => {
    // retainedBytes above parkedLaneBytes is an arena or a graph that did not
    // go away. Accepting it would let a rebuild prepare a second graph on top
    // of a live one, which is the failure the release proof exists to stop —
    // so the weaker park proof must still be a proof.
    const h = harness({ parkedLaneBytes: 140_000_000, retainedOnPark: 145_000_000 });
    const { handle, rebuild } = await rebuildOnce(h);
    await expect(rebuild()).rejects.toMatchObject({
      name: 'NativePlaybackCommandError',
      command: 'rebuild-cues',
    });
    expect(h.prepareRequests).toHaveLength(1);
    // The other exit the park's single owner covers: the park landed, its
    // proof did not, and nothing prepares afterwards.
    expect(h.native.unload).toHaveBeenCalledWith(1);
    // 'error', not 'stopped': an unprovable teardown is handle.fail(), the
    // same hard state a release that cannot prove itself produces. A rebuild
    // that cannot say where the old graph went must not leave a handle that
    // looks merely paused.
    expect(handle.snapshot()).toMatchObject({ phase: 'error' });
  });

  it('restores pause after rebuild without replaying count-in', async () => {
    const h = harness();
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = capability(1, 'running', 24_000);
    const session = old.session as unknown as Record<string, unknown>;
    session.transportState = 'paused';
    session.transportTelemetryQuality = 'current';
    session.renderedProjectFrame = 24_000;
    session.audibleProjectFrame = 23_696;
    const resumed = capability(2, 'running', 24_000);
    (resumed.session as unknown as Record<string, unknown>).transportState =
      'paused';
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(resumed);

    await rebuildIosNativePlaybackCues(handle, beat, {
      ...initialMetronome,
      volume: 0.25,
    });

    expect(h.prepareRequests[1]).toMatchObject({
      preparedStartProjectFrame: 24_000,
      initialTransport: { state: 'paused' },
      playback: { transport: { entrySeconds: 0 } },
    });
    expect(h.calls.at(-1)).toBe('native.start:2');
    expect(h.native.transport).not.toHaveBeenCalled();
    expect(handle.snapshot().phase).toBe('paused');
    expect(h.legacyLoad).not.toHaveBeenCalled();
    await handle.stop('paused rebuild test complete');
  });

  /* The seam. A core that can replace a generation on its running stream
     (capability bit `playbackSwap`) turns every structural change — cue,
     training, pitch/tempo — from stop / unload / prepare / open / start into
     ONE prepare, with the song never interrupted: the render thread lands the
     replacement at a block boundary. The telemetry keeps naming the old
     generation until then, and the handle has to accept that. */
  const swapCapability = (
    generationValue: number,
    stateValue: string,
    cursor: number,
    patch: Record<string, unknown> = {},
  ) => {
    const value = capability(generationValue, stateValue, cursor);
    Object.assign(value.session as unknown as Record<string, unknown>, patch);
    return { ...value, playbackSwap: true };
  };

  it('lands a cue change as a seam on the running stream, one prepare and no gap', async () => {
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const phases: string[] = [];
    const unsubscribe = handle.subscribe(() => phases.push(handle.snapshot().phase));
    const old = swapCapability(1, 'running', 48_000, {
      transportState: 'playing',
      renderedProjectFrame: 48_000,
    });
    // Armed, not landed: the replacement is generation 2, the transport
    // still says 1.
    const armed = swapCapability(2, 'running', 48_000, {
      transportState: 'playing',
      transportGeneration: 1,
      swapPendingGeneration: 1,
      renderedProjectFrame: 48_000,
    });
    h.native.status.mockResolvedValueOnce(old).mockResolvedValueOnce(armed);
    const before = h.calls.length;

    await rebuildIosNativePlaybackCues(handle, beat, {
      ...initialMetronome,
      volume: 0.42,
    });

    // The six calls are gone; what is left is the one prepare that names
    // the generation it replaces, at the frame the song is at, playing.
    expect(h.calls.slice(before)).toEqual(['native.prepare:2']);
    expect(h.prepareRequests[1]).toMatchObject({
      swapFromGeneration: 1,
      preparedStartProjectFrame: 48_000,
      initialTransport: { state: 'playing' },
    });
    expect(h.prepareRequests[1]).not.toHaveProperty('handoffLease');
    expect(h.native.stop).not.toHaveBeenCalled();
    expect(h.native).toHaveProperty('unloadRetainingLanes');
    expect(h.native.unloadRetainingLanes).not.toHaveBeenCalled();
    expect(h.native.unload).not.toHaveBeenCalled();
    expect(h.native.openOutput).toHaveBeenCalledTimes(1);
    expect(h.native.start).toHaveBeenCalledTimes(1);
    // Never a moment that was not 'playing'.
    expect(phases.filter(phase => phase !== 'playing')).toEqual([]);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    expect(handle.swapsInPlace()).toBe(true);

    // The poll during the armed window: the transport names the outgoing
    // generation, and that is not a mismatch to fail on. (publishTelemetry
    // is the real handle's, behind the narrow product interface.)
    const telemetry = (session: unknown): void =>
      (handle as unknown as { publishTelemetry: (value: unknown) => void })
        .publishTelemetry(session);
    telemetry(armed.session);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2, error: null });
    // The seam landed: the replacement's number, the same song a few frames on.
    const landed = swapCapability(2, 'running', 48_400, {
      transportState: 'playing',
      swapLandings: 1,
      renderedProjectFrame: 48_400,
    });
    telemetry(landed.session);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2, error: null });
    // A generation that is neither is still a mismatch.
    const stranger = swapCapability(2, 'running', 48_400, { transportGeneration: 9 });
    telemetry(stranger.session);
    expect(handle.snapshot().phase).toBe('error');
    unsubscribe();
    await handle.stop('seam test complete');
  });

  it('tells the screen about a swap once, not once per step', async () => {
    // Claim, adoption, phase, telemetry: four notifications for one change
    // the singer sees as one, each a full re-render of the player — under
    // the inspector's owner-stack capture, the 445 ms the first seek after a
    // metronome touch read back late on the simulator.
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = swapCapability(1, 'running', 48_000, {
      transportState: 'playing',
      renderedProjectFrame: 48_000,
    });
    const landed = swapCapability(2, 'running', 48_400, {
      transportState: 'playing',
      swapLandings: 1,
      renderedProjectFrame: 48_400,
    });
    h.native.status.mockResolvedValueOnce(old).mockResolvedValueOnce(landed);
    let notifications = 0;
    const unsubscribe = handle.subscribe(() => notifications++);
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    expect(notifications).toBe(1);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    unsubscribe();
    await handle.stop('single notification test complete');
  });

  it('a telemetry read that changed nothing visible does not notify', async () => {
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    const paused = swapCapability(1, 'running', 24_000, {
      transportState: 'paused',
      renderedProjectFrame: 24_000,
    }).session;
    const telemetry = (session: unknown): void =>
      (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(session);
    telemetry(paused);
    let notifications = 0;
    const unsubscribe = handle.subscribe(() => notifications++);
    // The idle poll reads the same paused transport again: the timestamp
    // moves, nothing the screen shows does.
    telemetry(paused);
    telemetry(paused);
    expect(notifications).toBe(0);
    expect(handle.snapshot().telemetryAtMs).toBeGreaterThan(0);
    // It moves: one notification.
    telemetry(swapCapability(1, 'running', 30_000, { transportState: 'paused', renderedProjectFrame: 30_000 }).session);
    expect(notifications).toBe(1);
    unsubscribe();
    await handle.stop('unchanged telemetry test complete');
  });

  it('under the clock, a seam is prepared from the clock and the last poll with no read before it', async () => {
    // The pre-read was the last measurable share of a metronome save on
    // the simulator; with the clock the frame comes off it and the loop,
    // host state and rate off the poll's last read. The ONE read left is
    // the arm read after the prepare.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    // The clock is ahead of the poll: the prepare must name ITS frame.
    h.setPositionNow({
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 52_000,
      continuousFrame: 52_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    const armed = swapCapability(2, 'running', 52_000, {
      transportState: 'playing',
      transportGeneration: 1,
      swapPendingGeneration: 1,
      renderedProjectFrame: 52_000,
    });
    h.native.status.mockResolvedValueOnce(armed);
    const before = h.calls.length;
    const reads = h.native.session.mock.calls.length;

    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });

    expect(h.calls.slice(before)).toEqual(['native.prepare:2']);
    expect(h.prepareRequests[1]).toMatchObject({
      swapFromGeneration: 1,
      preparedStartProjectFrame: 52_000,
      initialTransport: { state: 'playing' },
    });
    expect(h.native.session.mock.calls.length - reads).toBe(1);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('clock seam test complete');
  });

  it('a clock-built seam carries the controls accepted since the last poll', async () => {
    // The core takes lane gains, the master gain and the loop from the
    // prepare request and does not carry them across a seam; a poll is a
    // second old, and a fader or an A-B set inside that second must not be
    // undone by the seam that follows it.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    await handle.setLaneControl('vocals', 0.35, true, false);
    await handle.setMasterGain(0.55);
    await handle.setLoop(0.25, 1.25);
    h.setPositionNow({
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 52_000,
      continuousFrame: 52_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    h.native.status.mockResolvedValueOnce(
      swapCapability(2, 'running', 52_000, {
        transportState: 'playing',
        transportGeneration: 1,
        swapPendingGeneration: 1,
        renderedProjectFrame: 52_000,
      }),
    );
    const before = h.calls.length;
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    expect(h.calls.slice(before)).toEqual(['native.prepare:2']);
    expect(h.prepareRequests[1]).toMatchObject({
      swapFromGeneration: 1,
      masterGain: 0.55,
      lanes: expect.arrayContaining([
        expect.objectContaining({ id: 'vocals', gain: 0.35, muted: true, solo: false }),
      ]),
      initialTransport: {
        state: 'playing',
        loop: { startProjectFrame: 12_000, endProjectFrame: 60_000 },
      },
    });
    await handle.stop('clock seam controls test complete');
  });

  it('a clock-built seam the core refuses reads the session before the six-call rebuild', async () => {
    // The rebuild stops the song on the transport's position; a position
    // remembered from the clock a moment ago is not the one to stop on.
    const h = harness({ swapCapable: true, syncClock: true, refuseSwap: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    h.setPositionNow({
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 52_000,
      continuousFrame: 52_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    // Three different frames — poll 48 000, clock 52 000, re-read 60 000 —
    // so the frame the fallback prepares at says which one it was built on.
    h.native.status
      .mockResolvedValueOnce(swapCapability(1, 'running', 60_000, { transportState: 'playing', renderedProjectFrame: 60_000 }))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(3, 'prepared'))
      .mockResolvedValueOnce(capability(3, 'running', 60_000));
    const before = h.calls.length;
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    expect(h.calls.slice(before)).toEqual([
      'native.prepare:2',
      'native.unload:2',
      'native.stop:1',
      'native.unloadRetainingLanes:1',
      'native.prepare:3',
      'native.configure:3',
      'native.open:3',
      'native.start:3',
    ]);
    expect(h.prepareRequests[1]).toMatchObject({ swapFromGeneration: 1, preparedStartProjectFrame: 52_000 });
    expect(h.prepareRequests[2]).not.toHaveProperty('swapFromGeneration');
    expect(h.prepareRequests[2]).toMatchObject({ preparedStartProjectFrame: 60_000 });
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 3 });
    await handle.stop('refused clock seam test complete');
  });

  it('under the clock, a poll that only moved the position does not notify', async () => {
    // The screen reads the position from the clock every frame; the poll's
    // renderedPositionSec is nobody's display. Without the clock it is the
    // display, and a move must notify.
    for (const syncClock of [true, false]) {
      const h = harness({ swapCapable: true, syncClock });
      const project = await h.load(entry({ beat, metronome: initialMetronome }));
      const handle = project.nativePlayback!;
      await handle.start();
      const telemetry = (session: unknown): void =>
        (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(session);
      telemetry(swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session);
      let notifications = 0;
      const unsubscribe = handle.subscribe(() => notifications++);
      telemetry(swapCapability(1, 'running', 96_000, { transportState: 'playing', renderedProjectFrame: 96_000 }).session);
      expect(notifications).toBe(syncClock ? 0 : 1);
      // A change the screen shows notifies either way.
      telemetry(swapCapability(1, 'running', 96_000, { transportState: 'paused', renderedProjectFrame: 96_000 }).session);
      expect(notifications).toBe(syncClock ? 1 : 2);
      unsubscribe();
      await handle.stop('position-only publish test complete');
    }
  });

  it('under the clock, a seek while playing does not tell the screen — it reads the clock', async () => {
    // A playing screen reads the position off the clock every frame; the
    // notification is a full re-render on top, and under the inspector it
    // was the 391 ms first seek. Paused, the screen is told (next test).
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    h.setPositionNow({
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 48_000,
      continuousFrame: 48_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    let notifications = 0;
    const unsubscribe = handle.subscribe(() => notifications++);
    await handle.seek(10);
    expect(notifications).toBe(0);
    // The snapshot still adopted the target for whoever reads it.
    expect(handle.snapshot().positionSec).toBeCloseTo(10, 3);
    unsubscribe();
    await handle.stop('playing seek notification test complete');
  });

  it('a seek issued against the outgoing generation keeps its clock overlay through the claim', async () => {
    // The wrapper hands a scrub straight to the handle while a seam is in
    // flight; the rebuild then claims the new generation. The intent named
    // the outgoing one, and dropping it there read as target, pull-back,
    // jump. The core's seek count crosses the seam, so the intent does too.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    const live = {
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 48_000,
      continuousFrame: 48_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    };
    h.setPositionNow(live);
    // Inside the harness's two-second song: the clock clamps to its end.
    await handle.seek(1.5);
    // The receipt has not moved: the clock reads the target.
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    const claimable = handle as unknown as {
      output: unknown;
      beginSwapPrepare: (generation: number, output: unknown, outgoing: number) => void;
      abandonSwapPrepare: () => void;
    };
    claimable.beginSwapPrepare(2, claimable.output, 1);
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    claimable.abandonSwapPrepare();
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    // The receipt moves: the clock reads the core again.
    h.setPositionNow({ ...live, renderedProjectFrame: 72_000, seekCount: 1 });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    await handle.stop('intent across claim test complete');
  });

  it('a seek before Play is remembered, shown, and Play prepares there on the parked lanes', async () => {
    // The core refuses a seek on a transport that is not running, and the
    // refusal is non-retryable: a scrub before Play put the handle in
    // 'error' silently and Play was dead after it (Smoke On The Water,
    // build 49). Legacy plays from the scrubbed spot; so does this.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    expect(handle.snapshot().phase).toBe('prepared');
    let notifications = 0;
    const unsubscribe = handle.subscribe(() => notifications++);
    // What the singer set before Play must survive the re-prepare: the
    // master gain zeroed before Play came back at full volume at Play once.
    await handle.setMasterGain(0.25);
    await handle.setLaneControl('vocals', 0.4, true, false);
    const before = h.calls.length;
    await handle.seek(1.5);
    // Nothing went to the core; the song is still prepared, not errored.
    expect(h.calls.slice(before)).toEqual([]);
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', error: null });
    expect(handle.snapshot().positionSec).toBeCloseTo(1.5, 3);
    expect(notifications).toBe(1);
    // The bar reads the remembered spot, whatever the prepared frame says.
    h.setPositionNow({
      generation: 1,
      transportState: 'stopped',
      renderedProjectFrame: 0,
      continuousFrame: 0,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    unsubscribe();
    h.setPositionNow(null);
    // The park proves its release by reading the core; then the new
    // generation's prepare and start.
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    const mark = h.calls.length;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    // The live prepared graph parked its lanes, the new prepare names the
    // remembered frame, and the song starts there.
    expect(h.calls.slice(mark)).toEqual([
      'native.unloadRetainingLanes:1',
      'native.prepare:2',
      'legacy.unload',
      'legacy.suspend',
      'native.configure:2',
      'native.open:2',
      'native.start:2',
    ]);
    // The harness's metronome counts in, so Play takes the ordinary start
    // with the remembered position as the count-in's anchor (the frame-flat
    // start is the countInBars 0 case, tested below).
    expect(h.prepareRequests[1]).toMatchObject({
      playback: { transport: { entrySeconds: 0, countInAnchorSeconds: 1.5 } },
      masterGain: 0.25,
      lanes: expect.arrayContaining([
        expect.objectContaining({ id: 'vocals', gain: 0.4, muted: true, solo: false }),
      ]),
    });
    expect(h.prepareRequests[1]).not.toHaveProperty('preparedStartProjectFrame');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('seek before play test complete');
  });

  it('a cue change between a pre-Play seek and Play rebuilds at the remembered spot; Play prepares there again', async () => {
    // The rebuild prepares where the bar says, so the two agree; what was
    // remembered before Play stays remembered and Play carries it in its
    // own prepare — one owner, one more ~30 ms prepare on parked lanes.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    // The pre-read of the prepared song, then the new generation prepared
    // at the remembered frame (the core reports the frame it prepared at).
    h.native.status
      .mockResolvedValueOnce(capability(1, 'prepared', 0, 'ios'))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared', 72_000));
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', generation: 2 });
    // The listener-facing position is the rendered one less the display
    // latency: near 1.5, nowhere near the entry.
    expect(handle.snapshot().positionSec).toBeCloseTo(1.5, 1);
    h.native.status
      .mockResolvedValueOnce(capability(2, 'unloaded'))
      .mockResolvedValueOnce(capability(3, 'prepared', 72_000))
      .mockResolvedValueOnce(capability(3, 'running', 72_000));
    const mark = h.calls.length;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.calls.slice(mark)).toEqual([
      'native.unloadRetainingLanes:2',
      'native.prepare:3',
      'legacy.unload',
      'legacy.suspend',
      'native.configure:3',
      'native.open:3',
      'native.start:3',
    ]);
    expect(h.prepareRequests[2]).toMatchObject({
      playback: { transport: { countInAnchorSeconds: 1.5 } },
    });
    expect(h.prepareRequests[2]).not.toHaveProperty('preparedStartProjectFrame');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 3 });
    await handle.stop('rebuild between seek and play test complete');
  });

  it('an A-B loop set before Play is remembered, shown, and prepared into the graph Play makes', async () => {
    // setLoop meets the same refusal a seek does before Play (the core sets
    // a loop only on a running transport), and errored the handle the same
    // way. The loop is a prepare parameter, so Play carries it.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    const before = h.calls.length;
    await handle.setLoop(0.5, 1.5);
    expect(h.calls.slice(before)).toEqual([]);
    expect(handle.snapshot()).toMatchObject({
      phase: 'prepared',
      error: null,
      regionState: { start: 0.5, end: 1.5, loop: true },
    });
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 24_000));
    const mark = h.calls.length;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.calls.slice(mark)).toEqual([
      'native.unloadRetainingLanes:1',
      'native.prepare:2',
      'legacy.unload',
      'legacy.suspend',
      'native.configure:2',
      'native.open:2',
      'native.start:2',
    ]);
    expect(h.prepareRequests[1]).toMatchObject({
      initialTransport: { state: 'playing', loop: { startProjectFrame: 24_000, endProjectFrame: 72_000 } },
    });
    expect(h.prepareRequests[1]).not.toHaveProperty('preparedStartProjectFrame');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    await handle.stop('loop before play test complete');
  });

  it('a loop cleared again before Play leaves Play a plain start', async () => {
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.setLoop(0.5, 1.5);
    await handle.clearLoop();
    expect(handle.snapshot()).toMatchObject({ phase: 'prepared', regionState: null });
    h.native.status.mockResolvedValueOnce(capability(1, 'running', 0));
    const mark = h.calls.length;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.calls.slice(mark)).toEqual([
      'legacy.unload',
      'legacy.suspend',
      'native.configure:1',
      'native.open:1',
      'native.start:1',
    ]);
    await handle.stop('loop cleared before play test complete');
  });

  it('a cue change after a pre-Play seek and loop keeps the loop remembered and shown; Play prepares with both', async () => {
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    await handle.setLoop(1, 2);
    h.native.status
      .mockResolvedValueOnce(capability(1, 'prepared', 0, 'ios'))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared', 72_000));
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    // The rebuilt graph sits at the remembered frame and carries NO loop: a
    // loop baked in here was one the screen no longer showed.
    expect(h.prepareRequests[1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    expect(h.prepareRequests[1]).not.toHaveProperty('initialTransport');
    expect(handle.snapshot()).toMatchObject({
      phase: 'prepared',
      generation: 2,
      regionState: { start: 1, end: 2, loop: true },
    });
    // Un-armed before Play: Play is a plain start of the rebuilt graph.
    await handle.clearLoop();
    expect(handle.snapshot().regionState).toBeNull();
    // Armed again: Play carries frame and loop in its own prepare.
    await handle.setLoop(1, 2);
    h.native.status
      .mockResolvedValueOnce(capability(2, 'unloaded'))
      .mockResolvedValueOnce(capability(3, 'prepared', 72_000))
      .mockResolvedValueOnce(capability(3, 'running', 72_000));
    const mark = h.calls.length;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.calls.slice(mark)).toEqual([
      'native.unloadRetainingLanes:2',
      'native.prepare:3',
      'legacy.unload',
      'legacy.suspend',
      'native.configure:3',
      'native.open:3',
      'native.start:3',
    ]);
    expect(h.prepareRequests[2]).toMatchObject({
      playback: { transport: { countInAnchorSeconds: 1.5 } },
      initialTransport: { state: 'playing', loop: { startProjectFrame: 48_000, endProjectFrame: 96_000 } },
    });
    expect(h.prepareRequests[2]).not.toHaveProperty('preparedStartProjectFrame');
    await handle.stop('rebuild after seek and loop test complete');
  });

  it('training taking the output from a never-started song keeps its pre-Play seek and loop', async () => {
    // The ownership stop remembers a started song's playhead in a recovery
    // snapshot; on a never-started song that snapshot named the frame a cue
    // rebuild had prepared at and no loop, and shadowed what the singer set.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    await handle.setLoop(1, 2);
    h.native.status
      .mockResolvedValueOnce(capability(1, 'prepared', 0, 'ios'))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared', 72_000));
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    // The core now reports the rebuilt graph at 72 000 — what the snapshot
    // would have captured.
    h.native.status.mockResolvedValueOnce(capability(2, 'prepared', 72_000));
    await expect(h.coordinator.stopForOwnership('training')).resolves.toBe(true);
    expect(handle.snapshot()).toMatchObject({
      phase: 'stopped',
      regionState: { start: 1, end: 2, loop: true },
    });
    // Still before Play: a new scrub is remembered and shown.
    await handle.seek(3);
    expect(handle.snapshot().positionSec).toBeCloseTo(3, 3);
    h.native.status
      .mockResolvedValueOnce(capability(3, 'prepared', 144_000))
      .mockResolvedValueOnce(capability(3, 'running', 144_000));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    // Play prepared where the bar said, with the loop — not the snapshot's frame.
    expect(h.prepareRequests[2]).toMatchObject({
      playback: { transport: { countInAnchorSeconds: 3 } },
      initialTransport: { state: 'playing', loop: { startProjectFrame: 48_000, endProjectFrame: 96_000 } },
    });
    expect(h.prepareRequests[2]).not.toHaveProperty('preparedStartProjectFrame');
    await handle.stop('training handoff before play test complete');
  });

  it('Play after a pre-Play seek counts in from there when the count-in is on, and starts flat when it is off', async () => {
    // Legacy counts in on every Play from wherever the singer is. Native
    // names the remembered position as the count-in ANCHOR and takes the
    // ordinary start (pre-roll, then the landing); with the count-in off it
    // is a structural start at the frame, as before.
    for (const countInBars of [1, 0]) {
      const h = harness({ swapCapable: true, syncClock: true });
      const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars } }));
      const handle = project.nativePlayback!;
      await handle.seek(1.5);
      h.native.status
        .mockResolvedValueOnce(capability(1, 'unloaded'))
        .mockResolvedValueOnce(capability(2, 'prepared'))
        .mockResolvedValueOnce(capability(2, 'running', 72_000));
      await expect(handle.start()).resolves.toEqual({ kind: 'started' });
      const request = h.prepareRequests[1] as {
        preparedStartProjectFrame?: number;
        playback: { transport: { countInAnchorSeconds?: number; entrySeconds: number } };
      };
      if (countInBars > 0) {
        expect(request.playback.transport.countInAnchorSeconds).toBeCloseTo(1.5, 6);
        expect(request.playback.transport.entrySeconds).toBe(0);
        expect(request).not.toHaveProperty('preparedStartProjectFrame');
      } else {
        expect(request.playback.transport).not.toHaveProperty('countInAnchorSeconds');
        expect(request.preparedStartProjectFrame).toBe(72_000);
      }
      await handle.stop('count-in anchor test complete');
    }
  });

  it('retires the position floor the moment the song is playing below it', async () => {
    // The floor says where this run began, so the highlight cannot dip into
    // the previous line while the ear catches up. A loop lap takes the
    // position back below it on purpose — and if the singer then turns A-B
    // OFF, the exemption ends while the floor is still a lap ahead, which
    // would clamp the highlight there for the rest of the region. So a frame
    // under the floor retires it, whatever moved the position.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat }));
    const handle = project.nativePlayback!;
    const generation = handle.snapshot().generation;
    h.native.status.mockImplementation(
      async () => capability(generation, 'running', 0, 'ios') as never,
    );
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await handle.seek(1.5);
    const at = (seconds: number) => {
      h.setPositionNow({
        generation,
        transportState: 'playing',
        renderedProjectFrame: Math.round(seconds * 48_000),
        continuousFrame: 48_000,
        remainingPreRollFrames: 0,
        seekCount: 1,
        ageMs: 0,
      });
      return handle.clock();
    };
    // The seek is where this run began, so it is the floor.
    expect(at(1.51).floorSec).toBeCloseTo(1.5, 5);
    // A lap wraps the position back to A. One read below the floor and the
    // floor is gone — no clamping once the loop is disarmed.
    expect(at(0.5).floorSec).toBeNull();
    expect(at(0.6).floorSec).toBeNull();

    // A resume begins a run too: legacy captures its start offset when it
    // pauses and clamps there on the way back, so Play after a pause floors
    // at the paused spot — the count-in flavour re-prepares and was already
    // covered, the plain one passes through no prepare and no seek.
    at(0.9);
    await handle.pause();
    ;(handle as unknown as { noteTransportCommand(c: { kind: 'resume' }): void }).noteTransportCommand({ kind: 'resume' });
    expect(at(0.91).floorSec).toBeCloseTo(0.9, 3);
    await handle.stop('floor retirement test complete');
  });

  it('a seam keeps the floor of the run it lands in — it is not a start', async () => {
    // A cue change on a running stream is a SEAM: the candidate takes the
    // clock over at a block boundary and the ear hears continuous audio, so
    // no run begins there. The prepare used to arm the floor at the seam's
    // frame anyway, and the corrected position (the render head less the
    // output latency) sits BELOW that frame for one latency — so the bar
    // jumped forward a latency and froze there for another. Measured on the
    // Android emulator turning training on: 179 ms at 157 ms of latency, the
    // player-session "training on → advancing again" red on both phones.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.seek(0.2);
    const at = (generation: number, seconds: number) => {
      h.setPositionNow({
        generation,
        transportState: 'playing',
        renderedProjectFrame: Math.round(seconds * 48_000),
        continuousFrame: 480_000,
        remainingPreRollFrames: 0,
        seekCount: 1,
        ageMs: 0,
      });
      return handle.clock();
    };
    // The seek began this run: that is the floor.
    expect(at(1, 1.49).floorSec).toBeCloseTo(0.2, 5);
    h.native.status
      .mockResolvedValueOnce(
        swapCapability(1, 'running', 71_520, { transportState: 'playing', renderedProjectFrame: 71_520 }),
      )
      .mockResolvedValueOnce(
        swapCapability(2, 'running', 71_520, {
          transportState: 'playing',
          transportGeneration: 1,
          swapPendingGeneration: 1,
          renderedProjectFrame: 71_520,
        }),
      );
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    // Prepared at the render head the clock last read — the seam's frame,
    // which is where the floor used to be moved to.
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({
      swapFromGeneration: 1,
      preparedStartProjectFrame: Math.round(1.49 * 48_000),
    });
    // Across the seam the run is the same run: still floored where it began,
    // never at the seam's own frame.
    expect(at(2, 1.51).floorSec).toBeCloseTo(0.2, 5);
    await handle.stop('seam floor test complete');
  });

  /** A song counting in to 1.5 s: started with the count-in on from a seek,
   *  its clock read once inside the pre-roll (which is what marks the
   *  count-in seen and sounding, as a frame on screen would). */
  const countingInToOnePointFive = async () => {
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    const swappable = (value: ReturnType<typeof capability>) => ({ ...value, playbackSwap: true });
    h.native.status
      .mockResolvedValueOnce(swappable(capability(1, 'unloaded')))
      .mockResolvedValueOnce(swappable(capability(2, 'prepared')))
      .mockResolvedValueOnce(swappable(capability(2, 'running', 72_000)));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    h.setPositionNow({
      generation: 2,
      transportState: 'pre-roll',
      renderedProjectFrame: -24_000,
      continuousFrame: 24_000,
      remainingPreRollFrames: 24_000,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    return { h, handle };
  };

  it('a cue or training change inside a mid-song count-in rebuilds anchored at the landing — never a seam to the top', async () => {
    // Measured on the Android emulator: training on, or the click, 400 ms
    // into a count-in landing at 40 s was accepted as a SEAM. The candidate
    // was prepared at max(0, pre-roll frame) = 0 with no anchor, so it had no
    // landing of its own: the adopted clock counted up to 0 and the song came
    // in at 0.04 s instead of 40, the bar dropping to 0 with it. The rebuild
    // it falls back on restarted at frame 0 as well. Inside a mid-song
    // count-in the change is a rebuild anchored at the landing — the count-in
    // starts over to the same spot, the desktop's rule.
    const { h, handle } = await countingInToOnePointFive();
    // What the rebuild reads once it has declined the seam: still counting.
    h.native.status.mockResolvedValueOnce(
      swapCapability(2, 'running', 0, { transportState: 'pre-roll', renderedProjectFrame: -24_000 }),
    );
    const before = h.prepareRequests.length;
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, countInBars: 1, volume: 0.42 });
    const requests = h.prepareRequests.slice(before);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.some(request => 'swapFromGeneration' in request)).toBe(false);
    const rebuilt = requests[requests.length - 1] as {
      preparedStartProjectFrame?: number;
      initialTransport?: { state: string };
      playback: { transport: { countInAnchorSeconds?: number } };
    };
    expect(rebuilt).not.toHaveProperty('preparedStartProjectFrame');
    expect(rebuilt.playback.transport.countInAnchorSeconds).toBeCloseTo(1.5, 6);
    expect(rebuilt.initialTransport).toMatchObject({ state: 'playing' });
    // Counting in again on the rebuilt generation, the bar holds at the same
    // landing.
    h.setPositionNow({
      generation: handle.snapshot().generation,
      transportState: 'pre-roll',
      renderedProjectFrame: -40_000,
      continuousFrame: 60_000,
      remainingPreRollFrames: 40_000,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    await handle.stop('count-in rebuild test complete');
  });

  it('a seam in the count-in tail keeps the dots up until the ear reaches the landing', async () => {
    // Landed, with the last clicks still sounding for a presentation latency.
    // A seam there is an ordinary seam (the song is past its landing), and it
    // used to wipe the handle's count-in state with the prepare: the landing
    // read 0 and the row was gone a latency early.
    const { h, handle } = await countingInToOnePointFive();
    const tail = (generation: number, frame: number) => {
      const telemetry = swapCapability(generation, 'running', frame, {
        transportState: 'playing',
        renderedProjectFrame: frame,
        presentationLatencyFrames: 7_680,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
        preRollFrames: 48_000,
      });
      (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(telemetry.session);
      h.setPositionNow({
        generation,
        transportState: 'playing',
        renderedProjectFrame: frame,
        continuousFrame: 48_000 + frame - 72_000,
        remainingPreRollFrames: 0,
        seekCount: 0,
        ageMs: 0,
      });
      return telemetry;
    };
    // 50 ms past the landing: the tail's row is up.
    const landed = tail(2, 74_400);
    expect(handle.clock().countIn).not.toBeNull();
    h.native.status
      .mockResolvedValueOnce(landed)
      .mockResolvedValueOnce(
        swapCapability(3, 'running', 74_400, {
          transportState: 'playing',
          transportGeneration: 2,
          swapPendingGeneration: 2,
          renderedProjectFrame: 74_400,
        }),
      );
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, countInBars: 1, volume: 0.42 });
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({ swapFromGeneration: 2 });
    // 100 ms past the landing, on the generation the seam put in: still
    // inside the 160 ms latency, so still the row.
    tail(3, 76_800);
    expect(handle.clock().countIn).not.toBeNull();
    await handle.stop('count-in tail seam test complete');
  });

  it('the count-in turned OFF inside a mid-song count-in starts the song flat at the landing, not at the top', async () => {
    // The change that removes the count-in has nothing to count in with: an
    // anchor on a plan with no count-in has no pre-roll, and the core starts
    // such a plan at 0. Where the singer asked to be is the landing — the
    // desktop's rule for the same touch.
    const { h, handle } = await countingInToOnePointFive();
    h.native.status.mockResolvedValueOnce(
      swapCapability(2, 'running', 0, { transportState: 'pre-roll', renderedProjectFrame: -24_000 }),
    );
    const before = h.prepareRequests.length;
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, countInBars: 0 });
    const requests = h.prepareRequests.slice(before);
    expect(requests.some(request => 'swapFromGeneration' in request)).toBe(false);
    const rebuilt = requests[requests.length - 1] as {
      preparedStartProjectFrame?: number;
      initialTransport?: { state: string };
      playback: { transport: Record<string, unknown> };
    };
    expect(rebuilt.preparedStartProjectFrame).toBe(72_000);
    expect(rebuilt.playback.transport).not.toHaveProperty('countInAnchorSeconds');
    expect(rebuilt.initialTransport).toMatchObject({ state: 'playing' });
    await handle.stop('count-in off rebuild test complete');
  });

  it.each([
    ['the count-in turned off', { countInBars: 0 }, null],
    // Only the bar lines move: the bar the landing sits in is three beats
    // long now, so the same one-bar count-in is three dots, not four.
    ['the bar lines moved', {}, [0, 3]],
  ] as const)('a seam in the count-in tail that changes the count-in (%s) ends the dots instead of redrawing them for the new plan', async (_name, metronomeChange, downbeats) => {
    // Carried across, the tail read the NEW plan's telemetry: four lit dots
    // became a seconds countdown (no count-in any more) or eight dots (two
    // bars). A different count-in plan ends the tail at the seam.
    const { h, handle } = await countingInToOnePointFive();
    const countsIn = !('countInBars' in metronomeChange);
    const tail = (generation: number, frame: number, events: number) => {
      const telemetry = swapCapability(generation, 'running', frame, {
        transportState: 'playing',
        renderedProjectFrame: frame,
        presentationLatencyFrames: 7_680,
        countInEventCount: events,
        countInBeatsPerBar: events,
        preRollFrames: events === 0 ? 0 : 48_000,
      });
      (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(telemetry.session);
      h.setPositionNow({
        generation,
        transportState: 'playing',
        renderedProjectFrame: frame,
        continuousFrame: 48_000 + frame - 72_000,
        remainingPreRollFrames: 0,
        seekCount: 0,
        ageMs: 0,
      });
      return telemetry;
    };
    const landed = tail(2, 74_400, 4);
    expect(handle.clock().countIn).toMatchObject({ kind: 'beats' });
    h.native.status
      .mockResolvedValueOnce(landed)
      .mockResolvedValueOnce(
        swapCapability(3, 'running', 74_400, {
          transportState: 'playing',
          transportGeneration: 2,
          swapPendingGeneration: 2,
          renderedProjectFrame: 74_400,
        }),
      );
    await rebuildIosNativePlaybackCues(
      handle,
      downbeats === null ? beat : { ...beat, downbeats: [...downbeats] },
      { ...initialMetronome, countInBars: 1, ...metronomeChange },
    );
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({ swapFromGeneration: 2 });
    tail(3, 76_800, countsIn ? 3 : 0);
    expect(handle.clock().countIn).toBeNull();
    await handle.stop('count-in plan change seam test complete');
  });

  it('during a count-in that lands mid-song the bar holds at the landing, as legacy holds at its start offset', async () => {
    // The core counts the pre-roll down through negative frames; legacy's
    // clock clamps at the start offset until the music enters, so the bar and
    // the lyrics sit on the chosen line. Sweeping the beats before it lit the
    // PREVIOUS line's words on a phone.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    // Half a second into a one-second pre-roll before the 1.5 s landing.
    h.setPositionNow({
      generation: 2,
      transportState: 'pre-roll',
      renderedProjectFrame: -24_000,
      continuousFrame: 24_000,
      remainingPreRollFrames: 24_000,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 3);
    // The last milliseconds of the pre-roll, read 20 ms after the report:
    // the projection crosses zero (−248 + 960 = +712). Still the landing —
    // a pre-roll REPORT holds, whatever the projection says (the bar was
    // measured falling to 0 for one sample here on the emulator).
    h.setPositionNow({
      generation: 2,
      transportState: 'pre-roll',
      renderedProjectFrame: -248,
      continuousFrame: 47_752,
      remainingPreRollFrames: 248,
      seekCount: 0,
      ageMs: 20,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.5, 4);
    // Landed: the frame itself.
    h.setPositionNow({
      generation: 2,
      transportState: 'playing',
      renderedProjectFrame: 72_480,
      continuousFrame: 48_480,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().renderedSec).toBeCloseTo(1.51, 3);
    await handle.stop('count-in bar test complete');
  });

  it('Play after a pause counts in from the paused spot when the count-in is on, and resumes in place when it is off', async () => {
    // Legacy counts in on every Play, a resume included (decided 2026-09-05).
    for (const countInBars of [1, 0]) {
      const h = harness({ swapCapable: true, syncClock: true });
      const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars } }));
      const handle = project.nativePlayback!;
      await handle.start();
      await handle.pause();
      expect(handle.snapshot().phase).toBe('paused');
      // The read that remembers where the singer stopped, then the lifecycle
      // of the restart: proof of the park, the new prepare, the start.
      h.native.status
        .mockResolvedValueOnce(swapCapability(1, 'running', 72_000, { transportState: 'paused', renderedProjectFrame: 72_000 }))
        .mockResolvedValueOnce(capability(1, 'unloaded'))
        .mockResolvedValueOnce(capability(2, 'prepared'))
        .mockResolvedValueOnce(capability(2, 'running', 72_000));
      const mark = h.calls.length;
      await expect(handle.start()).resolves.toEqual({ kind: 'started' });
      const since = h.calls.slice(mark);
      if (countInBars > 0) {
        expect(since).toEqual([
          'native.stop:1',
          'native.unloadRetainingLanes:1',
          'native.prepare:2',
          'legacy.unload',
          'legacy.suspend',
          'native.configure:2',
          'native.open:2',
          'native.start:2',
        ]);
        expect(h.prepareRequests[1]).toMatchObject({
          // The landing is the paused spot the BAR shows, and a stopped
          // transport shows the render head untouched — no route latency
          // taken off it (this once asserted head less the fixture's 304
          // frames, which was right while the paused bar was corrected).
          playback: { transport: { countInAnchorSeconds: 1.5 } },
          initialTransport: { state: 'playing' },
        });
        expect(h.prepareRequests[1]).not.toHaveProperty('preparedStartProjectFrame');
        expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
      } else {
        expect(since.some(call => /resume/.test(call))).toBe(true);
        expect(since.some(call => call.startsWith('native.prepare:'))).toBe(false);
        expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 1 });
      }
      await handle.stop('play after pause test complete');
    }
  });

  it('Play after a pause on a long-latency route counts in to the bar, whatever the route latency is', async () => {
    // The landing is wherever the BAR is, and a stopped transport shows the
    // render head untouched — the same position legacy shows and the same one
    // a tapped lyric line seeks to. This test once asserted the opposite
    // (head less the latency), which was right while the paused bar was
    // latency-corrected; that correction was itself the defect, because it
    // put a tapped line's Play a route latency before the line.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    await handle.start();
    await handle.pause();
    h.native.status
      .mockResolvedValueOnce(
        swapCapability(1, 'running', 72_000, {
          transportState: 'paused',
          renderedProjectFrame: 72_000,
          audibleProjectFrame: 72_000 - 7_680,
          presentationLatencyFrames: 7_680,
        }),
      )
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 64_320));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    const request = h.prepareRequests[1] as { playback: { transport: { countInAnchorSeconds?: number } } };
    expect(request.playback.transport.countInAnchorSeconds).toBeCloseTo(1.5, 6);
    await handle.stop('bar anchor test complete');
  });

  it('the anchor ignores the display trim entirely, as the stopped bar does', async () => {
    // The trim shifts the highlight while a song is SOUNDING; a stopped bar
    // carries neither latency nor trim, so neither belongs in the landing —
    // dialled to −0.3 s here, the anchor is still the paused spot.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    handle.setDisplayTrim(-0.3);
    await handle.start();
    await handle.pause();
    h.native.status
      .mockResolvedValueOnce(swapCapability(1, 'running', 72_000, { transportState: 'paused', renderedProjectFrame: 72_000 }))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    const request = h.prepareRequests[1] as { playback: { transport: { countInAnchorSeconds?: number } } };
    expect(request.playback.transport.countInAnchorSeconds).toBeCloseTo(1.5, 6);
    await handle.stop('trim floor anchor test complete');
  });

  it('paused inside its own mid-song count-in, Play counts in again to the same landing', async () => {
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    await handle.seek(1.5);
    h.native.status
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    // Half a second into the pre-roll, the singer pauses.
    h.setPositionNow({
      generation: 2,
      transportState: 'pre-roll',
      renderedProjectFrame: -24_000,
      continuousFrame: 24_000,
      remainingPreRollFrames: 24_000,
      seekCount: 0,
      ageMs: 0,
    });
    await handle.pause();
    // No positive frame for a snapshot: the read reports the pre-roll frame.
    h.native.status
      .mockResolvedValueOnce(swapCapability(2, 'running', 0, { transportState: 'paused', renderedProjectFrame: -24_000 }))
      .mockResolvedValueOnce(capability(2, 'unloaded'))
      .mockResolvedValueOnce(capability(3, 'prepared'))
      .mockResolvedValueOnce(capability(3, 'running', 72_000));
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.prepareRequests[2]).toMatchObject({ playback: { transport: { countInAnchorSeconds: 1.5 } } });
    expect(h.prepareRequests[2]).not.toHaveProperty('preparedStartProjectFrame');
    await handle.stop('pause inside count-in test complete');
  });

  /** The bar at every bridge call from here on, with the core answering
   *  nothing once a stop has landed — the window a real restart or rebuild
   *  has between the old generation going and the new one answering. Queue
   *  the status answers first: this wraps the mock they are queued on. */
  const watchTheBarWithoutACore = (
    h: ReturnType<typeof harness>,
    handle: NonNullable<Awaited<ReturnType<ReturnType<typeof harness>['load']>>['nativePlayback']>,
  ) => {
    const bars: Array<{ at: string; phase: string; sec: number }> = [];
    const sample = (at: string) =>
      bars.push({ at, phase: handle.snapshot().phase, sec: handle.clock().renderedSec });
    const status = h.native.status;
    (h.native as { status: typeof status }).status = (async () => {
      sample('status');
      return status();
    }) as typeof status;
    const stop = h.native.stop.getMockImplementation()!;
    h.native.stop.mockImplementation(async (next: number) => {
      const stopped = await stop(next);
      h.setPositionNow(null);
      return stopped;
    });
    const prepare = h.native.prepare.getMockImplementation()!;
    h.native.prepare.mockImplementation(async (next: number, request: Record<string, unknown>) => {
      sample('prepare');
      return prepare(next, request);
    });
    return bars;
  };

  it('Play from a pause with the count-in on holds the bar at the paused spot through the stop and the prepare', async () => {
    // Measured in the app at 40 s: the bar read 0:00 from the park until the
    // new generation answered (129-171 ms on the Android emulator), because
    // the stop and the prepare both zeroed the position the clock falls back
    // on while no generation answers. Play starts at the paused spot, so that
    // is what the bar shows until it does.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: { ...initialMetronome, countInBars: 1 } }));
    const handle = project.nativePlayback!;
    // A song just opened shows the top.
    expect(handle.clock().renderedSec).toBe(0);
    await handle.start();
    await handle.pause();
    h.setPositionNow({
      generation: 1,
      transportState: 'paused',
      renderedProjectFrame: 72_000,
      continuousFrame: 72_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    h.native.status
      .mockResolvedValueOnce(swapCapability(1, 'running', 72_000, { transportState: 'paused', renderedProjectFrame: 72_000 }))
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    const bars = watchTheBarWithoutACore(h, handle);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.prepareRequests[1]).toMatchObject({ playback: { transport: { countInAnchorSeconds: 1.5 } } });
    // The capability read between the park and the prepare (nothing
    // answering, the stop's position on screen), the prepare itself, and the
    // start's read — the bar on the paused spot at every one.
    expect(bars).toEqual([
      { at: 'status', phase: 'starting', sec: expect.closeTo(1.5, 3) },
      { at: 'prepare', phase: 'starting', sec: expect.closeTo(1.5, 3) },
      { at: 'status', phase: 'starting', sec: expect.closeTo(1.5, 3) },
    ]);
    // Stopped outright, the song forgets where it was: the top again.
    await handle.stop('bar hold restart test complete');
    expect(handle.clock().renderedSec).toBe(0);
  });

  it('a rebuild inside a mid-song count-in holds the bar at the landing while it prepares', async () => {
    // The rebuild that replaced a seam to the top (training on, the click)
    // stops the song and prepares again, and the prepare zeroed the position:
    // the iOS simulator drew one sample at 0:00 between the two generations.
    const { h, handle } = await countingInToOnePointFive();
    h.native.status.mockResolvedValueOnce(
      swapCapability(2, 'running', 0, { transportState: 'pre-roll', renderedProjectFrame: -24_000 }),
    );
    const bars = watchTheBarWithoutACore(h, handle);
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, countInBars: 1, volume: 0.42 });
    expect(h.prepareRequests[h.prepareRequests.length - 1]).toMatchObject({
      playback: { transport: { countInAnchorSeconds: 1.5 } },
    });
    const preparing = bars.filter(bar => bar.at === 'prepare');
    expect(preparing).toEqual([{ at: 'prepare', phase: 'starting', sec: expect.closeTo(1.5, 3) }]);
    await handle.stop('bar hold rebuild test complete');
  });

  it.each([
    ['polled', false],
    ['under the clock', true],
  ] as const)('a six-call rebuild while playing holds the bar at the frame it restarts from, not at the last poll (%s)', async (_name, syncClock) => {
    // Where the new generation starts is the read the rebuild took, not the
    // poll before it: the poll is up to a period old, and holding it put the
    // bar back that far until the rebuilt song answered. The screen reads the
    // bar on every notification, and the one for the prepare's phase change
    // used to go out before the hold was in (the reviewer's probe read 1.0
    // there under the clock).
    const h = harness({ syncClock });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const polled = capability(1, 'running', 48_000);
    (polled.session as unknown as Record<string, unknown>).transportState = 'playing';
    (polled.session as unknown as Record<string, unknown>).renderedProjectFrame = 48_000;
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(polled.session);
    if (syncClock)
      h.setPositionNow({
        generation: 1,
        transportState: 'playing',
        renderedProjectFrame: 72_000,
        continuousFrame: 72_000,
        remainingPreRollFrames: 0,
        seekCount: 0,
        ageMs: 0,
      });
    const read = capability(1, 'running', 72_000);
    (read.session as unknown as Record<string, unknown>).transportState = 'playing';
    (read.session as unknown as Record<string, unknown>).renderedProjectFrame = 72_000;
    h.native.status
      .mockResolvedValueOnce(read)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 72_000));
    const bars = watchTheBarWithoutACore(h, handle);
    const notified: Array<{ phase: string; sec: number }> = [];
    const unsubscribe = handle.subscribe(() =>
      notified.push({ phase: handle.snapshot().phase, sec: handle.clock().renderedSec }),
    );
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.3 });
    unsubscribe();
    expect(h.prepareRequests[1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    expect(bars.filter(bar => bar.at === 'prepare')).toEqual([
      { at: 'prepare', phase: 'starting', sec: expect.closeTo(1.5, 3) },
    ]);
    const starting = notified.filter(note => note.phase === 'starting');
    expect(starting.length).toBeGreaterThan(0);
    for (const note of starting) expect(note.sec).toBeCloseTo(1.5, 3);
    await handle.stop('bar hold playing rebuild test complete');
  });

  it('under the clock, a seam that changed nothing the screen shows does not notify', async () => {
    // The generation moved; nothing the singer sees did.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    (handle as unknown as { publishTelemetry: (value: unknown) => void }).publishTelemetry(
      swapCapability(1, 'running', 48_000, { transportState: 'playing', renderedProjectFrame: 48_000 }).session,
    );
    h.setPositionNow({
      generation: 1,
      transportState: 'playing',
      renderedProjectFrame: 48_000,
      continuousFrame: 48_000,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    h.native.status.mockResolvedValueOnce(
      swapCapability(2, 'running', 48_400, { transportState: 'playing', swapLandings: 1, renderedProjectFrame: 48_400 }),
    );
    let notifications = 0;
    const unsubscribe = handle.subscribe(() => notifications++);
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.42 });
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 2 });
    expect(notifications).toBe(0);
    unsubscribe();
    await handle.stop('quiet seam test complete');
  });

  it('a seek while paused still tells the screen, clock or no clock', async () => {
    // A paused player re-reads the position only when notified; the seek's
    // own update is position-only, which the clock-driven dedupe would
    // otherwise swallow — the bar snapped back after a scrub.
    for (const syncClock of [true, false]) {
      const h = harness({ swapCapable: true, syncClock });
      const project = await h.load(entry({ beat, metronome: initialMetronome }));
      const handle = project.nativePlayback!;
      await handle.start();
      await handle.pause();
      let notifications = 0;
      const unsubscribe = handle.subscribe(() => notifications++);
      await handle.seek(30);
      expect(notifications).toBeGreaterThanOrEqual(1);
      expect(handle.snapshot().positionSec).toBeCloseTo(30, 3);
      unsubscribe();
      await handle.stop('paused seek notification test complete');
    }
  });

  it('carries a paused song across the seam paused, and its loop with it', async () => {
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = swapCapability(1, 'running', 24_000, {
      transportState: 'paused',
      renderedProjectFrame: 24_000,
      loopEnabled: true,
      loopStartFrame: 12_000,
      loopEndFrame: 36_000,
    });
    const armed = swapCapability(2, 'running', 24_000, {
      transportState: 'paused',
      transportGeneration: 1,
      swapPendingGeneration: 1,
      renderedProjectFrame: 24_000,
    });
    h.native.status.mockResolvedValueOnce(old).mockResolvedValueOnce(armed);
    await rebuildIosNativePlaybackCues(handle, beat, {
      ...initialMetronome,
      volume: 0.25,
    });
    expect(h.prepareRequests[1]).toMatchObject({
      swapFromGeneration: 1,
      initialTransport: {
        state: 'paused',
        loop: { startProjectFrame: 12_000, endProjectFrame: 36_000 },
      },
    });
    expect(h.native.transport).not.toHaveBeenCalled();
    expect(handle.snapshot()).toMatchObject({
      phase: 'paused',
      generation: 2,
      regionState: { start: 0.25, end: 0.75, loop: true },
    });
    await handle.stop('paused seam test complete');
  });

  it('waits for the seam before landing a second change on top of it', async () => {
    // A metronome volume drag, two taps on the transpose stepper: the second
    // change arrives while the first swap's seam is still in the air. It
    // must wait for the core to name the replacement — not read the outgoing
    // generation's transport, call it untrustworthy and stop the song.
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const phases: string[] = [];
    const unsubscribe = handle.subscribe(() => phases.push(handle.snapshot().phase));
    const playing = { transportState: 'playing', renderedProjectFrame: 48_000 };
    const old = swapCapability(1, 'running', 48_000, playing);
    const armed = swapCapability(2, 'running', 48_000, {
      ...playing,
      transportGeneration: 1,
      swapPendingGeneration: 1,
    });
    const landed = swapCapability(2, 'running', 48_400, {
      ...playing,
      renderedProjectFrame: 48_400,
      swapLandings: 1,
    });
    const armedAgain = swapCapability(3, 'running', 48_400, {
      ...playing,
      renderedProjectFrame: 48_400,
      transportGeneration: 2,
      swapPendingGeneration: 2,
      swapLandings: 1,
    });
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce(armed)
      // The second change: one read still in the air, then the landing (the
      // wait's reads), then the rebuild's own status read, then its arm.
      .mockResolvedValueOnce(armed)
      .mockResolvedValueOnce(landed)
      .mockResolvedValueOnce(landed)
      .mockResolvedValueOnce(armedAgain);
    const before = h.calls.length;
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.4 });
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.5 });
    // Between the two prepares: the landing acknowledged to the bridge by
    // unloading the generation the seam replaced (the core answers that as
    // an acknowledgement; the Android bridge's focus ledger needs it).
    expect(h.calls.slice(before)).toEqual([
      'native.prepare:2',
      'native.unload:1',
      'native.prepare:3',
    ]);
    expect(h.prepareRequests[2]).toMatchObject({ swapFromGeneration: 2 });
    expect(h.native.stop).not.toHaveBeenCalled();
    expect(phases.filter(phase => phase !== 'playing')).toEqual([]);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 3, error: null });
    unsubscribe();
    await handle.stop('double change test complete');
  });

  it('rebuilds when a seam never lands, instead of stacking a second swap on it', async () => {
    // A stream that stops delivering blocks between the arm and the next
    // change: the wait runs out, the outgoing generation's frame is still
    // this song's (accepted, not called untrustworthy), and the change takes
    // the rebuild the core would have forced anyway.
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const playing = { transportState: 'playing', renderedProjectFrame: 48_000 };
    const old = swapCapability(1, 'running', 48_000, playing);
    const armed = swapCapability(2, 'running', 48_000, {
      ...playing,
      transportGeneration: 1,
      swapPendingGeneration: 1,
    });
    h.native.status.mockResolvedValueOnce(old).mockResolvedValue(armed);
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.4 });
    // The wait's own reads come from session(), which derives from status():
    // every read says "still in the air" until the deadline has run out, and
    // only then does the six-call sequence answer — the rebuild's own status
    // read (still the outgoing generation's transport, and still this
    // song's frame), the park, the prepare, the restart.
    const started = Date.now();
    const afterDeadline = [
      armed,
      capability(2, 'unloaded'),
      capability(3, 'prepared'),
    ];
    h.native.status.mockReset();
    h.native.status.mockImplementation(async () =>
      Date.now() - started < 1_000
        ? armed
        : afterDeadline.shift() ?? capability(3, 'running', 48_000),
    );
    await rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.5 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(h.calls).toContain('native.stop:2');
    expect(h.calls).toContain('native.unloadRetainingLanes:2');
    expect(h.prepareRequests[2]).not.toHaveProperty('swapFromGeneration');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 3 });
    await handle.stop('seam never landed test complete');
  }, 10_000);

  it('rebuilds the six-call way when the core refuses the swap', async () => {
    // A held stream, a stream that is not running: the core says
    // invalid-state and the facade does what it always did — after handing
    // the refused candidate back, so nothing of it is left claimed.
    const h = harness({ swapCapable: true, refuseSwap: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = swapCapability(1, 'running', 48_000, {
      transportState: 'playing',
      renderedProjectFrame: 48_000,
    });
    h.native.status
      .mockResolvedValueOnce(old)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(3, 'prepared'))
      .mockResolvedValueOnce(capability(3, 'running', 48_000));
    const before = h.calls.length;
    await rebuildIosNativePlaybackCues(handle, beat, {
      ...initialMetronome,
      volume: 0.42,
    });
    expect(h.calls.slice(before)).toEqual([
      'native.prepare:2',
      'native.unload:2',
      'native.stop:1',
      'native.unloadRetainingLanes:1',
      'native.prepare:3',
      'native.configure:3',
      'native.open:3',
      'native.start:3',
    ]);
    expect(h.prepareRequests[1]).toMatchObject({ swapFromGeneration: 1 });
    expect(h.prepareRequests[2]).not.toHaveProperty('swapFromGeneration');
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: 3 });
    await handle.stop('refused seam test complete');
  });

  it('leaves the song playing when the replacement cannot be built', async () => {
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const old = swapCapability(1, 'running', 48_000, {
      transportState: 'playing',
      renderedProjectFrame: 48_000,
    });
    h.native.status.mockResolvedValueOnce(old);
    h.native.prepare.mockImplementationOnce(
      async (next: number, request: Record<string, unknown>) => {
        h.calls.push(`native.prepare:${next}`);
        h.prepareRequests.push(request);
        return { ...result(next, 'running', false), error: 'decode-failure' };
      },
    );
    await expect(
      rebuildIosNativePlaybackCues(handle, beat, {
        ...initialMetronome,
        volume: 0.2,
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        name: 'NativePlaybackCommandError',
        command: 'rebuild-cues',
        generation: 2,
      }) as NativePlaybackCommandError,
    );
    // Nothing that plays was touched: no stop, no park, the old generation
    // still the song's, and the refused candidate handed back.
    expect(h.native.stop).not.toHaveBeenCalled();
    expect(h.native.unloadRetainingLanes).not.toHaveBeenCalled();
    expect(h.calls).toContain('native.unload:2');
    expect(handle.snapshot()).toMatchObject({
      phase: 'playing',
      generation: 1,
      error: expect.stringMatching(/swap refused/i),
    });
    expect(h.legacyLoad).not.toHaveBeenCalled();
    await handle.stop('failed candidate test complete');
  });

  it('does not try a seam on a stream that is held in the background', async () => {
    const h = harness({ swapCapable: true });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    // Parked and held: the host reports Suspended, and a held stream renders
    // no blocks, so no seam could ever land. Straight to the rebuild.
    const held = swapCapability(1, 'running', 24_000, {
      transportState: 'paused',
      hostState: 'suspended',
      renderedProjectFrame: 24_000,
    });
    h.native.status
      .mockResolvedValueOnce(held)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(capability(2, 'prepared'))
      .mockResolvedValueOnce(capability(2, 'running', 24_000));
    await rebuildIosNativePlaybackCues(handle, beat, {
      ...initialMetronome,
      volume: 0.3,
    });
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).not.toHaveProperty('swapFromGeneration');
    expect(h.calls).toContain('native.stop:1');
    expect(handle.snapshot()).toMatchObject({ generation: 2 });
    await handle.stop('held stream test complete');
  });

  it('fails stopped/retryable and never falls back when rebuild prepare fails', async () => {
    const h = harness();
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    h.native.status.mockResolvedValueOnce(capability(1, 'running', 48_000));
    h.native.prepare.mockImplementationOnce(
      async (next: number, request: Record<string, unknown>) => {
        h.calls.push(`native.prepare:${next}`);
        h.prepareRequests.push(request);
        return result(next, 'unloaded', false);
      },
    );

    await expect(
      rebuildIosNativePlaybackCues(handle, beat, {
        ...initialMetronome,
        volume: 0.2,
      }),
    ).rejects.toEqual(
      expect.objectContaining({
        name: 'NativePlaybackCommandError',
        command: 'rebuild-cues',
        generation: 2,
      }) as NativePlaybackCommandError,
    );
    expect(handle.snapshot()).toMatchObject({
      phase: 'stopped',
      error: expect.stringMatching(/prepare refused/i),
    });
    // Stopped, the bar shows where Play starts. The rebuild remembers no
    // position, so that is the top — not the prepare's hold at the frame it
    // read, which put the bar mid-song over a Play from the beginning.
    expect(handle.clock().renderedSec).toBe(0);
    expect(h.calls.indexOf('native.stop:1')).toBeLessThan(
      h.calls.indexOf('native.unloadRetainingLanes:1'),
    );
    expect(h.calls.indexOf('native.unloadRetainingLanes:1')).toBeLessThan(
      h.calls.indexOf('native.prepare:2'),
    );
    // The failed prepare's own cleanup. It also frees the parked lanes: the
    // core claims them into an RAII guard at the top of prepare, so a refusal
    // releases them on the way out rather than stranding a song's PCM.
    expect(h.calls).toContain('native.unload:2');
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });

  it('a rebuild that prepares but cannot start again stops with the bar where Play starts, not at the prepared frame', async () => {
    // The prepared generation published its frame (1.5 s) before the start
    // was refused; stopped and retryable, the song restarts from what is
    // remembered — nothing, for a rebuild — so the bar says the top.
    const h = harness();
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const handle = project.nativePlayback!;
    await handle.start();
    const read = capability(1, 'running', 72_000);
    (read.session as unknown as Record<string, unknown>).transportState = 'playing';
    (read.session as unknown as Record<string, unknown>).renderedProjectFrame = 72_000;
    const prepared = capability(2, 'prepared', 72_000);
    (prepared.session as unknown as Record<string, unknown>).renderedProjectFrame = 72_000;
    h.native.status
      .mockResolvedValueOnce(read)
      .mockResolvedValueOnce(capability(1, 'unloaded'))
      .mockResolvedValueOnce(prepared);
    h.native.start.mockResolvedValueOnce({
      ...result(2, 'output-open', false),
      error: 'provider-failure',
      message: 'injected start refusal',
    });
    await expect(
      rebuildIosNativePlaybackCues(handle, beat, { ...initialMetronome, volume: 0.2 }),
    ).rejects.toBeInstanceOf(NativePlaybackCommandError);
    expect(h.prepareRequests[1]).toMatchObject({ preparedStartProjectFrame: 72_000 });
    expect(handle.snapshot()).toMatchObject({
      phase: 'stopped',
      error: expect.stringMatching(/retryable/i),
    });
    expect(handle.clock().renderedSec).toBe(0);
  });

  it.each([
    ['unavailable telemetry', { transportTelemetryQuality: 'unavailable' }],
    ['mismatched transport generation', { transportGeneration: 99 }],
  ] as const)(
    'stops without guessing the rebuild position for %s',
    async (_name, statusPatch) => {
      const h = harness();
      const project = await h.load(entry({ beat, metronome: initialMetronome }));
      const handle = project.nativePlayback!;
      await handle.start();
      const untrusted = capability(1, 'running', 48_000);
      Object.assign(
        untrusted.session as unknown as Record<string, unknown>,
        statusPatch,
      );
      h.native.status.mockResolvedValueOnce(untrusted);
      const preparesBefore = h.prepareRequests.length;

      await expect(
        rebuildIosNativePlaybackCues(handle, beat, {
          ...initialMetronome,
          volume: 0.2,
        }),
      ).rejects.toEqual(
        expect.objectContaining({
          name: 'NativePlaybackCommandError',
          nativeCode: 'invalid-state',
          command: 'rebuild-cues',
          generation: 1,
        }) as NativePlaybackCommandError,
      );

      expect(h.prepareRequests).toHaveLength(preparesBefore);
      expect(h.calls).toContain('native.stop:1');
      expect(h.calls).toContain('native.unload:1');
      expect(handle.snapshot()).toMatchObject({
        phase: 'stopped',
        error: expect.stringMatching(/trustworthy signed transport position/i),
      });
      expect(h.legacyLoad).not.toHaveBeenCalled();
    },
  );

  it('drops a stale loadSeq cue update before touching native ownership', async () => {
    let current = true;
    const h = harness({ current: () => current });
    const project = await h.load(entry({ beat, metronome: initialMetronome }));
    const before = [...h.calls];
    current = false;

    await rebuildIosNativePlaybackCues(project.nativePlayback!, beat, {
      ...initialMetronome,
      volume: 0.1,
    });

    expect(h.calls).toEqual(before);
    expect(h.legacyLoad).not.toHaveBeenCalled();
  });
});

describe('a slow open explains itself', () => {
  it('prints why the lanes were decoded one at a time, beside what it cost', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp') lines.push(entry.line);
    });
    try {
      const h = harness();
      const reason =
        "lane 'custom-guitar' did not fit its 178257920-byte share of the " +
        'decode budget; lanes were decoded one at a time';
      const lifecycle = h.native.status.getMockImplementation()!;
      h.native.status.mockImplementation(async () => {
        const base = await lifecycle();
        return {
          ...base,
          session: { ...base.session, laneDecodeFallback: reason },
        };
      });

      await h.load();

      // A singer's own long custom track can trigger this, and without the
      // reason the only evidence is an open that took twice as long as the
      // last one for no visible cause.
      const ready = lines.find(line => line.startsWith('graph ready'))!;
      expect(ready).toContain(reason);
      expect(ready).toMatch(/prepared in/);
    } finally {
      unsubscribe();
    }
  });

  it('says nothing at all about an ordinary open', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp') lines.push(entry.line);
    });
    try {
      const h = harness();
      await h.load();

      const ready = lines.find(line => line.startsWith('graph ready'))!;
      expect(ready).toMatch(/prepared in/);
      expect(ready).not.toMatch(/decoded one at a time|did not fit|fixture source|→/);
      expect(ready.length).toBeLessThan(600);
    } finally {
      unsubscribe();
    }
  });
});

describe("the seek bar's waveform", () => {
  it('is read once per prepared generation and cached under it, ONCE COMPLETE', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    const generation = handle.snapshot().generation;
    h.calls.length = 0;

    const first = await handle.lanePeaks();
    const second = await handle.lanePeaks();

    // A FINISHED envelope is immutable while a generation is prepared, so a
    // second read is free. This is why it is off the status poll at all.
    expect(h.calls).toEqual([`native.lanePeaks:${generation}`]);
    expect(first).toEqual(second);
    expect(first?.bucketCount).toBe(96);
    expect(first?.lanes.map(lane => lane.id)).toEqual(['vocals', 'drums']);
  });

  /*
   * The waveform is measured by a BACKGROUND PASS that fills the lanes in one
   * at a time, so the first answer of a generation is usually incomplete —
   * and caching that one meant the bridge was never asked again. On a real
   * iPhone, with a five-minute six-lane song, the seek bar polled a frozen
   * "0 of 6 measured" for seventy-two seconds while the pass had in fact
   * finished in four; on the 40.8 s sample every simulator run had a complete
   * answer waiting before the first ask, which is how it survived four builds
   * and every green suite. Partial answers are returned and NOT kept.
   */
  it('keeps asking while any lane is still unmeasured', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    const generation = handle.snapshot().generation;

    let measured = 0;
    h.native.lanePeaks = jest.fn(async (next: number) => {
      h.calls.push(`native.lanePeaks:${next}`);
      measured += 1;
      return {
        ok: true,
        error: 'none',
        generation: next,
        bucketCount: 96,
        lanes: [
          { id: 'vocals', peaksValid: measured >= 2, peaks: new Array(96).fill(0.5) },
          { id: 'drums', peaksValid: measured >= 3, peaks: new Array(96).fill(0.25) },
        ],
        message: '',
      };
    });
    h.calls.length = 0;

    const none = await handle.lanePeaks();
    const half = await handle.lanePeaks();
    const all = await handle.lanePeaks();
    const cached = await handle.lanePeaks();

    // Negative control: caching `none` or `half` would suppress the remaining
    // native calls and freeze a partial waveform for this whole generation.
    expect(h.calls).toEqual([
      `native.lanePeaks:${generation}`,
      `native.lanePeaks:${generation}`,
      `native.lanePeaks:${generation}`,
    ]);
    expect(none?.lanes.filter(lane => lane.peaksValid)).toHaveLength(0);
    expect(half?.lanes.filter(lane => lane.peaksValid)).toHaveLength(1);
    expect(all?.lanes.filter(lane => lane.peaksValid)).toHaveLength(2);
    expect(cached).toEqual(all);
  });

  it('does not freeze an all-valid subset of the prepared lanes', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    h.native.lanePeaks = jest.fn(async (next: number) => ({
      ok: true,
      error: 'none',
      generation: next,
      bucketCount: 96,
      lanes: [{ id: 'vocals', peaksValid: true, peaks: new Array(96).fill(0.5) }],
      message: '',
    }));
    h.calls.length = 0;
    await handle.lanePeaks();
    await handle.lanePeaks();
    // Negative control: every returned lane is valid, so an every(valid) memo
    // would stop here even though drums never arrived.
    expect(h.native.lanePeaks).toHaveBeenCalledTimes(2);
  });

  it('refuses malformed RMS96 envelopes instead of clamping them into evidence', () => {
    const good = {
      ok: true,
      bucketCount: 96,
      lanes: [{
        id: 'vocals',
        peaksValid: true,
        peaks: [0.5, 1, ...new Array(94).fill(0.25)],
      }],
    };
    expect(parseNativePlaybackLanePeaks(good)).toMatchObject({ bucketCount: 96 });
    const invalid: unknown[] = [
      null,
      { ...good, ok: false },
      { ...good, bucketCount: 0 },
      { ...good, bucketCount: 500_000 },
      { ...good, lanes: [] },
      { ...good, lanes: [{ ...good.lanes[0], peaks: [0.5] }] },
      { ...good, lanes: [{ ...good.lanes[0], peaks: [Number.NaN, ...new Array(95).fill(0)] }] },
      { ...good, lanes: [{ ...good.lanes[0], peaks: [Number.POSITIVE_INFINITY, ...new Array(95).fill(0)] }] },
      { ...good, lanes: [{ ...good.lanes[0], peaks: [-0.01, ...new Array(95).fill(0)] }] },
      { ...good, lanes: [{ ...good.lanes[0], peaks: [1.01, ...new Array(95).fill(0)] }] },
      { ...good, lanes: [{ ...good.lanes[0], peaksValid: 'true' }] },
      { ...good, lanes: [good.lanes[0], good.lanes[0]] },
      { ...good, lanes: [{ ...good.lanes[0], extra: true }] },
      { ...good, extra: true },
    ];
    for (const value of invalid) expect(parseNativePlaybackLanePeaks(value)).toBeNull();
  });

  it('fences a late envelope after its handle has been retired', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    type RawPeaks = Awaited<ReturnType<typeof h.native.lanePeaks>>;
    let publish!: (value: RawPeaks) => void;
    h.native.lanePeaks = jest.fn((_next: number) => new Promise<RawPeaks>(resolve => {
      publish = resolve;
    }));
    const pending = handle.lanePeaks();
    await handle.unload('retire the owner before the waveform arrives');
    publish({
      ok: true,
      error: 'none',
      generation: handle.snapshot().generation,
      bucketCount: 96,
      lanes: [{ id: 'vocals', peaksValid: true, peaks: new Array(96).fill(0.5) }],
      message: '',
    });
    // Negative control: generation alone stays on the unloaded handle, so a
    // fence that checks only that number publishes this stale result.
    await expect(pending).resolves.toBeNull();
    await expect(handle.lanePeaks()).resolves.toBeNull();
  });
});

describe('reading a native status across build versions', () => {
  it('carries the count-in meter through the strict parser', () => {
    const raw = capability(3, 'running', 0, 'ios');
    const parsed = parseNativePlaybackCapability(
      {
        ...raw,
        session: {
          ...raw.session,
          countInEventCount: 4,
          countInBeatsPerBar: 4,
        },
      },
      'ios',
    );

    expect(parsed.available).toBe(true);
    expect(parsed.session.countInEventCount).toBe(4);
    expect(parsed.session.countInBeatsPerBar).toBe(4);
  });

  it('carries the decode-fallback reason through the strict parser', () => {
    const raw = capability(3, 'running', 0, 'ios');
    const reason = "lane 'custom-guitar' did not fit its share";
    const parsed = parseNativePlaybackCapability(
      { ...raw, session: { ...raw.session, laneDecodeFallback: reason } },
      'ios',
    );

    expect(parsed.session.laneDecodeFallback).toBe(reason);

    // Absent on an older native build, and a non-string is not a reason.
    const older = { ...raw.session } as Record<string, unknown>;
    delete older.laneDecodeFallback;
    expect(
      parseNativePlaybackCapability({ ...raw, session: older }, 'ios').session
        .laneDecodeFallback,
    ).toBe('');
    expect(
      parseNativePlaybackCapability(
        { ...raw, session: { ...raw.session, laneDecodeFallback: 7 } },
        'ios',
      ).session.laneDecodeFallback,
    ).toBe('');
  });

  it('still runs against a native build that predates the count-in fields', () => {
    const raw = capability(3, 'running', 0, 'ios');
    const session = { ...raw.session } as Record<string, unknown>;
    delete session.countInEventCount;
    delete session.countInBeatsPerBar;

    const parsed = parseNativePlaybackCapability({ ...raw, session }, 'ios');

    // Refusing the whole capability over a missing count-in shape would turn
    // native playback off on an older app rather than draw a plainer
    // count-in, which is why these two are read leniently.
    expect(parsed.available).toBe(true);
    expect(parsed.session.countInEventCount).toBe(0);
    expect(parsed.session.countInBeatsPerBar).toBe(0);
  });
});

describe('mobile native eligibility', () => {
  /* The platform names the route, or there is no route.
   *
   * Taking the first published output when nothing is marked is the Android
   * defect this whole change exists to remove: the published list is ordered
   * by uid STRING, so a real handset put "android:10" — a 16 kHz telephony
   * endpoint — ahead of "android:3", its speaker, and six lanes were prepared
   * against it. An unmarked list must make native playback DECLINE, so the
   * singer gets legacy rather than a graph aimed at the earpiece. */
  it('declines native playback when no output is marked the default', () => {
    const unmarked = (platform: 'ios' | 'android') => {
      const cap = capability(0, 'unloaded', 0, platform);
      return {
        ...cap,
        outputs: [
          // Deliberately in the uid-string order a registry publishes, with
          // the WRONG endpoint first: taking [0] would pick the 16 kHz one.
          {
            uid: 'android:10',
            label: 'Telephony',
            default: false,
            channels: 2,
            sampleRate: 16_000,
          },
          {
            uid: 'android:3',
            label: 'Speaker',
            default: false,
            channels: 2,
            sampleRate: 48_000,
          },
        ],
      };
    };
    const refused = nativePlaybackEligibility(
      androidEntry(),
      doc(),
      true,
      'android',
      unmarked('android'),
    );
    expect(refused.eligible).toBe(false);
    expect(refused.reason).toContain('no native output route');

    // And the same list WITH the speaker marked is accepted — otherwise this
    // test would pass against a build that refused every route.
    const marked = unmarked('android');
    expect(
      nativePlaybackEligibility(androidEntry(), doc(), true, 'android', {
        ...marked,
        outputs: marked.outputs.map(output =>
          output.uid === 'android:3' ? { ...output, default: true } : output,
        ),
      }).eligible,
    ).toBe(true);
  });

  it('is opt-in, exact-platform and full-matrix capable across stems and added lanes', () => {
    const cap = capability();
    expect(
      nativePlaybackEligibility(entry(), doc(), false, 'ios', cap).eligible,
    ).toBe(false);
    expect(
      nativePlaybackEligibility(entry(), doc(), true, 'android', cap).eligible,
    ).toBe(false);
    expect(
      nativePlaybackEligibility(
        androidEntry(),
        doc(),
        true,
        'android',
        capability(0, 'unloaded', 0, 'android'),
      ).eligible,
    ).toBe(true);
    const custom = [
      {
        id: 'custom-x',
        label: 'X',
        color: '#ffffff',
        file: 'stems/custom-x.mp3',
      },
    ];
    expect(
      nativePlaybackEligibility(
        entry(),
        doc(),
        true,
        'android',
        capability(0, 'unloaded', 0, 'android'),
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(
        entry({ transpose: 2 }),
        doc({ transpose: 2 }),
        true,
        'ios',
        cap,
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(
        entry({
          metronome: { click: true, countInBars: 0, volume: 0.7, accent: true },
        }),
        doc({
          metronome: { click: true, countInBars: 0, volume: 0.7, accent: true },
        }),
        true,
        'ios',
        cap,
      ).eligible,
    ).toBe(false);
    const wavFlacOnly = {
      ...cap,
      mediaCodec: {
        abiVersion: 1 as const,
        formatMask: 0x003,
        dynamicallyLinkedFfmpeg: false,
        runtimeVersion: '',
        capabilityTag: 'singz-prepared-audio-fd-wav-flac-v1',
      },
    };
    expect(
      nativePlaybackEligibility(
        entry({ custom }),
        doc({ custom }),
        true,
        'ios',
        wavFlacOnly,
      ).reason,
    ).toMatch(/does not support \.mp3/i);
    // Every binary since zcore's native MP3 decoder: no FFmpeg, and an MP3
    // lane (an unsplit phone-added song, a custom track) plays natively.
    const nativeMp3 = {
      ...cap,
      mediaCodec: {
        abiVersion: 1 as const,
        formatMask: 0x007,
        dynamicallyLinkedFfmpeg: false,
        runtimeVersion: '',
        capabilityTag: 'singz-prepared-audio-fd-wav-flac-mp3-v2',
      },
    };
    expect(
      nativePlaybackEligibility(
        entry({ custom }),
        doc({ custom }),
        true,
        'ios',
        nativeMp3,
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(
        entry({ custom: [{ ...custom[0], file: 'stems/custom-x.m4a' }] }),
        doc({ custom: [{ ...custom[0], file: 'stems/custom-x.m4a' }] }),
        true,
        'ios',
        nativeMp3,
      ).reason,
    ).toMatch(/does not support \.m4a/i);
    expect(
      nativePlaybackEligibility(legacyOnlyEntry(), legacyOnlyEntry().doc, true, 'ios', cap)
        .eligible,
    ).toBe(false);
    const cueBeat = {
      beats: [0, 0.5, 1, 1.5],
      bpm: 120,
      beatsPerBar: 4,
      downbeat: 0,
      source: 'manual' as const,
    };
    expect(
      nativePlaybackEligibility(
        entry({
          beat: cueBeat,
          metronome: {
            click: true,
            countInBars: 1,
            volume: 0.7,
            accent: true,
          },
        }),
        doc({
          beat: cueBeat,
          metronome: {
            click: true,
            countInBars: 1,
            volume: 0.7,
            accent: true,
          },
        }),
        true,
        'ios',
        cap,
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(
        entry({
          metronome: {
            click: false,
            countInBars: 2,
            volume: 0.4,
            accent: false,
          },
        }),
        doc({
          metronome: {
            click: false,
            countInBars: 2,
            volume: 0.4,
            accent: false,
          },
        }),
        true,
        'ios',
        cap,
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(
        entry({ custom }),
        doc({ custom }),
        true,
        'ios',
        cap,
      ).eligible,
    ).toBe(true);
    expect(
      nativePlaybackEligibility(entry(), doc(), true, 'ios', cap).eligible,
    ).toBe(true);
  });

  it.each(['ios', 'android'] as const)(
    'materializes added lanes for %s without leaking display metadata into the strict bridge schema',
    async platform => {
      const h = harness({ platform });
      const custom = [{
        id: 'custom-harmony',
        label: 'Harmony',
        color: '#c7e06a',
        file: 'stems/custom-harmony.mp3',
      }];
      const projectEntry = entry({ custom });
      h.native.status
        .mockResolvedValueOnce(capability(0, 'unloaded', 0, platform))
        .mockResolvedValueOnce(capability(1, 'prepared', 0, platform));

      const project = await h.load(projectEntry);
      const request = h.prepareRequests[0] as {
        lanes: Array<Record<string, unknown>>;
      };

      expect(request.lanes).toEqual(
        expect.arrayContaining([
          {
            id: 'custom-harmony',
            path: '/app/stems/custom-harmony.mp3',
            gain: 1,
            muted: false,
            solo: false,
          },
        ]),
      );
      expect(request.lanes.find(lane => lane.id === 'custom-harmony')).not.toHaveProperty(
        'label',
      );
      expect(project.stems).toEqual([]);
      expect(h.legacyLoad).not.toHaveBeenCalled();
      await project.nativePlayback?.unload('custom lane test cleanup');
    },
  );
});

/**
 * Two ways a song used to lose its graph. Backgrounding the app and reaching
 * the last bar both ran a full stop+unload, which released the decoded lanes
 * and zeroed the playhead: the singer came back to a six-stem re-decode, a
 * count-in they had not asked for, and the top of the song.
 */
describe('iOS Phase 4B parking instead of tearing down', () => {
  /** Report the transport as the core reports it once a song has run out. */
  const reportCompleted = (
    h: ReturnType<typeof harness>,
    generation: number,
    options: { loop?: { start: number; end: number } } = {},
  ): { seek(): void } => {
    let seekCount = 0;
    let frame = 96_000;
    // Wrap the harness's own lifecycle rather than replacing it: generation
    // and state have to stay truthful, or a later prepare in the same test
    // is rejected as inconsistent before it reaches what is being asserted.
    const lifecycle = h.native.status.getMockImplementation()!;
    h.native.status.mockImplementation(async () => {
      const base = await lifecycle();
      if (base.session.generation !== generation) return base;
      return {
        ...base,
        session: {
          ...base.session,
          transportState: 'completed',
          renderedProjectFrame: frame,
          audibleProjectFrame: frame,
          durationFrames: 96_000,
          seekCount,
          ...(options.loop
            ? {
                loopEnabled: true,
                loopStartFrame: options.loop.start,
                loopEndFrame: options.loop.end,
              }
            : {}),
        },
      } as never;
    });
    // The core applies a queued seek at its next callback and publishes the
    // receipt; without that the restart below would resume from the old
    // frame and the song would end again on the spot.
    return {
      seek: () => {
        seekCount++;
        frame = options.loop?.start ?? 0;
      },
    };
  };

  /** A started handle polls its status on a real interval; leaving one alive
   *  keeps jest's event loop open long after the assertions are done. */
  const open: Array<{ unload(reason: string): Promise<void> }> = [];
  afterEach(async () => {
    while (open.length > 0) await open.pop()!.unload('test complete');
  });

  const started = async (h: ReturnType<typeof harness>) => {
    const project = await h.load();
    const handle = project.nativePlayback!;
    open.push(handle);
    await handle.start();
    h.calls.length = 0;
    return handle;
  };

  it('polls fast through a count-in and relaxes once it is over', async () => {
    /* The count-in DOTS are the one telemetry display projection cannot
       smooth: countInStatus only ever takes a non-null value on a telemetry
       read, and during pre-roll
       `advancing` is false so projected() deliberately refuses to advance it.
       So the dots sample the poll grid, and at the ordinary rate a two-bar
       count-in at 180 bpm would light 1,2,3,4,5,7,8 — the sixth never
       appearing. Pre-roll therefore keeps the fast rate.

       This is the only test that drives the real setInterval path; everything
       else calls coordinator.pollHandle directly, so the rate and the re-arm
       were unguarded. Fake timers are scoped to this test alone. */
    const h = harness();
    const handle = (await started(h)) as unknown as {
      startPolling: () => void
      stopPolling: () => void
    };
    const poll = jest
      .spyOn(h.coordinator, 'pollHandle')
      .mockResolvedValue(undefined);
    jest.useFakeTimers();
    try {
      handle.startPolling();
      expect(poll).toHaveBeenCalledTimes(1); // the immediate read

      // Armed FAST, because a start cannot yet know whether it has a count-in.
      jest.advanceTimersByTime(NATIVE_PRE_ROLL_POLL_MS);
      expect(poll).toHaveBeenCalledTimes(2);

      // That first tick found no count-in and relaxed to the ordinary rate,
      // so the next one is NOT due yet. An interval never changes itself;
      // this is the re-arm doing it.
      jest.advanceTimersByTime(NATIVE_PRE_ROLL_POLL_MS);
      expect(poll).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(
        NATIVE_TELEMETRY_POLL_MS - NATIVE_PRE_ROLL_POLL_MS
      );
      expect(poll).toHaveBeenCalledTimes(3);
    } finally {
      handle.stopPolling();
      jest.useRealTimers();
      poll.mockRestore();
    }
  });

  it('iOS keeps rendering in the background rather than releasing the graph', async () => {
    const h = harness();
    const handle = await started(h);

    await h.coordinator.parkForBackground('app backgrounded');

    expect(h.native.stop).not.toHaveBeenCalled();
    expect(h.native.unload).not.toHaveBeenCalled();
    // iOS declares the audio background mode, so nothing is even paused.
    expect(h.calls).toHaveLength(0);
    expect(handle.snapshot().phase).toBe('playing');
  });

  it('Android parks paused in place, keeping the decoded graph, and holds the stream', async () => {
    const h = harness({ platform: 'android' });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    h.calls.length = 0;

    await h.coordinator.parkForBackground('app backgrounded');

    // Pause the transport, then hold the stream: no stop, no unload, and no
    // silence rendered through the graph behind the home screen.
    expect(h.calls).toEqual([
      `native.transport:${generation}:pause`,
      `native.suspendOutput:${generation}`,
    ]);
    expect(h.native.stop).not.toHaveBeenCalled();
    expect(h.native.unload).not.toHaveBeenCalled();

    // Play on return lets the SAME stream go before the transport resumes —
    // no reopen, no restart, no rebuild.
    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toEqual([
      `native.resumeOutput:${generation}`,
      `native.transport:${generation}:resume`,
    ]);
    expect(h.native.openOutput).toHaveBeenCalledTimes(1);
    expect(h.native.start).toHaveBeenCalledTimes(1);

    // Released is released: a second Play cycle holds and releases again,
    // never releases twice.
    h.calls.length = 0;
    await h.coordinator.parkForBackground('app backgrounded again');
    await handle.start();
    expect(h.calls).toEqual([
      `native.transport:${generation}:pause`,
      `native.suspendOutput:${generation}`,
      `native.resumeOutput:${generation}`,
      `native.transport:${generation}:resume`,
    ]);
  });

  /** A running session whose transport is paused: what a release's one read
   *  sees after a hold that began paused. */
  const pausedStatus = (generation: number): NativePlaybackCapability => {
    const base = capability(generation, 'running');
    return { ...base, session: { ...base.session, transportState: 'paused' } };
  };

  it.each(['playing', 'pre-roll'] as const)(
    'reconciles a refused Resume when the exact native generation is already %s',
    async transportState => {
      const h = harness();
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      await handle.pause();
      h.native.transport.mockResolvedValueOnce({
        ...result(generation, 'running', false),
        error: 'invalid-state', message: 'Native playback is not paused',
      });
      const base = capability(generation, 'running');
      h.native.session.mockResolvedValueOnce({ ...base.session, transportState });

      await expect(handle.start()).resolves.toEqual({ kind: 'started' });
      expect(handle.snapshot().phase).toBe('playing');
      expect(h.native.start).toHaveBeenCalledTimes(1);
      expect(h.native.unload).not.toHaveBeenCalled();
    },
  );

  it.each(['paused', 'terminal', 'stale', 'unavailable', 'read-failed', 'host-failure'])(
    'does not hide a refused Resume with %s native state',
    async reason => {
      const h = harness();
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      await handle.pause();
      h.native.transport.mockResolvedValueOnce({
        ...result(generation, 'running', false),
        error: reason === 'host-failure' ? 'host-failure' : 'invalid-state',
        message: 'resume refused',
      });
      const base = capability(generation, 'running');
      if (reason === 'read-failed') h.native.session.mockRejectedValueOnce(new Error('offline bridge'));
      else h.native.session.mockResolvedValueOnce({
        ...base.session,
        ...(reason === 'paused' ? { transportState: 'paused' as const } : {}),
        ...(reason === 'terminal' ? { state: 'terminal', terminalReason: 'device-lost' } : {}),
        ...(reason === 'stale' ? { generation: generation + 1 } : {}),
        ...(reason === 'unavailable' ? { transportTelemetryQuality: 'unavailable' as const } : {}),
      });
      await expect(handle.start()).resolves.toEqual({ kind: 'failed', error: 'resume refused' });
    },
  );

  it('a song paused before the background is held too, and coming back releases it', async () => {
    const h = harness({ platform: 'android' });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    await handle.pause();
    h.calls.length = 0;

    // Pause, then home: nothing to pause, and the stream is held all the same.
    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toEqual([`native.suspendOutput:${generation}`]);

    // Back in the foreground: the hold goes at once, not at the next Play —
    // a preview click or a seek would otherwise queue into a stream that
    // renders nothing until then. The release reads the core once as it
    // re-arms the poll; what it reads is the paused transport it held.
    h.calls.length = 0;
    h.native.status.mockResolvedValueOnce(pausedStatus(generation));
    await h.coordinator.releaseHeldStream('app foregrounded');
    expect(h.calls).toEqual([`native.resumeOutput:${generation}`]);

    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);

    // Nothing held, nothing to release.
    h.calls.length = 0;
    await h.coordinator.releaseHeldStream('again');
    expect(h.calls).toEqual([]);
  });

  it('a focus loss during the hold: the refused release reads the core once, and Play starts fresh', async () => {
    // Measured on the POCO (focus-loss-android.cjs, window 3): home, a focus
    // loss while held, back — the bridge had retired the generation, the
    // release was refused "Android audio focus is not owned", and Play was
    // refused the same way until the held-rate poll, ten seconds apart, read
    // the core. The refusal reads it at once now.
    const h = harness({ platform: 'android', swapCapable: true });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toContain(`native.suspendOutput:${generation}`);
    // What the bridge answers once fail-closed has run: the release refused,
    // the session unloaded.
    h.native.resumeOutput!.mockResolvedValueOnce(result(generation, 'running', false));
    h.native.status.mockResolvedValueOnce(capability(generation, 'unloaded'));
    await h.coordinator.releaseHeldStream('app foregrounded');
    expect(handle.snapshot()).toMatchObject({ phase: 'stopped' });
    expect(handle.snapshot().error).toMatch(/audio focus/);
    // A stopped generation holds nothing — the mark must not outlive it, or
    // every later seam is refused.
    expect((handle as unknown as { streamHeldGeneration: number }).streamHeldGeneration).toBe(0);
    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toContain(`native.prepare:${generation + 1}`);
    expect(h.calls).not.toContain(`native.resumeOutput:${generation}`);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: generation + 1 });
    await handle.stop('focus loss during hold test complete');
  });

  it('releasing a held stream puts the poll back at its rate at once', async () => {
    const h = harness({ platform: 'android', syncClock: true });
    const handle = (await started(h)) as unknown as {
      startPolling: () => void;
      stopPolling: () => void;
      pause: () => Promise<unknown>;
    };
    await handle.pause();
    await h.coordinator.parkForBackground('app backgrounded');
    const poll = jest.spyOn(h.coordinator, 'pollHandle').mockResolvedValue(undefined);
    jest.useFakeTimers();
    try {
      handle.startPolling();
      expect(poll).toHaveBeenCalledTimes(1);
      // Held: the first tick re-arms at the held rate without reading.
      jest.advanceTimersByTime(NATIVE_TELEMETRY_IDLE_POLL_MS);
      expect(poll).toHaveBeenCalledTimes(1);
      // Foreground: the release reads once and re-arms at the idle rate —
      // not at the next held tick, up to ten seconds away.
      await h.coordinator.releaseHeldStream('app foregrounded');
      expect(poll).toHaveBeenCalledTimes(2);
      jest.advanceTimersByTime(NATIVE_TELEMETRY_IDLE_POLL_MS);
      expect(poll).toHaveBeenCalledTimes(3);
    } finally {
      handle.stopPolling();
      jest.useRealTimers();
      poll.mockRestore();
    }
  });

  it('a foreground flip during the park leaves nothing held in the foreground', async () => {
    const h = harness({ platform: 'android' });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    // The app comes back while the park's pause is still in flight: the
    // release runs first (nothing held yet), and the park must then NOT hold
    // a stream the singer is looking at.
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'pause') await h.coordinator.releaseHeldStream('app foregrounded');
      return result(next, 'running');
    });
    h.calls.length = 0;

    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toEqual([`native.transport:${generation}:pause`]);
    expect(h.native.suspendOutput).not.toHaveBeenCalled();
  });

  it('a foreground flip during the hold itself lets the stream go at once', async () => {
    const h = harness({ platform: 'android' });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    // The flip lands during the hold's own bridge round trip: the foreground
    // release finds nothing held yet, so the hold has to undo itself.
    h.native.suspendOutput!.mockImplementationOnce(async (next: number) => {
      h.calls.push(`native.suspendOutput:${next}`);
      await h.coordinator.releaseHeldStream('app foregrounded');
      return result(next, 'running');
    });
    h.calls.length = 0;

    // The release inside the flip reads the core once: the paused transport.
    h.native.status.mockResolvedValueOnce(pausedStatus(generation));
    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toEqual([
      `native.transport:${generation}:pause`,
      `native.suspendOutput:${generation}`,
      `native.resumeOutput:${generation}`,
    ]);
    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);
  });

  it('a host that cannot hold the stream keeps rendering, and Play needs no release', async () => {
    const h = harness({ platform: 'android', refuseStreamHold: true });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    h.calls.length = 0;

    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toEqual([
      `native.transport:${generation}:pause`,
      `native.suspendOutput:${generation}`,
    ]);
    expect(handle.snapshot().phase).toBe('paused');

    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);
  });

  it('an older native build without the hold parks exactly as before', async () => {
    const h = harness({ platform: 'android', noStreamHold: true });
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    h.calls.length = 0;

    await h.coordinator.parkForBackground('app backgrounded');
    expect(h.calls).toEqual([`native.transport:${generation}:pause`]);

    h.calls.length = 0;
    await handle.start();
    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);
  });

  it('the end of a song parks at the end and keeps every decoded lane', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    reportCompleted(h, generation);

    await h.coordinator.pollHandle(handle as never);

    expect(h.calls).toEqual([`native.transport:${generation}:pause`]);
    expect(h.native.unload).not.toHaveBeenCalled();
    expect(handle.snapshot()).toMatchObject({
      phase: 'paused',
      positionSec: 2,
    });

    // Every later poll still reports completed; the park is issued once, not
    // once per telemetry tick for as long as the song sits on screen — and each
    // of those polls must keep calling the transport parked. Reporting it as
    // stopped is what let Play resume straight into the end of the song.
    await h.coordinator.pollHandle(handle as never);
    await h.coordinator.pollHandle(handle as never);
    expect(h.calls).toEqual([`native.transport:${generation}:pause`]);
    expect(handle.snapshot()).toMatchObject({
      phase: 'paused',
      positionSec: 2,
    });
  });

  it('Play on a song parked at its end seeks to the top before resuming', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    const core = reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek') core.seek();
      return result(next, 'running');
    });
    h.calls.length = 0;

    await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });

    // Seek first, then resume: a seek while paused stays paused and resume()
    // only continues a paused transport, so resuming first would end the
    // song again on the next block. No re-prepare — the graph was never
    // released.
    expect(h.calls).toEqual([
      `native.transport:${generation}:seek`,
      `native.transport:${generation}:resume`,
    ]);
    expect(h.native.prepare).toHaveBeenCalledTimes(1);
    expect(
      h.native.transport.mock.calls.at(-2)?.[1],
    ).toMatchObject({ kind: 'seek', projectFrame: 0 });
  });

  describe('Play at the end of a song does not wait behind a paused-screen render for its seek', () => {
    /* A lone seek's receipt was read ~66 ms after it was dispatched on every
       build, where one iOS callback is 10 ms. The seek forces a notify on a
       paused screen (a full player re-render) and the receipt wait's timer is
       queued behind it, so Play at the end now holds notifications from before
       its seek until after its resume, and the synchronous-clock path asks
       for the receipt every 4 ms. These tests drive the whole press on fake
       timers: the core "applies" each seek RECEIPT_MS after it is dispatched,
       and every dispatch is stamped with the fake time and the number of
       notifications the screen has been sent so far. */
    const RECEIPT_MS = 5;
    // The clock is read at 0, 4 and 8 ms after the seek returns; the 5 ms
    // receipt is found on the third read. A 15 ms grid would resume at 15.
    const RESUME_WITHIN_MS = 8;

    type Stamp = { kind: string; at: number; notified: number };

    const parkedAtEnd = async (
      options: { syncClock: boolean; platform?: 'ios' | 'android' },
    ) => {
      const h = harness(options);
      const handle = await started(h);
      // The handle's own telemetry poll is a real interval; nothing in these
      // tests may wake it.
      (handle as unknown as { stopPolling(): void }).stopPolling();
      const generation = handle.snapshot().generation;
      const core = reportCompleted(h, generation);
      const clockAtEnd = {
        generation,
        transportState: 'paused',
        renderedProjectFrame: 96_000,
        continuousFrame: 96_000,
        remainingPreRollFrames: 0,
        seekCount: 0,
        ageMs: 0,
      };
      h.setPositionNow(clockAtEnd);
      await h.coordinator.pollHandle(handle as never);
      expect(handle.snapshot().phase).toBe('paused');

      const stamps: Stamp[] = [];
      let notified = 0;
      const unsubscribe = handle.subscribe(() => {
        notified++;
      });
      let applied = 0;
      const dispatch = async (next: number, command: { kind: string }) => {
        h.calls.push(`native.transport:${next}:${command.kind}`);
        stamps.push({ kind: command.kind, at: Date.now(), notified });
        if (command.kind === 'seek')
          setTimeout(() => {
            applied++;
            core.seek();
            h.setPositionNow({
              ...clockAtEnd,
              renderedProjectFrame: 0,
              continuousFrame: 0,
              seekCount: applied,
            });
          }, RECEIPT_MS);
        return result(next, 'running');
      };
      h.native.transport.mockImplementation(dispatch);
      return {
        h,
        handle,
        stamps,
        notifiedNow: () => notified,
        /** Put the transport back to answering, for the checks after a
         *  failure. */
        answer: () => h.native.transport.mockImplementation(dispatch),
        done: unsubscribe,
      };
    };
    type ParkedSong = Awaited<ReturnType<typeof parkedAtEnd>>;

    /** Run one press on fake time, `ms` of it, and say when it settled. */
    const press = async (
      song: ParkedSong,
      singer: (handle: ParkedSong['handle']) => Promise<unknown>,
      ms = 40,
    ) => {
      jest.useFakeTimers();
      try {
        const settled = singer(song.handle);
        await jest.advanceTimersByTimeAsync(ms);
        const outcome = await settled;
        return { outcome, notifiedAtSettle: song.notifiedNow() };
      } finally {
        jest.useRealTimers();
      }
    };
    const play = (handle: ParkedSong['handle']) => handle.start();
    /** The driver's restart row: `b.seek(0); b.play();`, neither awaited — the
     *  park mark clears only after the seek's dispatch returns, so Play still
     *  finds the song parked and holds before the first seek's forced notify. */
    const seekThenPlay = (handle: ParkedSong['handle']) => {
      const seek = handle.seek(0);
      return Promise.all([seek, handle.start()]).then(([, outcome]) => outcome);
    };

    const stampsOf = (song: ParkedSong, kind: string) =>
      song.stamps.filter(stamp => stamp.kind === kind);

    describe.each([
      ['iOS', 'ios'],
      ['Android', 'android'],
    ] as const)('%s, on the synchronous clock', (_label, platform) => {
      it('Play alone: no notification between the seek and the resume, exactly one after', async () => {
        const song = await parkedAtEnd({ syncClock: true, platform });
        const { outcome, notifiedAtSettle } = await press(song, play);

        expect(outcome).toEqual({ kind: 'started' });
        expect(song.stamps.map(stamp => stamp.kind)).toEqual(['seek', 'resume']);
        const [seek, resume] = song.stamps;
        expect(resume.notified - seek.notified).toBe(0);
        expect(notifiedAtSettle - resume.notified).toBe(1);
        expect(song.handle.snapshot().phase).toBe('playing');
        song.done();
      });

      it('Play alone: the resume goes out within 8 ms of the seek, and not before its receipt', async () => {
        const song = await parkedAtEnd({ syncClock: true, platform });
        await press(song, play);

        const [seek, resume] = song.stamps;
        // The wait itself is kept: a resume ahead of the receipt would queue
        // behind a seek the callback has not taken.
        expect(resume.at - seek.at).toBeGreaterThanOrEqual(RECEIPT_MS);
        expect(resume.at - seek.at).toBeLessThanOrEqual(RESUME_WITHIN_MS);
        song.done();
      });

      it('seek then Play: no notification between the first seek and the resume, exactly one after', async () => {
        const song = await parkedAtEnd({ syncClock: true, platform });
        const { outcome, notifiedAtSettle } = await press(song, seekThenPlay);

        expect(outcome).toMatchObject({ kind: 'started' });
        const [firstSeek] = stampsOf(song, 'seek');
        const [resume] = stampsOf(song, 'resume');
        expect(stampsOf(song, 'resume')).toHaveLength(1);
        expect(resume.notified - firstSeek.notified).toBe(0);
        expect(notifiedAtSettle - resume.notified).toBe(1);
        song.done();
      });

      it('seek then Play: the resume goes out within 8 ms of the first seek', async () => {
        const song = await parkedAtEnd({ syncClock: true, platform });
        await press(song, seekThenPlay);

        const [firstSeek] = stampsOf(song, 'seek');
        const [resume] = stampsOf(song, 'resume');
        expect(resume.at - firstSeek.at).toBeGreaterThanOrEqual(RECEIPT_MS);
        expect(resume.at - firstSeek.at).toBeLessThanOrEqual(RESUME_WITHIN_MS);
        song.done();
      });
    });

    it('keeps the bridge path on its 15 ms grid: no synchronous clock, no faster poll', async () => {
      const song = await parkedAtEnd({ syncClock: false });
      const { outcome, notifiedAtSettle } = await press(song, play);

      expect(outcome).toEqual({ kind: 'started' });
      const [seek, resume] = song.stamps;
      // Reads at 0 and 15 ms: the 5 ms receipt is found on the second.
      expect(resume.at - seek.at).toBe(15);
      // The hold is the same on either path.
      expect(resume.notified - seek.notified).toBe(0);
      expect(notifiedAtSettle - resume.notified).toBe(1);
      song.done();
    });

    it('releases the hold when the seek itself restarted the transport and no resume is sent', async () => {
      // Scrubbed to the very end: the core parks as Completed, so the seek
      // moves it straight back to Playing and the resume is refused as
      // invalid-state — Play returns on the telemetry the receipt wait read.
      const h = harness();
      const handle = await started(h);
      (handle as unknown as { stopPolling(): void }).stopPolling();
      const generation = handle.snapshot().generation;
      const core = reportCompleted(h, generation);
      let advancing = false;
      h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
        h.calls.push(`native.transport:${next}:${command.kind}`);
        if (command.kind === 'pause')
          return { ...result(next, 'running', false), error: 'invalid-state' as const };
        if (command.kind === 'seek') {
          core.seek();
          advancing = true;
        }
        return result(next, 'running');
      });
      await h.coordinator.pollHandle(handle as never);
      h.native.status.mockImplementation(async () => {
        const base = capability(generation, 'running', advancing ? 0 : 96_000, 'ios');
        return {
          ...base,
          session: {
            ...base.session,
            transportState: advancing ? 'playing' : 'completed',
            seekCount: advancing ? 1 : 0,
          },
        } as never;
      });
      let notified = 0;
      const unsubscribe = handle.subscribe(() => {
        notified++;
      });
      h.calls.length = 0;

      await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });
      expect(h.calls).toEqual([`native.transport:${generation}:seek`]);
      expect(notified).toBeGreaterThan(0);

      const before = notified;
      await handle.seek(1);
      expect(notified).toBeGreaterThan(before);
      unsubscribe();
    });

    describe('the hold is released when the press fails', () => {
      /** Whatever the screen is told after a failed press, the next change
       *  must reach it at once: a hold left behind swallows every later
       *  notification of the handle. */
      const screenStillHearsTheHandle = async (song: ParkedSong) => {
        song.answer();
        const before = song.notifiedNow();
        await song.handle.seek(1);
        expect(song.notifiedNow()).toBeGreaterThan(before);
      };

      it('when the seek throws', async () => {
        const song = await parkedAtEnd({ syncClock: true });
        song.h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
          song.stamps.push({ kind: command.kind, at: Date.now(), notified: song.notifiedNow() });
          if (command.kind === 'seek') throw new Error('injected seek failure');
          return result(next, 'running');
        });
        const { outcome } = await press(song, play);

        expect(outcome).toMatchObject({ kind: 'failed' });
        expect(song.stamps.map(stamp => stamp.kind)).toEqual(['seek']);
        await screenStillHearsTheHandle(song);
        song.done();
      });

      it('when the resume throws', async () => {
        const song = await parkedAtEnd({ syncClock: true });
        const answering = song.h.native.transport.getMockImplementation()!;
        song.h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
          if (command.kind === 'resume') {
            song.stamps.push({ kind: 'resume', at: Date.now(), notified: song.notifiedNow() });
            throw new Error('injected resume failure');
          }
          return answering(next, command);
        });
        const { outcome } = await press(song, play);

        expect(outcome).toMatchObject({ kind: 'failed' });
        expect(song.stamps.map(stamp => stamp.kind)).toEqual(['seek', 'resume']);
        await screenStillHearsTheHandle(song);
        song.done();
      });
    });
  });

  it('an ordinary pause after a restart resumes in place, not from the top', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    const core = reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek') core.seek();
      return result(next, 'running');
    });
    await handle.start();

    // The song is playing again from the top. A pause now is an ordinary
    // pause; resuming it must continue where the singer stopped, and never
    // jump back to the start because the song once reached its end.
    h.native.status.mockImplementation(async () => {
      const base = capability(generation, 'running', 24_000, 'ios');
      return {
        ...base,
        session: { ...base.session, transportState: 'paused', seekCount: 1 },
      } as never;
    });
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().phase).toBe('paused');
    h.calls.length = 0;

    await handle.start();

    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);
  });

  it('handing the output to Train remembers the playhead for the next Play', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    // Genuinely mid-song: the fixture runs to 96_000 frames, so a cursor
    // there would be its END and would prove the opposite of the point.
    h.native.status.mockImplementation(async () =>
      capability(generation, 'running', 48_000, 'ios'),
    );
    await h.coordinator.pollHandle(handle as never);

    await h.coordinator.stopForOwnership(
      'vocal training requested audio ownership',
    );
    await handle.start();

    // Train genuinely needs the device, so this path does stop. What it must
    // not do is forget where the singer was: coming back used to restart the
    // song from its top, with a count-in nobody asked for.
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).toMatchObject({
      preparedStartProjectFrame: 48_000,
    });
  });

  it('Play restarts a song the singer had scrubbed to its very end', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    const core = reportCompleted(h, generation);
    // Scrubbing to the end parks the core as Completed, not Paused, so it
    // refuses the end-of-song pause and the later seek resumes it by itself.
    let advancing = false;
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'pause')
        return { ...result(next, 'running', false), error: 'invalid-state' as const };
      if (command.kind === 'seek') {
        core.seek();
        advancing = true;
      }
      if (command.kind === 'resume' && advancing)
        return { ...result(next, 'running', false), error: 'invalid-state' as const };
      return result(next, 'running');
    });
    await h.coordinator.pollHandle(handle as never);
    h.native.status.mockImplementation(async () => {
      const base = capability(generation, 'running', advancing ? 0 : 96_000, 'ios');
      return {
        ...base,
        session: {
          ...base.session,
          transportState: advancing ? 'playing' : 'completed',
          seekCount: advancing ? 1 : 0,
        },
      } as never;
    });
    h.calls.length = 0;

    await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });

    expect(h.calls).toEqual([`native.transport:${generation}:seek`]);
  });

  it('scrubbing back after the song ended keeps the singer where they scrubbed', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    const core = reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek') core.seek();
      return result(next, 'running');
    });

    // The song ran out, and the singer drags the scrub bar back — or taps a
    // lyric line, or presses back-5s; all three land here. The fixture song
    // is two seconds long, so one second is genuinely mid-song.
    await handle.seek(1);
    h.calls.length = 0;

    await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });

    // Play must continue from where they scrubbed. Restarting the song is
    // for a transport still sitting at its end, and this one is not.
    expect(h.calls).toEqual([`native.transport:${generation}:resume`]);
  });

  it('says so in the log when the core never confirms the restart seek', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp') lines.push(entry.line);
    });
    try {
      const h = harness();
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      // A core that takes the seek but never renders a block: seekCount
      // never advances, so the receipt this restart waits on never arrives.
      reportCompleted(h, generation);
      await h.coordinator.pollHandle(handle as never);

      // Play proceeds anyway, deliberately: the resume queues behind the
      // seek in the core's mailbox and plays from the top the moment a block
      // renders, so a condition that heals itself is not worth showing the
      // singer an error for.
      await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });

      // A callback that has not drained the seek in this long is not
      // draining anything, so the restart is silent for now. Nothing here can
      // fix that, but a field log is the only evidence there is, and it must
      // be able to tell this apart from Play simply being ignored.
      expect(
        lines.filter(line => line.startsWith('seek receipt did not arrive')),
      ).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  }, 10_000);

  it('times a rebuilt graph from the rebuild, not from the last Play tap', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp') lines.push(entry.line);
    });
    try {
      const h = harness();
      const handle = await started(h);
      // Four minutes of singing before the key slider moves.
      (handle as unknown as { startRequestedAt: number }).startRequestedAt =
        Date.now() - 240_000;
      lines.length = 0;
      // Keep the harness's own lifecycle (generation and state must stay
      // truthful through prepare) and only make the callback audible, so the
      // rebuilt graph reports a presentation estimate of its own.
      const lifecycle = h.native.status.getMockImplementation()!;
      h.native.status.mockImplementation(async () => {
        const base = await lifecycle();
        return {
          ...base,
          session: { ...base.session, audibleFrames: 48_000 },
        };
      });
      // Make the rebuild itself cost something measurable. The silence the
      // singer hears starts when the old graph goes, not when the new one is
      // ready, so the stamp has to cover the prepare as well.
      const prepare = h.native.prepare.getMockImplementation()!;
      h.native.prepare.mockImplementation(async (next, request) => {
        await new Promise(resolve => setTimeout(resolve, 60));
        return prepare(next, request);
      });

      // Grid-less count-in only: a native click would demand a beat grid,
      // and the meter is not what this test is about.
      await rebuildNativePlaybackCues(handle, null, {
        click: false,
        countInBars: 2,
        volume: 0.25,
        accent: false,
      });
      await until(() =>
        lines.some(line => line.startsWith('presentation counter first observed')),
      );

      const audible = lines.find(line =>
        line.startsWith('presentation counter first observed'),
      )!;
      // The presentation estimate became positive after the REBUILD. Timing it from
      // the last Play tap instead would print the four minutes of singing
      // that preceded it, making every pitch change read as a stall to
      // whoever opens the log — the one thing these numbers exist to prevent.
      const stamp = /· ((?:\d+(?:\.\d+)? s)|(?:\d+ ms)) after Play/.exec(
        audible,
      );
      expect(stamp).not.toBeNull();
      const [value, unit] = stamp![1].split(' ');
      const seconds = unit === 's' ? Number(value) : Number(value) / 1000;
      expect(seconds).toBeLessThan(5);
      // And it covers the rebuild's own cost: stamping at the moment the new
      // graph starts instead would report a few milliseconds and hide the
      // gap the singer actually heard.
      expect(seconds).toBeGreaterThanOrEqual(0.05);
    } finally {
      unsubscribe();
    }
  });

  it('Play after a pitch change made at the end of a song still restarts it', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);

    // A rebuild re-prepares AT the parked frame and starts a fresh mark, so
    // the mark alone cannot see that the playhead is still at the end. A
    // plain resume there is ended again by the callback's next block and is
    // silent, which reads to the singer as Play doing nothing once.
    await rebuildNativePlaybackCues(handle, null, {
      click: false,
      countInBars: 2,
      volume: 0.25,
      accent: false,
    });
    const rebuilt = handle.snapshot().generation;
    let advancing = false;
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek') advancing = true;
      return result(next, 'running');
    });
    // Wrap the harness's lifecycle: with the count-in on (two bars above),
    // Play at the end is a restart — stop, park, prepare from the top with
    // the count-in, start — and the reads after it must follow the new
    // generation, not keep answering for the parked one.
    const lifecycle = h.native.status.getMockImplementation()!;
    h.native.status.mockImplementation(async () => {
      const base = await lifecycle();
      if (base.session.generation !== rebuilt) return base;
      const parked = capability(rebuilt, 'running', advancing ? 0 : 96_000, 'ios');
      return {
        ...parked,
        session: {
          ...parked.session,
          transportState: 'paused',
          seekCount: advancing ? 1 : 0,
        },
      } as never;
    });
    await h.coordinator.pollHandle(handle as never);
    h.calls.length = 0;

    await expect(handle.start()).resolves.toMatchObject({ kind: 'started' });

    // Legacy counts in on every Play, a Play at the end included: the song
    // restarts from the top through the count-in, not through a bare seek
    // and resume that skipped it.
    expect(h.calls).toEqual([
      `native.stop:${rebuilt}`,
      `native.unloadRetainingLanes:${rebuilt}`,
      `native.prepare:${rebuilt + 1}`,
      'legacy.unload',
      'legacy.suspend',
      `native.configure:${rebuilt + 1}`,
      `native.open:${rebuilt + 1}`,
      `native.start:${rebuilt + 1}`,
    ]);
    const request = h.prepareRequests.at(-1) as { playback: { transport: { countInAnchorSeconds?: number }; cues: { countInBars: number } } };
    expect(request).not.toHaveProperty('preparedStartProjectFrame');
    expect(request.playback.transport).not.toHaveProperty('countInAnchorSeconds');
    expect(request.playback.cues.countInBars).toBe(2);
    expect(handle.snapshot()).toMatchObject({ phase: 'playing', generation: rebuilt + 1 });
  });

  it('a rebuild taken at the end restores a parked graph, not a dormant one', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);

    await rebuildNativePlaybackCues(handle, null, {
      click: false,
      countInBars: 2,
      volume: 0.25,
      accent: false,
    });

    // Reading 'completed' as 'prepared' left the rebuilt graph with no output
    // open, sitting at the last frame: the next Play started it there, the
    // core's first callback flipped it to Completed, and the singer heard
    // nothing until a second tap. Restore it parked instead, and the
    // at-the-end rule above turns that Play into a restart.
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).toMatchObject({
      initialTransport: { state: 'paused' },
    });
  });

  it('a handoff at the very end is not remembered as a restart point', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    // The singer reaches the end and opens Train from there.
    h.native.status.mockImplementation(async () =>
      capability(generation, 'running', 96_000, 'ios'),
    );
    await h.coordinator.pollHandle(handle as never);

    await h.coordinator.stopForOwnership(
      'vocal training requested audio ownership',
    );
    await handle.start();

    // Remembering the end would prepare there and start Playing, and the
    // first callback would flip straight to Completed — silence. An ordinary
    // start from the top is the honest answer for a song that had finished.
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).not.toHaveProperty(
      'preparedStartProjectFrame',
    );
  });

  it('a seek the core refuses leaves the song parked at its end', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    reportCompleted(h, generation);
    await h.coordinator.pollHandle(handle as never);
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek')
        return { ...result(next, 'running', false), error: 'invalid-state' as const };
      return result(next, 'running');
    });

    // The scrub never landed, so the playhead never moved off the end and
    // Play must still restart. This pins the BEHAVIOUR, not the ordering of
    // the clear: the optimistic position adopt never runs on a throw either,
    // so the positional rule would answer the same way from the far side.
    await expect(handle.seek(1)).rejects.toThrow();
    h.calls.length = 0;
    await handle.start();

    expect(h.calls[0]).toBe(`native.transport:${generation}:seek`);
  });

  const countInFixtureMetronome = { click: true, countInBars: 1, volume: 0.5, accent: true } as const;
  const countInFixtureGrid: NonNullable<ProjectDoc['settings']['beat']> = {
    beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
    bpm: 120,
    beatsPerBar: 4,
    downbeat: 0,
    downbeats: [0, 4],
    source: 'manual',
  };

  it('lights each count-in dot on its own click beat, not on an even share of the runway', async () => {
    // A song whose first beat sits 0.3 s in: the four count-in clicks are at
    // −1.7, −1.2, −0.7 and −0.2 s before the landing (120 bpm), a 1.7 s
    // pre-roll. An even division lit the fourth dot at −0.425 s — 225 ms
    // before its click; the singer heard clicks and dots disagree.
    const offsetGrid: NonNullable<ProjectDoc['settings']['beat']> = {
      beats: [0.3, 0.8, 1.3, 1.8, 2.3, 2.8, 3.3, 3.8],
      bpm: 120,
      beatsPerBar: 4,
      downbeat: 0,
      downbeats: [0, 4],
      source: 'manual',
    };
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat: offsetGrid, metronome: countInFixtureMetronome }));
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    const preRoll = Math.round(1.7 * 48_000);
    const base = capability(generation, 'running', 0, 'ios');
    const latency = base.session.presentationLatencyFrames;
    h.native.status.mockImplementation(async () => ({
      ...base,
      session: {
        ...base.session,
        transportState: 'pre-roll',
        preRollFrames: preRoll,
        remainingPreRollFrames: preRoll,
        audibleProjectFrame: -preRoll,
        renderedProjectFrame: -preRoll + latency,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
      },
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await h.coordinator.pollHandle(handle as never);
    const at = (heardSec: number) => {
      const audible = Math.round(heardSec * 48_000);
      h.setPositionNow({
        generation,
        transportState: 'pre-roll',
        renderedProjectFrame: audible + latency,
        continuousFrame: preRoll + audible,
        remainingPreRollFrames: Math.max(0, -audible - latency),
        seekCount: 0,
        ageMs: 0,
      });
      return handle.clock().countIn;
    };
    expect(at(-1.7)).toMatchObject({ kind: 'beats', total: 4, done: 1, perBar: 4 });
    expect(at(-1.25)).toMatchObject({ done: 1 });
    expect(at(-1.15)).toMatchObject({ done: 2 });
    // The discriminating read: 0.25 s before the landing the third click has
    // sounded and the fourth has not. Even quarters said 4 here.
    expect(at(-0.25)).toMatchObject({ done: 3 });
    expect(at(-0.15)).toMatchObject({ done: 4 });
    await handle.stop('dot beats test complete');
  });

  it('tells the screen the song began, without waiting for the next poll', async () => {
    // Nothing else can tell it. The phase reaches 'playing' when the core
    // ACCEPTS the start — before its stream runs — and `playing` is read from
    // the clock at notification time, so that notification says "not
    // playing"; the next one is the telemetry poll a second later. The
    // transport button therefore stayed on Play with the song already
    // sounding: 1.26 s and 0.54 s, measured on the simulator.
    const h = harness({ swapCapable: true, syncClock: true })
    const project = await h.load(entry({ beat: countInFixtureGrid, metronome: countInFixtureMetronome }))
    const handle = project.nativePlayback!
    open.push(handle)
    const generation = handle.snapshot().generation
    // The poll keeps saying the transport is stopped — which is what a start
    // that has been accepted but whose stream has not run yet looks like — so
    // it can carry no news: only the synchronous clock knows it moved.
    const stopped = capability(generation, 'running', 0, 'ios')
    h.native.status.mockImplementation(async () => ({
      ...stopped,
      session: { ...stopped.session, transportState: 'stopped' }
    }) as never)
    await expect(handle.start()).resolves.toEqual({ kind: 'started' })
    let notifications = 0
    const unsubscribe = handle.subscribe(() => {
      notifications++
    })
    h.setPositionNow({
      generation,
      transportState: 'playing',
      renderedProjectFrame: 4_096,
      continuousFrame: 4_096,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0
    })
    await new Promise(resolve => setTimeout(resolve, 250))
    expect(notifications).toBeGreaterThan(0)
    expect(handle.clock().playing).toBe(true)
    unsubscribe()
    await handle.stop('start watch test complete')
  })

  it('keeps counting after the landing, until the last click has been HEARD', async () => {
    // The clicks are still sounding when the transport lands: the ear is a
    // presentation latency and the singer's trim behind the render head.
    // Legacy keeps its row until the MUSIC is heard to start; native dropped
    // it the moment the core said 'playing', so every dot inside that lag
    // was lost — on the simulator a 0.6 s lag ended the row at three of four
    // and a 1.2 s lag at two, while legacy lit all four on the same song.
    // The singer sees a count-in that stops counting and vanishes.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat: countInFixtureGrid, metronome: countInFixtureMetronome }));
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    // 120 bpm, one bar: clicks at −2, −1.5, −1 and −0.5 s before the landing.
    const preRoll = 96_000;
    const base = capability(generation, 'running', 0, 'ios');
    const latency = base.session.presentationLatencyFrames;
    const at = (state: 'pre-roll' | 'playing', renderedFrame: number) => {
      h.setPositionNow({
        generation,
        transportState: state,
        renderedProjectFrame: renderedFrame,
        continuousFrame: preRoll + renderedFrame,
        remainingPreRollFrames: Math.max(0, -renderedFrame),
        seekCount: 0,
        ageMs: 0,
      });
      return handle.clock().countIn;
    };
    h.native.status.mockImplementation(async () => ({
      ...base,
      session: {
        ...base.session,
        transportState: 'pre-roll',
        preRollFrames: preRoll,
        remainingPreRollFrames: preRoll,
        audibleProjectFrame: -preRoll,
        renderedProjectFrame: -preRoll + latency,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
      },
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await h.coordinator.pollHandle(handle as never);
    // A CarPlay-sized lag: 1.2 s of trim, more than twice the last click's
    // 0.5 s, so two of the four clicks sound AFTER the transport lands.
    handle.setDisplayTrim(1.2);
    expect(at('pre-roll', -1)).toMatchObject({ done: 2 });
    // The landing. Under the old rule the row ended here, at two of four.
    expect(at('playing', 0)).toMatchObject({ kind: 'beats', total: 4, done: 2 });
    expect(at('playing', Math.round(0.5 * 48_000))).toMatchObject({ done: 3 });
    expect(at('playing', Math.round(1.1 * 48_000))).toMatchObject({ done: 4 });
    // And it retires when the ear reaches the landing, not before: every dot
    // lit, the way legacy's does.
    expect(at('playing', Math.round(1.3 * 48_000))).toBeNull();
    // Retired for good — a later moment in the song is not a count-in.
    expect(at('playing', Math.round(30 * 48_000))).toBeNull();
    await handle.stop('count-in tail test complete');
  });

  it('does not hang the count-in row on a scrub back inside the tail', async () => {
    // The tail runs forward from the landing. A position BELOW it is a
    // discontinuity — a scrub back inside the window, or a loop fold from a
    // region that starts before it — and reads as a runway of tens of
    // seconds: the row would sit there, hollow, until the song climbed back.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat: countInFixtureGrid, metronome: countInFixtureMetronome }));
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    const preRoll = 96_000;
    const base = capability(generation, 'running', 0, 'ios');
    const latency = base.session.presentationLatencyFrames;
    h.native.status.mockImplementation(async () => ({
      ...base,
      session: {
        ...base.session,
        transportState: 'pre-roll',
        preRollFrames: preRoll,
        remainingPreRollFrames: preRoll,
        audibleProjectFrame: -preRoll,
        renderedProjectFrame: -preRoll + latency,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
      },
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await h.coordinator.pollHandle(handle as never);
    handle.setDisplayTrim(1.2);
    const at = (state: 'pre-roll' | 'playing', renderedFrame: number) => {
      h.setPositionNow({
        generation,
        transportState: state,
        renderedProjectFrame: renderedFrame,
        continuousFrame: preRoll + renderedFrame,
        remainingPreRollFrames: Math.max(0, -renderedFrame),
        seekCount: 0,
        ageMs: 0,
      });
      return handle.clock().countIn;
    };
    // The count-in anchor of a Play from mid-song: the landing is a second
    // in, so the tail's frames are project frames around it rather than
    // around zero. (Set directly — a Play from a scrub reaches this through
    // a re-prepare, which is a different test's subject. The fixture song is
    // two seconds long and the clock clamps to it, so the landing has to sit
    // inside that.)
    const landing = 48_000;
    (handle as unknown as { countInLandingFrame: number }).countInLandingFrame =
      landing;
    expect(at('playing', landing)).toMatchObject({ kind: 'beats' });
    // A scrub back to the top, still inside the 1.2 s tail.
    expect(at('playing', 2_400)).toBeNull();
    // And it stays retired when the song climbs back past the landing.
    expect(at('playing', landing)).toBeNull();
    await handle.stop('count-in tail scrub test complete');
  });

  it('retires the tail on a scrub back even when the landing is the top of the song', async () => {
    // The commonest count-in there is: Play from the start, landing 0. Every
    // frame is then at or above the landing, so "below the landing" cannot
    // see a scrub — the rule has to be that the position moved BACKWARDS,
    // the same one the position floor uses. Without it a scrub to the top
    // inside the tail starts the count-in over with its dots reset.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat: countInFixtureGrid, metronome: countInFixtureMetronome }));
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    const preRoll = 96_000;
    const base = capability(generation, 'running', 0, 'ios');
    const latency = base.session.presentationLatencyFrames;
    h.native.status.mockImplementation(async () => ({
      ...base,
      session: {
        ...base.session,
        transportState: 'pre-roll',
        preRollFrames: preRoll,
        remainingPreRollFrames: preRoll,
        audibleProjectFrame: -preRoll,
        renderedProjectFrame: -preRoll + latency,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
      },
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await h.coordinator.pollHandle(handle as never);
    handle.setDisplayTrim(1.2);
    const at = (state: 'pre-roll' | 'playing', renderedFrame: number) => {
      h.setPositionNow({
        generation,
        transportState: state,
        renderedProjectFrame: renderedFrame,
        continuousFrame: preRoll + renderedFrame,
        remainingPreRollFrames: Math.max(0, -renderedFrame),
        seekCount: 0,
        ageMs: 0,
      });
      return handle.clock().countIn;
    };
    expect(at('playing', Math.round(0.6 * 48_000))).toMatchObject({ done: 3 });
    // A scrub back to the top, still inside the 1.2 s tail.
    expect(at('playing', 0)).toBeNull();
    expect(at('playing', Math.round(0.9 * 48_000))).toBeNull();
  });

  it('does not resurrect a count-in row for a song that never counted in', async () => {
    // The tail is only for a run that had a pre-roll. A flat start (no
    // count-in, or a mid-song cue rebuild) reports 'playing' at a small
    // frame too, and must show nothing at all.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(
      entry({ beat: countInFixtureGrid, metronome: { ...countInFixtureMetronome, countInBars: 0 } }),
    );
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    h.native.status.mockImplementation(async () => ({
      ...capability(generation, 'running', 0, 'ios'),
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    await h.coordinator.pollHandle(handle as never);
    handle.setDisplayTrim(1.2);
    h.setPositionNow({
      generation,
      transportState: 'playing',
      renderedProjectFrame: 0,
      continuousFrame: 0,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().countIn).toBeNull();
    await handle.stop('no count-in tail test complete');
  });

  it('shows the count-in row hollow from the tap until the core reports its pre-roll', async () => {
    // Legacy shows 0/N the moment Play is tapped and fills the first dot on
    // the first click. Native showed nothing until its first pre-roll report,
    // ~160 ms after Play — after the first click had sounded.
    const h = harness({ swapCapable: true, syncClock: true });
    const project = await h.load(entry({ beat: countInFixtureGrid, metronome: countInFixtureMetronome }));
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    // What the core reports between the accepted start and its first
    // callback (measured 76 ms after Play on the simulator): the transport
    // still stopped at minus the pre-roll, the count-in's shape known.
    const base = capability(generation, 'running', 0, 'ios');
    h.native.status.mockImplementation(async () => ({
      ...base,
      session: {
        ...base.session,
        transportState: 'stopped',
        preRollFrames: 96_000,
        remainingPreRollFrames: 96_000,
        renderedProjectFrame: -96_000,
        audibleProjectFrame: -96_000,
        countInEventCount: 4,
        countInBeatsPerBar: 4,
      },
    }) as never);
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    // The core has not run its first callback: the sync read still says stopped.
    h.setPositionNow({
      generation,
      transportState: 'stopped',
      renderedProjectFrame: -96_000,
      continuousFrame: 0,
      remainingPreRollFrames: 96_000,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().countIn).toEqual({ kind: 'beats', total: 4, done: 0, perBar: 4 });
    // Once the transport plays, the row is gone and stays gone.
    h.setPositionNow({
      generation,
      transportState: 'playing',
      renderedProjectFrame: 4_800,
      continuousFrame: 100_800,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().countIn).toBeNull();
    h.setPositionNow({
      generation,
      transportState: 'stopped',
      renderedProjectFrame: 4_800,
      continuousFrame: 100_800,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().countIn).toBeNull();
    // A start that will NOT count in — a mid-song cue rebuild with the
    // count-in setting on starts flat at a positive frame — shows no row in
    // its stopped window: the pre-roll is real only at a negative frame.
    ;(handle as unknown as { markStartIssued(g: number): void }).markStartIssued(generation);
    h.setPositionNow({
      generation,
      transportState: 'stopped',
      renderedProjectFrame: 4_320_000,
      continuousFrame: 100_800,
      remainingPreRollFrames: 0,
      seekCount: 0,
      ageMs: 0,
    });
    expect(handle.clock().countIn).toBeNull();
    await handle.stop('hollow row test complete');
  });

  it('counts the singer in with beat dots, not a bare countdown', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    // One bar of four at 120 bpm: a two-second runway, four beats.
    const preRoll = 96_000;
    // The dots are computed from the RENDER head minus the presentation
    // latency the session states, so a fixture that names an audible frame
    // puts the render head that latency ahead of it — the shape the core
    // actually publishes. (The old fixture set the two equal while declaring
    // 304 frames of latency, which only went unnoticed while the audible
    // frame was read straight off the block.)
    const countIn = (audibleFrame: number) => {
      const base = capability(generation, 'running', 0, 'ios');
      const latency = base.session.presentationLatencyFrames;
      return {
        ...base,
        session: {
          ...base.session,
          transportState: 'pre-roll',
          preRollFrames: preRoll,
          remainingPreRollFrames: Math.max(0, -(audibleFrame + latency)),
          audibleProjectFrame: audibleFrame,
          renderedProjectFrame: audibleFrame + latency,
          countInEventCount: 4,
          countInBeatsPerBar: 4,
        },
      } as never;
    };

    // Just started: the first beat has sounded, three to go.
    h.native.status.mockImplementation(async () => countIn(-preRoll));
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().countInStatus).toEqual({
      kind: 'beats',
      total: 4,
      done: 1,
      perBar: 4,
    });

    // Three quarters through the runway: three beats heard.
    h.native.status.mockImplementation(async () => countIn(-preRoll / 4));
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().countInStatus).toMatchObject({ done: 4 });

    // The dots survive to the audible start: the core's render-domain
    // remaining hits zero a presentation latency before the ear does, and
    // taking them away then is a count-in that stops short.
    h.native.status.mockImplementation(async () => {
      const status = countIn(-2_400) as unknown as {
        session: Record<string, unknown>;
      };
      status.session.remainingPreRollFrames = 0;
      return status as never;
    });
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().countInStatus).toMatchObject({ kind: 'beats' });
    h.native.status.mockImplementation(async () => countIn(-preRoll / 4));
    await h.coordinator.pollHandle(handle as never);

    // The display is what the singer actually reads.
    expect(
      playbackCountInDisplay(handle.snapshot().countInStatus!),
    ).toMatchObject({ beatDots: true });

    // A CarPlay trim means the ear is further behind than the core knows, so
    // fewer beats have been HEARD than rendered. Half the runway of trim
    // walks the count back by two of the four beats.
    handle.setDisplayTrim(1);
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().countInStatus).toMatchObject({ done: 2 });

    // A trim dialled NEGATIVE can only ever remove the latency there is, the
    // same floor the lyric clock uses. Taking it raw made the dots vanish up
    // to two seconds before the song began and read a beat early first.
    handle.setDisplayTrim(-2);
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().countInStatus).toMatchObject({
      kind: 'beats',
      total: 4,
    });
  });

  it('falls back to a countdown when the core cannot state the meter', async () => {
    const h = harness();
    const project = await h.load();
    const handle = project.nativePlayback!;
    open.push(handle);
    const generation = handle.snapshot().generation;
    // A native build older than the count-in fields sends neither, and a
    // gridless count-in has no bar to group by. Both must still count in.
    h.native.status.mockImplementation(async () => {
      const base = capability(generation, 'running', 0, 'ios');
      const latency = base.session.presentationLatencyFrames;
      return {
        ...base,
        session: {
          ...base.session,
          transportState: 'pre-roll',
          preRollFrames: 96_000,
          remainingPreRollFrames: 48_000 - latency,
          audibleProjectFrame: -48_000,
          renderedProjectFrame: -48_000 + latency,
          countInEventCount: 0,
          countInBeatsPerBar: 0,
        },
      } as never;
    });

    await h.coordinator.pollHandle(handle as never);

    expect(handle.snapshot().countInStatus).toEqual({
      kind: 'time',
      remainingSeconds: 1,
    });
  });

  it('turning the count-in on before Play still counts the singer in', async () => {
    const h = harness();
    const project = await h.load(entry({ metronome: { click: false, countInBars: 0, volume: 0.5, accent: true } }));
    open.push(project.nativePlayback!);
    // Opened with the click off, so the graph is prepared AT the entry with
    // no pre-roll and nothing has rendered. Turning the count-in on rebuilds.
    h.native.status.mockResolvedValueOnce(capability(1, 'prepared', 0, 'ios'));

    await rebuildNativePlaybackCues(project.nativePlayback!, null, {
      click: false,
      countInBars: 2,
      volume: 0.5,
      accent: true,
    });

    // Pinning the entry frame here prepared a graph with a pre-roll of zero:
    // the transport never entered pre-roll, so Play produced no count-in at
    // all — worse than the bare countdown the dots replaced.
    expect(h.prepareRequests).toHaveLength(2);
    expect(h.prepareRequests[1]).not.toHaveProperty(
      'preparedStartProjectFrame',
    );
  });

  it('a graph that never rendered is discarded, not "stopped"', async () => {
    const lines: string[] = [];
    const unsubscribe = onLogLine(entry => {
      if (entry.source === 'dsp') lines.push(entry.line);
    });
    try {
      const h = harness();
      const project = await h.load();
      const handle = project.nativePlayback!;

      // Prepared and then left, without Play ever being pressed. Saying
      // "rendering stopped" here describes a callback that never ran, and a
      // field log is the only evidence there is about what actually played.
      await handle.stop('player screen closed');

      expect(
        lines.filter(line => line.startsWith('prepared graph discarded')),
      ).toHaveLength(1);
      expect(lines.some(line => line.startsWith('rendering stopped'))).toBe(
        false,
      );
    } finally {
      unsubscribe();
    }
  });

  it('Play at the end of a looped region with the count-in on counts in to A with the loop declared', async () => {
    // Count-in on: the restart is a park and an anchored prepare; the loop
    // the screen shows must travel with it (the stop blanks the region), and
    // the count-in anchors at A, not at the top.
    const h = harness();
    // Click off: a click with no beat grid is not a native cue plan, and
    // this entry carries none; the count-in is the gridless one.
    const project = await h.load(entry({ metronome: { click: false, countInBars: 1, volume: 0.5, accent: true } }));
    const handle = project.nativePlayback!;
    open.push(handle);
    await handle.start();
    const generation = handle.snapshot().generation;
    reportCompleted(h, generation, { loop: { start: 24_000, end: 96_000 } });
    await h.coordinator.pollHandle(handle as never);
    expect(handle.snapshot().regionState).toMatchObject({ loop: true });
    h.calls.length = 0;
    await expect(handle.start()).resolves.toEqual({ kind: 'started' });
    expect(h.calls.slice(0, 3)).toEqual([
      `native.stop:${generation}`,
      `native.unloadRetainingLanes:${generation}`,
      `native.prepare:${generation + 1}`,
    ]);
    expect(h.prepareRequests.at(-1)).toMatchObject({
      playback: { transport: { countInAnchorSeconds: 0.5 } },
      initialTransport: { state: 'playing', loop: { startProjectFrame: 24_000, endProjectFrame: 96_000 } },
    });
    expect(h.prepareRequests.at(-1)).not.toHaveProperty('preparedStartProjectFrame');
  });

  it('Play at the end of a looped region restarts at the region, not the top', async () => {
    const h = harness();
    const handle = await started(h);
    const generation = handle.snapshot().generation;
    const core = reportCompleted(h, generation, {
      loop: { start: 24_000, end: 96_000 },
    });
    await h.coordinator.pollHandle(handle as never);
    h.native.transport.mockImplementation(async (next: number, command: { kind: string }) => {
      h.calls.push(`native.transport:${next}:${command.kind}`);
      if (command.kind === 'seek') core.seek();
      return result(next, 'running');
    });
    h.calls.length = 0;

    await handle.start();

    expect(
      h.native.transport.mock.calls.at(-2)?.[1],
    ).toMatchObject({ kind: 'seek', projectFrame: 24_000 });
  });
});

describe("the player's clock", () => {
  /* Legacy's position is a computation on a synchronous getter of its
     AudioContext's clock. Native's was a value that ARRIVED — on a poll,
     projected by wall time until the next one — and everything the driver
     measured native losing on the position followed from that: the seek bar
     pulling back after every scrub (the poll republished the frame the seek
     had left), the position drifting for hundreds of milliseconds after
     every pause (nothing froze it), the position sitting at zero after Play
     until the core's audible projection had warmed up and a poll had landed,
     and a poll that was cheap only because it was slow. These pin the clock
     as a computation on the synchronous read, and the polled projection as
     what a native build without that read still gets. */
  const open: Array<{ unload(reason: string): Promise<void> }> = [];
  afterEach(async () => {
    for (const handle of open.splice(0))
      await handle.unload('test').catch(() => undefined);
  });
  const started = async (h: ReturnType<typeof harness>) => {
    const project = await h.load();
    const handle = project.nativePlayback!;
    open.push(handle);
    await handle.start();
    h.calls.length = 0;
    return handle;
  };
  const SR = 48_000;
  /** capability()'s presentationLatencyFrames. */
  const LATENCY = 304;
  /** What the bridge's positionNow answers, already parsed. */
  const answer = (generation: number, patch: Record<string, unknown> = {}) => ({
    available: true,
    generation,
    transportState: 'playing',
    renderedProjectFrame: 0,
    continuousFrame: 0,
    remainingPreRollFrames: 0,
    seekCount: 0,
    ageMs: 0,
    ...patch,
  });
  /** A status for the poll: the transport in a state at a render position. */
  const at = (
    generation: number,
    transportState: string,
    renderedProjectFrame: number,
    patch: Record<string, unknown> = {},
  ) => {
    const base = capability(generation, 'running', 0, 'ios');
    return {
      ...base,
      session: {
        ...base.session,
        // A real song, not the fixture's two seconds: the clock clamps at the
        // song's end, and these tests project several seconds past a poll.
        durationFrames: 120 * SR,
        transportState,
        renderedProjectFrame,
        ...patch,
      },
    } as never;
  };

  describe('on a native build with the synchronous read', () => {
    it('is a computation on the read, advanced by its age at the playback rate, and bounded', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      h.setPositionNow(answer(generation, { renderedProjectFrame: SR, ageMs: 100 }));
      const clock = handle.clock();
      expect(clock.live).toBe(true);
      expect(clock.playing).toBe(true);
      expect(clock.renderedSec).toBeCloseTo(1.1, 5);
      // Every read asks the bridge: there is no cache between renders, and
      // nothing here waited for a poll — the polled view is still at zero.
      expect(h.native.positionNow).toHaveBeenCalled();
      expect(handle.snapshot().renderedPositionSec).toBe(0);
      // A read that is seconds old is a stalled callback, not seconds of
      // song: the advance is bounded, and the poll will name the stall.
      h.setPositionNow(answer(generation, { renderedProjectFrame: SR, ageMs: 5_000 }));
      expect(handle.clock().renderedSec).toBeCloseTo(
        1 + NATIVE_CLOCK_PROJECTION_LIMIT_SEC,
        5,
      );
    });

    it('reads a paused transport exactly where the callback left it, however old the read', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      h.setPositionNow(
        answer(generation, {
          transportState: 'paused',
          renderedProjectFrame: 2 * SR,
          ageMs: 800,
        }),
      );
      const clock = handle.clock();
      expect(clock.playing).toBe(false);
      expect(clock.renderedSec).toBeCloseTo(2, 5);
    });

    it("holds a pause at the frame under the singer's finger, not where the callback caught up", async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      h.setPositionNow(answer(generation, { renderedProjectFrame: SR }));
      const pausing = handle.pause();
      // The core applies the pause one block later, a block further on, and
      // the read then ages while the singer looks at the paused screen.
      h.setPositionNow(
        answer(generation, {
          transportState: 'paused',
          renderedProjectFrame: SR + 960,
        }),
      );
      await pausing;
      h.setPositionNow(
        answer(generation, {
          transportState: 'paused',
          renderedProjectFrame: SR + 960,
          ageMs: 900,
        }),
      );
      expect(handle.clock().playing).toBe(false);
      // Not 1.02 (the block the pause landed on) and not further (the age):
      // exactly the 1.0 the singer stopped at, for as long as they stay
      // stopped. The 300-490 ms of drift after every pause was this.
      expect(handle.clock().renderedSec).toBeCloseTo(1, 5);
      // Resume reads the core again — from ITS frame, a block on at most,
      // at the one moment a block's jump cannot be seen.
      h.setPositionNow(answer(generation, { renderedProjectFrame: SR + 960 }));
      await handle.start();
      expect(handle.clock().renderedSec).toBeCloseTo(1.02, 5);
    });

    it("reads a seek's target until the receipt moves, never the frame it left", async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      h.setPositionNow(answer(generation, { renderedProjectFrame: 1.5 * SR }));
      await handle.seek(0.5);
      // Accepted, not yet drained: the callback still publishes 1.5 s and the
      // read is a few ms old. The old clock showed the target, then the next
      // poll republished 1.5 s minus a latency — the pull-back the driver
      // measured at 65-143 ms and the singer called "the seek bar jumps
      // back".
      h.setPositionNow(
        answer(generation, { renderedProjectFrame: 1.5 * SR, seekCount: 0, ageMs: 20 }),
      );
      expect(handle.clock().renderedSec).toBeCloseTo(0.5, 5);
      // Drained: the receipt moved and the core is at the target, moving.
      h.setPositionNow(
        answer(generation, { renderedProjectFrame: 0.5 * SR + 960, seekCount: 1 }),
      );
      expect(handle.clock().renderedSec).toBeCloseTo(0.52, 5);
    });

    it('moves the position from the first block, before the audible projection is current', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      // What the poll says at this moment: the core's audible projection is
      // still warming up (a latency history's worth after the stream
      // starts), which used to hold the displayed position at zero until
      // first-audible plus a poll — 373 ms on the simulator against
      // legacy's 223.
      h.native.status.mockImplementation(async () =>
        at(generation, 'playing', 4_800, {
          audibleProjectionQuality: 'unavailable',
          audibleProjectFrame: 0,
        }),
      );
      await h.coordinator.pollHandle(handle as never);
      // The polled view did not move (it never adopts an audible frame that
      // is not current), and the clock does not care.
      expect(handle.snapshot().positionSec).toBeLessThan(0.05);
      h.setPositionNow(answer(generation, { renderedProjectFrame: 4_800, ageMs: 10 }));
      expect(handle.clock().renderedSec).toBeCloseTo(0.11, 5);
    });

    it('lights the count-in dots from the clock, on the frame the ear is at', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      // The count-in's SHAPE comes from the poll — four beats in one bar over
      // a two-second runway, and the latency the ear trails the render head
      // by — and its progress from the clock, read by read.
      h.native.status.mockImplementation(async () =>
        at(generation, 'pre-roll', -96_000 + LATENCY, {
          preRollFrames: 96_000,
          remainingPreRollFrames: 96_000 - LATENCY,
          countInEventCount: 4,
          countInBeatsPerBar: 4,
        }),
      );
      await h.coordinator.pollHandle(handle as never);
      h.setPositionNow(
        answer(generation, {
          transportState: 'pre-roll',
          renderedProjectFrame: -48_000 + LATENCY,
          remainingPreRollFrames: 48_000 - LATENCY,
        }),
      );
      expect(handle.clock().countIn).toEqual({
        kind: 'beats',
        total: 4,
        done: 3,
        perBar: 4,
      });
      // And they advance with the read's age, not with the poll: half a
      // second on is the fourth beat, with no poll in between.
      h.setPositionNow(
        answer(generation, {
          transportState: 'pre-roll',
          renderedProjectFrame: -48_000 + LATENCY,
          remainingPreRollFrames: 48_000 - LATENCY,
          ageMs: 500,
        }),
      );
      expect(handle.clock().countIn).toMatchObject({ done: 4 });
      expect(handle.snapshot().countInStatus).toMatchObject({ done: 1 });
    });

    it('polls at the playing rate, and at the idle rate once paused', async () => {
      const h = harness({ syncClock: true });
      const handle = (await started(h)) as unknown as {
        startPolling: () => void;
        stopPolling: () => void;
        noteTransportCommand: (command: { kind: string }) => void;
      };
      const poll = jest
        .spyOn(h.coordinator, 'pollHandle')
        .mockResolvedValue(undefined);
      jest.useFakeTimers();
      try {
        handle.startPolling();
        expect(poll).toHaveBeenCalledTimes(1); // the immediate read
        // No fast pre-roll arming: the dots are read from the clock now.
        jest.advanceTimersByTime(NATIVE_PRE_ROLL_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_POLL_MS - NATIVE_PRE_ROLL_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(2);
        // Paused: the tick that finds the phase paused re-arms at the idle
        // rate, so the next one is not due a playing-interval later.
        handle.noteTransportCommand({ kind: 'pause' });
        jest.advanceTimersByTime(NATIVE_TELEMETRY_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(3);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(3);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_IDLE_POLL_MS - NATIVE_TELEMETRY_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(4);
      } finally {
        handle.stopPolling();
        jest.useRealTimers();
        poll.mockRestore();
      }
    });

    it('polls at the held rate while the stream is parked in the background', async () => {
      // Nothing renders on a held stream, and the release on foreground meets
      // a focus loss or a route change anyway: the poll that cost the POCO's
      // bridge thread 2.6% of a core during a hold runs ten seconds apart.
      const h = harness({ syncClock: true });
      const handle = (await started(h)) as unknown as {
        startPolling: () => void;
        stopPolling: () => void;
        noteTransportCommand: (command: { kind: string }) => void;
        streamHeldGeneration: number;
        generation: number;
      };
      const poll = jest
        .spyOn(h.coordinator, 'pollHandle')
        .mockResolvedValue(undefined);
      jest.useFakeTimers();
      try {
        handle.startPolling();
        expect(poll).toHaveBeenCalledTimes(1);
        handle.noteTransportCommand({ kind: 'pause' });
        handle.streamHeldGeneration = handle.generation;
        // The tick that finds the hold re-arms at the held rate WITHOUT
        // reading: the park published the transport itself, and that one
        // read fell inside the window the phone comparison samples.
        jest.advanceTimersByTime(NATIVE_TELEMETRY_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_IDLE_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_HELD_POLL_MS - NATIVE_TELEMETRY_IDLE_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(2);
        // Released: back to the idle rate for a paused transport, and that
        // tick does read — the release is what a focus loss during the hold
        // shows up in.
        handle.streamHeldGeneration = 0;
        jest.advanceTimersByTime(NATIVE_TELEMETRY_HELD_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(3);
        jest.advanceTimersByTime(NATIVE_TELEMETRY_IDLE_POLL_MS);
        expect(poll).toHaveBeenCalledTimes(4);
      } finally {
        handle.stopPolling();
        jest.useRealTimers();
        poll.mockRestore();
      }
    });

    it('asks for the park the moment the clock sees the song ran out', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      const poll = jest
        .spyOn(h.coordinator, 'pollHandle')
        .mockResolvedValue(undefined);
      try {
        h.setPositionNow(
          answer(generation, {
            transportState: 'completed',
            renderedProjectFrame: 120 * SR,
          }),
        );
        // Playing reads false on this very render; the park (which is the
        // poll's) is asked for now rather than up to a poll later, so a Play
        // in that window restarts the song instead of resuming a transport
        // the core will only complete again.
        expect(handle.clock().playing).toBe(false);
        expect(poll).toHaveBeenCalledTimes(1);
      } finally {
        poll.mockRestore();
      }
    });

    it('lets a Play tap in the window before the park lands restart the song, not be refused', async () => {
      const h = harness({ syncClock: true });
      const handle = await started(h);
      const generation = handle.snapshot().generation;
      // The song ran out: the clock says completed, and the poll that parks
      // it has not run yet — the phase still says playing. A tap here used to
      // be a start on a "running" transport, refused.
      h.native.status.mockImplementation(async () =>
        at(generation, 'completed', 120 * SR),
      );
      h.setPositionNow(
        answer(generation, {
          transportState: 'completed',
          renderedProjectFrame: 120 * SR,
        }),
      );
      h.native.transport.mockClear();
      expect(handle.snapshot().phase).toBe('playing');
      await handle.start();
      // The park landed first (pause), then Play restarted from the top.
      expect(h.native.transport.mock.calls.map(call => call[1].kind)).toEqual([
        'pause',
        'seek',
        'resume',
      ]);
    });
  });

  describe('on a native build without it', () => {
    /* The projection that used to be the whole clock. The bound and the poll
       interval are ONE decision: the bound was a hardcoded 0.4 s while the
       interval was 200 ms, and the moment the interval moved past that the
       sweep would have stalled at the end of every gap — silently, because
       nothing exercised the projection at all. */
    const polled = async (
      h: ReturnType<typeof harness>,
      handle: { snapshot(): { generation: number } },
      t0: number,
      transportState: string,
      renderedProjectFrame: number,
      patch: Record<string, unknown> = {},
    ) => {
      h.native.status.mockImplementation(async () =>
        at(handle.snapshot().generation, transportState, renderedProjectFrame, patch),
      );
      const spy = jest.spyOn(Date, 'now').mockReturnValue(t0);
      try {
        await h.coordinator.pollHandle(handle as never);
      } finally {
        spy.mockRestore();
      }
    };
    const readAt = (handle: { clock(): { renderedSec: number; live: boolean } }, t: number) => {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(t);
      try {
        const clock = handle.clock();
        expect(clock.live).toBe(false);
        return clock.renderedSec;
      } finally {
        spy.mockRestore();
      }
    };

    it('glides through a missed poll instead of stepping at the poll rate', async () => {
      const h = harness();
      const handle = await started(h);
      const t0 = Date.now();
      await polled(h, handle, t0, 'playing', 5 * SR);
      const halfway = NATIVE_TELEMETRY_POLL_MS * 1.5;
      expect(readAt(handle, t0 + halfway)).toBeCloseTo(5 + halfway / 1000, 5);
    });

    it('stops projecting after two missed polls, however late the next one is', async () => {
      const h = harness();
      const handle = await started(h);
      const t0 = Date.now();
      await polled(h, handle, t0, 'playing', 5 * SR);
      // Two polls' worth and not one millisecond more: a stalled poll must
      // never run the singer's clock ahead of audio that was never rendered.
      expect(readAt(handle, t0 + NATIVE_TELEMETRY_POLL_MS * 20)).toBeCloseTo(
        5 + NATIVE_TELEMETRY_PROJECTION_LIMIT_SEC,
        5,
      );
    });

    it('never advances a count-in, however long the tick is', async () => {
      const h = harness();
      const handle = await started(h);
      const t0 = Date.now();
      await polled(h, handle, t0, 'pre-roll', -2 * SR);
      expect(readAt(handle, t0 + NATIVE_TELEMETRY_POLL_MS * 3)).toBeCloseTo(-2, 5);
    });

    it('folds at the loop boundary instead of gliding past it', async () => {
      const h = harness();
      const handle = await started(h);
      const t0 = Date.now();
      await polled(h, handle, t0, 'playing', 3.9 * SR, {
        loopEnabled: true,
        loopStartFrame: 2 * SR,
        loopEndFrame: 4 * SR,
      });
      // 3.9 + 0.3 = 4.2, past B at 4.0 — so it belongs 0.2 s past A, not at
      // 4.2 and not clamped to the song's end.
      expect(readAt(handle, t0 + 300)).toBeCloseTo(2.2, 5);
    });

    it('never advances a paused transport', async () => {
      const h = harness();
      const handle = await started(h);
      const t0 = Date.now();
      await polled(h, handle, t0, 'paused', 5 * SR);
      expect(readAt(handle, t0 + NATIVE_TELEMETRY_POLL_MS * 3)).toBeCloseTo(5, 5);
    });
  });
});


describe('honest playback diagnostics', () => {
  it('reports mixed seed candidates without claiming native acceptance', async () => {
    const lines: string[] = [];
    const off = onLogLine(e => { if (e.source === 'waveform') lines.push(e.line); });
    try {
      const vocals = md5Text('vocals-bytes'); const drums = md5Text('drums-bytes');
      (NativeModules.FolderAccess as Record<string, unknown>).fileIdentity = jest.fn(async (path: string) => ({ path, md5: path.includes('vocals') ? vocals : drums, size: 1, mtimeMs: 1 }));
      const store = new WaveformStore({ getPreference: async () => null, setPreference: async () => {} });
      await store.remember([{ version: 1, policy: 'singz.native.streaming-envelope.rms96-v1', md5: drums, peaks: Array(96).fill(.2) }]);
      const e = entry();
      e.doc!.waveforms = { vocals: { version: 1, policy: 'singz.native.streaming-envelope.rms96-v1', md5: vocals, peaks: Array(96).fill(.3) } };
      const h = harness({ waveforms: store }); const project = await h.load(e);
      expect(lines).toContain('seed candidates · Test Song · 2 lanes · project 1 · private 1 · unseeded 0 · native acceptance not reported');
      expect(lines.join(' ')).not.toMatch(/measured|scan avoided|accepted 2/);
      await project.nativePlayback!.unload();
    } finally { off(); }
  });
  it('reports unseeded lanes and logs repeated cleanup only once', async () => {
    const lines: string[] = []; const off = onLogLine(e => { lines.push(e.line); });
    try {
      const h = harness(); const project = await h.load();
      expect(lines.some(line => /seed candidates.*project 0 · private 0 · unseeded 2/.test(line))).toBe(true);
      expect(lines.some(line => /materialized.*file preparation.*total \(resolve\/download\/cache\/copy\/hash\/lyrics\)/.test(line))).toBe(true);
      await project.nativePlayback!.unload('closed'); const deliveries = h.native.unload.mock.calls.length;
      await project.nativePlayback!.unload('closed again');
      expect(h.native.unload).toHaveBeenCalledTimes(deliveries);
      expect(lines.filter(line => line.startsWith('unloaded generation'))).toHaveLength(1);
    } finally { off(); }
  });
});

it('carries per-stem context through native file checks and clears it for graph preparation', async () => {
  const h = harness({ platform: 'ios' });
  const project = await h.load();
  const calls = h.openingSteps.mock.calls;
  const details = calls.filter(call => call[3] !== undefined);
  expect(details.length).toBeGreaterThan(0);
  expect(details.map(call => call[3].index)).toEqual([1, 1, 2, 2]);
  expect(details.every(call => call[3].count === 2)).toBe(true);
  expect(details.filter(call => call[2] === 'checking')).toHaveLength(2);
  const preparation = calls.filter(call => call[2] === 'preparing');
  expect(preparation.length).toBeGreaterThan(0);
  expect(preparation.every(call => call[3] === undefined)).toBe(true);
  await project.nativePlayback!.unload('opening stem status regression');
});
