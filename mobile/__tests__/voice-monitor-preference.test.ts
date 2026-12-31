import {
  VOICE_MONITOR_PREFERENCE_KEY,
  VoiceMonitorPreferenceStore,
  clampVoiceMonitorGainDb,
  type PlaybackPreferenceApi,
} from '../src/playback/preferences';

function memoryPreference(initial: string | null = null): {
  readonly api: PlaybackPreferenceApi;
  readonly get: jest.Mock;
  readonly set: jest.Mock;
} {
  let value = initial;
  const get = jest.fn(async () => value);
  const set = jest.fn(async (_key: string, next: string) => {
    value = next;
  });
  return { api: { get, set }, get, set };
}

const OFF = { formatVersion: 1, enabled: false, gainDb: 0 };

describe('voice monitor preference', () => {
  it('lives under its own key and is off at 0 dB until the singer changes it', async () => {
    const memory = memoryPreference();
    await expect(new VoiceMonitorPreferenceStore(memory.api).load()).resolves.toEqual(OFF);
    expect(VOICE_MONITOR_PREFERENCE_KEY).toBe('singz.playback.voice-monitor');
    expect(memory.get).toHaveBeenCalledWith('singz.playback.voice-monitor');
    expect(memory.set).not.toHaveBeenCalled();
  });

  it('round-trips the strict format-1 document', async () => {
    const memory = memoryPreference();
    const store = new VoiceMonitorPreferenceStore(memory.api);
    await expect(store.save({ enabled: true, gainDb: -6.5 })).resolves.toEqual({
      formatVersion: 1,
      enabled: true,
      gainDb: -6.5,
    });
    expect(memory.set).toHaveBeenCalledWith(
      'singz.playback.voice-monitor',
      JSON.stringify({ formatVersion: 1, enabled: true, gainDb: -6.5 }),
    );
    await expect(store.load()).resolves.toEqual({
      formatVersion: 1,
      enabled: true,
      gainDb: -6.5,
    });
  });

  it.each(([
    'not-json',
    '',
    'null',
    '[]',
    '7',
    '{"formatVersion":1,"enabled":true}',
    '{"formatVersion":1,"enabled":true,"gainDb":0,"extra":1}',
    '{"formatVersion":2,"enabled":true,"gainDb":0}',
    '{"formatVersion":1,"enabled":"yes","gainDb":0}',
    '{"formatVersion":1,"enabled":true,"gainDb":"loud"}',
    '{"formatVersion":1,"enabled":true,"gainDb":null}',
    `{"formatVersion":1,"enabled":true,"gainDb":0,"pad":"${'x'.repeat(300)}"}`,
  ]).map(raw => [raw.slice(0, 60), raw]))('a corrupt or future document loads the defaults, never a half-trusted one: %s', async (_label, raw) => {
    const store = new VoiceMonitorPreferenceStore(memoryPreference(raw).api);
    await expect(store.load()).resolves.toEqual(OFF);
  });

  it('an unreadable store loads the defaults', async () => {
    const api: PlaybackPreferenceApi = {
      get: async () => {
        throw new Error('storage unavailable');
      },
      set: async () => undefined,
    };
    await expect(new VoiceMonitorPreferenceStore(api).load()).resolves.toEqual(OFF);
  });

  it.each([
    [-100, -36],
    [-36, -36],
    [-35.9, -35.9],
    [0, 0],
    [24, 24],
    [24.1, 24],
    [999, 24],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
    [Number.NEGATIVE_INFINITY, 0],
  ])('gain %p clamps to %p', (gainDb, expected) => {
    expect(clampVoiceMonitorGainDb(gainDb)).toBe(expected);
  });

  it('clamps a stored out-of-range level on load and on save', async () => {
    const stored = memoryPreference('{"formatVersion":1,"enabled":true,"gainDb":80}');
    await expect(new VoiceMonitorPreferenceStore(stored.api).load()).resolves.toEqual({
      formatVersion: 1,
      enabled: true,
      gainDb: 24,
    });
    const memory = memoryPreference();
    const store = new VoiceMonitorPreferenceStore(memory.api);
    await expect(store.save({ enabled: false, gainDb: -90 })).resolves.toEqual({
      formatVersion: 1,
      enabled: false,
      gainDb: -36,
    });
    expect(JSON.parse(memory.set.mock.calls[0][1] as string)).toEqual({
      formatVersion: 1,
      enabled: false,
      gainDb: -36,
    });
  });

  it('saving the switch does not touch the native-playback or streaming preferences', async () => {
    const memory = memoryPreference();
    await new VoiceMonitorPreferenceStore(memory.api).save({ enabled: true, gainDb: 3 });
    expect(memory.set.mock.calls.map(call => call[0])).toEqual(['singz.playback.voice-monitor']);
  });
});
