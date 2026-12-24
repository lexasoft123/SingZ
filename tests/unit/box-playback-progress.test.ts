import { describe, expect, it } from 'vitest'

const { playbackAdvanced } = require('../shared/box-playback-progress.cjs') as {
  playbackAdvanced: (before: object, after: object, platform: string, driverless?: boolean) => boolean
}
const status = (quality: string, audible: string, rendered: string, generation = '1') => ({
  audibleProjectionQuality: quality, audibleProjectFrame: audible, renderedProjectFrame: rendered, generation
})

describe('Box E2E playback progress', () => {
  it('requires audible progress when the presentation clock is available', () => {
    const before = status('current', '10', '100')
    expect(playbackAdvanced(before, status('current', '11', '101'), 'linux')).toBe(true)
    expect(playbackAdvanced(before, status('current', '10', '101'), 'linux')).toBe(false)
  })
  it('accepts producer progress only for the Linux driverless unavailable clock', () => {
    const before = status('unavailable', '0', '100')
    expect(playbackAdvanced(before, status('unavailable', '0', '101'), 'linux', true)).toBe(true)
    expect(playbackAdvanced(before, status('unavailable', '0', '101'), 'linux', false)).toBe(false)
    expect(playbackAdvanced(before, status('unavailable', '0', '100'), 'linux', true)).toBe(false)
    expect(playbackAdvanced(before, status('unavailable', '0', '101'), 'darwin', true)).toBe(false)
    expect(playbackAdvanced(before, status('unavailable', '1', '101'), 'linux', true)).toBe(false)
    expect(playbackAdvanced(before, status('unavailable', '0', '101', '2'), 'linux', true)).toBe(false)
    expect(playbackAdvanced(before, status('current', '10', '101'), 'linux', true)).toBe(false)
  })
})
