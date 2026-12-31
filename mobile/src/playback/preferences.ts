import { getStoredText, setStoredText } from '../latency';
import {
  VOICE_MONITOR_GAIN_DEFAULT_DB,
  VOICE_MONITOR_GAIN_MAX_DB,
  VOICE_MONITOR_GAIN_MIN_DB,
} from './voice-monitor-view';

export const IOS_NATIVE_PLAYBACK_PREFERENCE_KEY =
  'singz.playback.ios-native-experimental';

/** Streamed lanes, opt-in and persisted like the backend gate above.
 *
 * Its own key for the same reason that one has its own: an unrelated save must
 * not be able to erase it. Off by default while the seek bar has no waveform
 * under streaming — the audio is identical, but a singer would notice the
 * missing waveform before they noticed the faster open. */
export const FLAC_STREAMING_PREFERENCE_KEY = 'singz.playback.flac-streaming';

/** The "Hear my voice" switch and its level (ADR 0020 decision 10): its own key,
 * for the reason the two above have theirs, and per device like every other
 * playback preference. Default off. */
export const VOICE_MONITOR_PREFERENCE_KEY = 'singz.playback.voice-monitor';

export interface PlaybackPreferenceApi {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
}

export interface IosNativePlaybackPreference {
  readonly formatVersion: 1;
  readonly enabled: boolean;
}

const nativeApi: PlaybackPreferenceApi = {
  get: getStoredText,
  set: setStoredText,
};

/** Separate from the strict app-audio format-1 document. Training persistence
 * rewrites that document as exactly two fields, so putting an experimental
 * backend gate there would let an unrelated reference-volume save erase it. */
export class IosNativePlaybackPreferenceStore {
  constructor(private readonly api: PlaybackPreferenceApi = nativeApi) {}

  async load(): Promise<IosNativePlaybackPreference> {
    const raw = await this.api.get(IOS_NATIVE_PLAYBACK_PREFERENCE_KEY);
    if (raw === null) return defaults();
    try {
      return restore(raw);
    } catch {
      return defaults();
    }
  }

  async save(enabled: boolean): Promise<IosNativePlaybackPreference> {
    const preference: IosNativePlaybackPreference = {
      formatVersion: 1,
      enabled,
    };
    await this.api.set(
      IOS_NATIVE_PLAYBACK_PREFERENCE_KEY,
      JSON.stringify(preference),
    );
    return preference;
  }
}

export class FlacStreamingPreferenceStore {
  constructor(private readonly api: PlaybackPreferenceApi = nativeApi) {}

  /** Unset means ON in this build. An explicit 'false' still turns it off. */
  async load(): Promise<boolean> {
    const raw = await this.api.get(FLAC_STREAMING_PREFERENCE_KEY);
    return raw === null ? true : raw === 'true';
  }

  async save(enabled: boolean): Promise<boolean> {
    await this.api.set(FLAC_STREAMING_PREFERENCE_KEY, enabled ? 'true' : 'false');
    return enabled;
  }
}

/** Native is the default (decided 2026-09-06, after the iPhone 13 at 47/48 and the
 * POCO at 58/58 on the fixed core). A stored explicit choice, either way, is
 * kept; only the singer who never touched the switch gets the new default. */
function defaults(): IosNativePlaybackPreference {
  return { formatVersion: 1, enabled: true };
}

function restore(text: string): IosNativePlaybackPreference {
  if (text.length > 256)
    throw new RangeError('Playback preference is invalid.');
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new RangeError('Playback preference is invalid.');
  const value = raw as Record<string, unknown>;
  if (
    Object.keys(value).length !== 2 ||
    value.formatVersion !== 1 ||
    typeof value.enabled !== 'boolean'
  )
    throw new RangeError('Unsupported playback preference document.');
  return { formatVersion: 1, enabled: value.enabled };
}

export const iosNativePlaybackPreference =
  new IosNativePlaybackPreferenceStore();

export interface VoiceMonitorPreference {
  readonly formatVersion: 1;
  readonly enabled: boolean;
  /** The monitor level in dB, within the sheet's range. */
  readonly gainDb: number;
}

/** A level outside the sheet's range, or not a number, is brought to the
 * nearest end of it; only a document that is not a document is discarded. */
export function clampVoiceMonitorGainDb(gainDb: number): number {
  if (!Number.isFinite(gainDb)) return VOICE_MONITOR_GAIN_DEFAULT_DB;
  return Math.max(
    VOICE_MONITOR_GAIN_MIN_DB,
    Math.min(VOICE_MONITOR_GAIN_MAX_DB, gainDb),
  );
}

export class VoiceMonitorPreferenceStore {
  constructor(private readonly api: PlaybackPreferenceApi = nativeApi) {}

  /** A missing or unreadable document is the default: off, at 0 dB. */
  async load(): Promise<VoiceMonitorPreference> {
    let raw: string | null;
    try {
      raw = await this.api.get(VOICE_MONITOR_PREFERENCE_KEY);
    } catch {
      return voiceMonitorDefaults();
    }
    if (raw === null) return voiceMonitorDefaults();
    try {
      return restoreVoiceMonitor(raw);
    } catch {
      return voiceMonitorDefaults();
    }
  }

  async save(
    next: Pick<VoiceMonitorPreference, 'enabled' | 'gainDb'>,
  ): Promise<VoiceMonitorPreference> {
    const preference: VoiceMonitorPreference = {
      formatVersion: 1,
      enabled: next.enabled === true,
      gainDb: clampVoiceMonitorGainDb(next.gainDb),
    };
    await this.api.set(
      VOICE_MONITOR_PREFERENCE_KEY,
      JSON.stringify(preference),
    );
    return preference;
  }
}

function voiceMonitorDefaults(): VoiceMonitorPreference {
  return {
    formatVersion: 1,
    enabled: false,
    gainDb: VOICE_MONITOR_GAIN_DEFAULT_DB,
  };
}

function restoreVoiceMonitor(text: string): VoiceMonitorPreference {
  if (text.length > 256)
    throw new RangeError('Voice monitor preference is invalid.');
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new RangeError('Voice monitor preference is invalid.');
  const value = raw as Record<string, unknown>;
  if (
    Object.keys(value).length !== 3 ||
    value.formatVersion !== 1 ||
    typeof value.enabled !== 'boolean' ||
    typeof value.gainDb !== 'number' ||
    !Number.isFinite(value.gainDb)
  )
    throw new RangeError('Unsupported voice monitor preference document.');
  return {
    formatVersion: 1,
    enabled: value.enabled,
    gainDb: clampVoiceMonitorGainDb(value.gainDb),
  };
}

export const voiceMonitorPreference = new VoiceMonitorPreferenceStore();
