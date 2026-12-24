import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultVoiceTakeEffects, isVoiceTakeAnchors, isVoiceTakeEffects, resolveVoiceTakeTimeline, type VoiceTakeSidecar } from '../../src/shared/voice-take'
import { prepareConformRequest } from '../../src/main/voice-take-conform'
import { VoiceTakeStore, createUnavailableVoiceNative } from '../../src/main/voice-takes'
import { stableVoiceSongId } from '../../src/renderer/src/audio/voice-song-id'

const fixtures = resolve(__dirname, '../../experiments/gpui-player/tests/fixtures/voice-takes')
const read = <T>(name: string): T => JSON.parse(readFileSync(join(fixtures, name), 'utf8')) as T

describe('shared Electron/GPUI voice fixtures (ADR 0019 WP3)', () => {
  it('accepts GPUI-written v1 sidecars through main’s real timeline/effects/conform validators and store', async () => {
    const sidecar = read<VoiceTakeSidecar>('gpui-sidecar.json')
    expect(isVoiceTakeEffects(sidecar.effects)).toBe(true)
    expect(isVoiceTakeAnchors(sidecar.anchors)).toBe(true)
    expect(resolveVoiceTakeTimeline(sidecar).effects).toEqual(sidecar.effects)
    const request = prepareConformRequest(sidecar, 48000, { outputRate: 48000, songDurationProjectFrames: 960000 })
    expect(request).toEqual(read('gpui-conform-request.json'))
    expect(request.effects).toEqual(sidecar.effects)
    expect(request.effects[0].enabled).toBe(false)
    expect(request.effects[0].params).toEqual({ manualOffsetSemitones: 2, preserveFormants: true })
    const root = mkdtempSync(join(tmpdir(), 'singz-gpui-voice-'))
    try {
      const dir = join(root, sidecar.songId); mkdirSync(dir)
      writeFileSync(join(dir, `${sidecar.takeId}.json`), JSON.stringify(sidecar))
      writeFileSync(join(dir, `${sidecar.takeId}.wav`), readFileSync(join(fixtures, 'orphan.wav')))
      const store = new VoiceTakeStore({ rootDir: root, native: createUnavailableVoiceNative() })
      const takes = await store.list(sidecar.songId)
      expect(takes).toHaveLength(1)
      expect(takes[0]).toMatchObject({ takeId: sidecar.takeId, status: 'complete', effects: sidecar.effects })
    } finally { rmSync(root, { force: true, recursive: true }) }
  })
  it('uses the exact same effect acceptance vectors as Rust', () => {
    const cases = read<{ name: string; effects: unknown; valid: boolean }[]>('effects.json')
    for (const test of cases) expect(isVoiceTakeEffects(test.effects), test.name).toBe(test.valid)
    const legacy = read<VoiceTakeSidecar>('electron-legacy.json')
    expect(resolveVoiceTakeTimeline(legacy).effects).toEqual(defaultVoiceTakeEffects())
  })
  it('hashes the same UTF-16 song vectors, including non-ASCII, drive letters and UNC paths', () => {
    const cases = read<{ path: string; projectDir: string | null; songId: string }[]>('song-ids.json')
    for (const vector of cases) expect(stableVoiceSongId(vector), vector.path).toBe(vector.songId)
  })
})
