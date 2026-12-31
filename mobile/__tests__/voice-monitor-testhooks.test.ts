/**
 * The Debug-only override that lets the drivers show the "Hear my voice" switch
 * while the shipping flags stay off (ADR 0020 decision 12, package 5).
 *
 * The negative controls are the point: in a release bundle (`__DEV__` false) the
 * override is unreachable and the hooks are never loaded, and with the override
 * unset the shipping flags decide, exactly as before.
 */

type Bag = Record<string, unknown>
const bag = (): Bag => (globalThis as unknown as { __test?: Bag }).__test ?? {}
const clearBag = (): void => {
  delete (globalThis as unknown as { __test?: Bag }).__test
}

describe('voice monitor driver hooks', () => {
  const globals = globalThis as unknown as { __DEV__?: boolean }
  const dev = globals.__DEV__

  afterEach(() => {
    globals.__DEV__ = dev
    clearBag()
    jest.resetModules()
  })

  it('shows the switch only when a driver says so, and only for the platform it names', () => {
    jest.isolateModules(() => {
      const { voiceMonitorShown, voiceMonitorAvailability } = require('../src/playback/voice-monitor-availability')
      expect(voiceMonitorAvailability).toEqual({ ios: false, android: false })
      expect(voiceMonitorShown('ios')).toBe(false)
      bag().voiceMonitorShown = { ios: true }
      expect(voiceMonitorShown('ios')).toBe(true)
      expect(voiceMonitorShown('android')).toBe(false)
      // false overrides too: a driver can prove the hidden row on a build whose flag is on
      bag().voiceMonitorShown = { ios: false }
      expect(voiceMonitorShown('ios')).toBe(false)
      bag().voiceMonitorShown = undefined
      expect(voiceMonitorShown('ios')).toBe(false)
      // the shipping object itself is never written to
      expect(voiceMonitorAvailability).toEqual({ ios: false, android: false })
    })
  })

  it('registers its hooks on the dev bag and show() drives the override', () => {
    jest.isolateModules(() => {
      require('../src/playback/voice-monitor-availability')
      const hooks = (bag().voiceMonitor ?? null) as null | {
        show(on: boolean | null): { shown: boolean; override: unknown } | null
        facts(): { shown: boolean; shippingFlags: unknown; moduleLoaded: boolean }
      }
      expect(hooks).not.toBeNull()
      expect(hooks!.facts().shown).toBe(false)
      const on = hooks!.show(true)
      expect(on?.shown).toBe(true)
      expect(on?.override).toEqual({ ios: true, android: true })
      // the shipping flags do not move
      expect(hooks!.facts().shippingFlags).toEqual({ ios: false, android: false })
      expect(hooks!.show(null)?.shown).toBe(false)
      // no native module under jest: the facts say so rather than throwing
      expect(hooks!.facts().moduleLoaded).toBe(false)
    })
  })

  it('is unreachable in a release bundle: no override is read and no hook is loaded', () => {
    globals.__DEV__ = false
    jest.isolateModules(() => {
      // the dev bag does not exist in a release bundle (testhooks.ts is null there)
      expect(require('../src/ui/testhooks').TEST).toBeNull()
      // a bag somebody made anyway is not read
      ;(globalThis as unknown as { __test?: Bag }).__test = { voiceMonitorShown: { ios: true, android: true } }
      const { voiceMonitorShown } = require('../src/playback/voice-monitor-availability')
      expect(voiceMonitorShown('ios')).toBe(false)
      expect(voiceMonitorShown('android')).toBe(false)
      expect(bag().voiceMonitor).toBeUndefined()
    })
  })
})
