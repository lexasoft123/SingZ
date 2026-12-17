/*
 * The Song output sheet's "Hear my voice" row (ADR 0020 decisions 10-12): each row
 * of the state table against a fake controller, the release flag and the missing
 * controller both leaving the sheet exactly as it was, the Settings link, and
 * every locale carrying real translations for the new strings.
 */
import React from 'react'
import { Platform, Switch } from 'react-native'
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'

jest.mock('@shopify/react-native-skia', () => {
  const React = require('react')
  const { View } = require('react-native')
  const wrap = (name: string) => Object.assign((props: any) => React.createElement(View, props, props.children), { displayName: name })
  return { Canvas: wrap('Canvas'), Group: wrap('Group'), RoundedRect: wrap('Rect'), BlurMask: wrap('Blur') }
})
jest.mock('react-native-reanimated', () => {
  const React = require('react')
  return {
    useSharedValue: (value: any) => React.useRef({ value }).current,
    useDerivedValue: (read: () => unknown) => ({ get value() { return read() } }),
    useReducedMotion: () => false,
    useFrameCallback: () => React.useMemo(() => ({ setActive: jest.fn() }), []),
  }
})

import type { PlaybackBackend } from '../src/playback/backend'
import { voiceMonitorAvailability, voiceMonitorShown } from '../src/playback/voice-monitor-availability'
import type { VoiceMonitorUi, VoiceMonitorView } from '../src/playback/voice-monitor-view'
import { PeakMeter } from '@singz/ui/native/meter'
import { SongOutputControls, SongOutputMonitor } from '../src/ui/SongOutput'
import { Bar } from '../src/ui/bits'
import { en } from '../src/i18n/en'
import { es419 } from '../src/i18n/es-419'
import { fil } from '../src/i18n/fil'
import { hi } from '../src/i18n/hi'
import { id } from '../src/i18n/id'
import { ja } from '../src/i18n/ja'
import { ko } from '../src/i18n/ko'
import { ms } from '../src/i18n/ms'
import { ptBR } from '../src/i18n/pt-BR'
import { ru } from '../src/i18n/ru'
import { th } from '../src/i18n/th'
import { tr } from '../src/i18n/tr'
import { vi } from '../src/i18n/vi'
import { zhCN } from '../src/i18n/zh-CN'
import { zhTW } from '../src/i18n/zh-TW'

const shipped = { ...voiceMonitorAvailability }
const flags = voiceMonitorAvailability as { ios: boolean; android: boolean }

const backend = { playing: false, readOutputMeter: () => ({ available: false }) } as unknown as PlaybackBackend
const output = new SongOutputMonitor(backend)

function fakeController(initial: Partial<VoiceMonitorView> = {}) {
  let view: VoiceMonitorView = { enabled: false, engaged: false, available: true, reason: '', gainDb: 0, queueMs: null, level: null, ...initial }
  const listeners = new Set<() => void>()
  const calls = { setEnabled: [] as [boolean, boolean][], setGain: [] as [number, boolean][], openSettings: 0, subscribed: 0 }
  const ui: VoiceMonitorUi = {
    snapshot: () => view,
    subscribe: listener => { calls.subscribed++; listeners.add(listener); return () => { listeners.delete(listener) } },
    setEnabled: async (on, fromUserTap) => { calls.setEnabled.push([on, fromUserTap]) },
    setGain: (db, commit) => { calls.setGain.push([db, commit]) },
    openSettings: () => { calls.openSettings++ },
  }
  return { ui, calls, change(next: Partial<VoiceMonitorView>) { view = { ...view, ...next }; act(() => { listeners.forEach(listener => listener()) }) } }
}

let tree: ReactTestRenderer | null = null
function render(voiceMonitor?: VoiceMonitorUi): ReactTestRenderer {
  act(() => {
    tree = renderer.create(<SongOutputControls monitor={output} gain={1} onGain={() => {}} onCommit={() => {}} saveState="saved" voiceMonitor={voiceMonitor} />)
  })
  return tree as unknown as ReactTestRenderer
}
const hostById = (root: ReactTestRenderer, testID: string): ReactTestInstance[] =>
  root.root.findAll(node => typeof node.type === 'string' && node.props.testID === testID)
const textOf = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(textOf).join('')
const line = (root: ReactTestRenderer): string => textOf(hostById(root, 'voice-monitor-line')[0])
const sw = (root: ReactTestRenderer): { value: boolean; disabled: boolean } => {
  const { value, disabled } = root.root.findByType(Switch).props
  return { value, disabled: !!disabled }
}

beforeEach(() => { flags.ios = true })
afterEach(() => {
  flags.ios = shipped.ios; flags.android = shipped.android
  if (tree) act(() => { tree!.unmount() })
  tree = null
  jest.restoreAllMocks()
})

describe('release flag', () => {
  it('ships off on both phones', () => {
    expect(shipped).toEqual({ ios: false, android: false })
    flags.ios = false
    expect(voiceMonitorShown('ios')).toBe(false)
    expect(voiceMonitorShown('android')).toBe(false)
    expect(voiceMonitorShown('web')).toBe(false)
  })
  it('turns one platform on without the other', () => {
    expect(voiceMonitorShown('ios')).toBe(true)
    expect(voiceMonitorShown('android')).toBe(false)
  })
})

describe('Hear my voice row, decision 10 state table', () => {
  it('works with a controller written as a class with ordinary methods', () => {
    class ClassController implements VoiceMonitorUi {
      private view: VoiceMonitorView = { enabled: true, engaged: true, available: true, reason: '', gainDb: 0, queueMs: 21.4, level: null }
      private listeners = new Set<() => void>()
      snapshot(): VoiceMonitorView { return this.view }
      subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
      async setEnabled(): Promise<void> {}
      setGain(): void {}
      openSettings(): void {}
    }
    const root = render(new ClassController())
    expect(line(root)).toBe('Your voice is on, delay about 21 ms')
  })
  it('wired or USB, engaged: switch on, the delay in ms', () => {
    const { ui } = fakeController({ enabled: true, engaged: true, queueMs: 21.4 })
    const root = render(ui)
    expect(line(root)).toBe('Your voice is on, delay about 21 ms')
    expect(sw(root)).toEqual({ value: true, disabled: false })
  })
  it.each([null, 0])('engaged with no queue (%s) states no delay figure', queueMs => {
    const { ui } = fakeController({ enabled: true, engaged: true, queueMs })
    const root = render(ui)
    expect(line(root)).toBe('Your voice is on in your headphones')
    expect(line(root)).not.toMatch(/\d/)
  })
  it.each([[false], [true]])('speaker or receiver (saved %s): switch disabled and keeps its saved value', enabled => {
    const { ui } = fakeController({ enabled, available: false, reason: 'route-speaker' })
    const root = render(ui)
    expect(line(root)).toBe('Plug in wired headphones to hear yourself')
    expect(sw(root)).toEqual({ value: enabled, disabled: true })
  })
  it.each(['route-bluetooth', 'route-wireless'] as const)('%s: disabled with the wireless line', reason => {
    const { ui } = fakeController({ available: false, reason })
    const root = render(ui)
    expect(line(root)).toBe('Not available on wireless headphones: the delay is too long')
    expect(sw(root)).toEqual({ value: false, disabled: true })
  })
  it('car: disabled with its own line', () => {
    const { ui } = fakeController({ available: false, reason: 'route-car' })
    const root = render(ui)
    expect(line(root)).toBe("Not available through the car's audio")
    expect(sw(root)).toEqual({ value: false, disabled: true })
  })
  it('device lost: disabled with the speaker line, keeping the saved value', () => {
    const { ui } = fakeController({ enabled: true, available: false, reason: 'device-lost' })
    const root = render(ui)
    expect(line(root)).toBe('Plug in wired headphones to hear yourself')
    expect(sw(root)).toEqual({ value: true, disabled: true })
  })
  it('route latency: disabled with its own line', () => {
    const { ui } = fakeController({ available: false, reason: 'route-latency' })
    const root = render(ui)
    expect(line(root)).toBe('The delay on this output is too long to hear yourself')
    expect(sw(root)).toEqual({ value: false, disabled: true })
  })
  it('background: saved on, waiting for the foreground, reads as ready', () => {
    const { ui } = fakeController({ enabled: true, available: true, reason: 'background' })
    const root = render(ui)
    expect(line(root)).toBe('On. You will hear yourself when the song plays')
    expect(sw(root)).toEqual({ value: true, disabled: false })
  })
  it('song on the legacy player: disabled, "Not available for this song"', () => {
    const { ui } = fakeController({ available: false, reason: 'legacy-song' })
    const root = render(ui)
    expect(line(root)).toBe('Not available for this song')
    expect(sw(root)).toEqual({ value: false, disabled: true })
  })
  it('permission denied: switch off and usable, the line and a Settings link', () => {
    const { ui, calls } = fakeController({ enabled: false, available: true, reason: 'permission' })
    const root = render(ui)
    expect(line(root)).toBe('Microphone access is off')
    expect(sw(root)).toEqual({ value: false, disabled: false })
    const link = hostById(root, 'voice-monitor-settings')
    expect(link).toHaveLength(1)
    expect(textOf(link[0])).toBe('Open Settings')
    expect(calls.openSettings).toBe(0)
    act(() => { root.root.find(node => node.props.testID === 'voice-monitor-settings' && typeof node.props.onPress === 'function').props.onPress() })
    expect(calls.openSettings).toBe(1)
  })
  it('lost mid-song: switch stays on, no longer engaged, the route line, live from the controller', () => {
    const { ui, change } = fakeController({ enabled: true, engaged: true, queueMs: 18 })
    const root = render(ui)
    expect(line(root)).toBe('Your voice is on, delay about 18 ms')
    change({ engaged: false, available: false, reason: 'route-speaker', queueMs: null })
    expect(line(root)).toBe('Plug in wired headphones to hear yourself')
    expect(sw(root)).toEqual({ value: true, disabled: true })
    expect(hostById(root, 'voice-monitor-settings')).toHaveLength(0)
  })
  it('the Settings link is only for a denied microphone', () => {
    for (const reason of ['', 'route-speaker', 'busy', 'error'] as const) {
      const { ui } = fakeController({ reason })
      const root = render(ui)
      expect(hostById(root, 'voice-monitor-settings')).toHaveLength(0)
      act(() => { root.unmount() }); tree = null
    }
  })
  it.each([
    ['', false, 'Hear yourself in wired headphones while you sing'],
    ['', true, 'On. You will hear yourself when the song plays'],
    ['route-unknown', false, 'Not available on this audio output: plug in wired headphones'],
    ['no-input', false, 'No microphone is available on this connection'],
    ['busy', false, 'The microphone is in use right now'],
    ['error', true, 'Could not start: turn it off and on to try again'],
  ] as const)('reason %p (saved %s) has its own line', (reason, enabled, text) => {
    const { ui } = fakeController({ reason, enabled, available: reason === '' || reason === 'error' })
    expect(line(render(ui))).toBe(text)
  })
  it('a tap on the switch is a user tap', () => {
    const { ui, calls } = fakeController()
    const root = render(ui)
    act(() => { root.root.findByType(Switch).props.onValueChange(true) })
    expect(calls.setEnabled).toEqual([[true, true]])
  })
})

describe('Hear my voice meter', () => {
  const meters = (root: ReactTestRenderer) => root.root.findAll(node => node.type === PeakMeter && node.props.testID === 'voice-monitor-meter')
  it('shows while engaged, reading the linear level as dBFS', () => {
    const { ui } = fakeController({ enabled: true, engaged: true, queueMs: 20, level: 0.5 })
    const meter = meters(render(ui))
    expect(meter).toHaveLength(1)
    expect(meter[0].props.db).toBeCloseTo(-6.02, 1)
    expect(meter[0].props.peakDb).toBeCloseTo(-6.02, 1)
  })
  it('sits idle while engaged with no reading yet or silence', () => {
    for (const level of [null, 0]) {
      const { ui } = fakeController({ enabled: true, engaged: true, level })
      const root = render(ui)
      expect(meters(root)).toHaveLength(1)
      expect(meters(root)[0].props.db).toBe(-Infinity)
      act(() => { root.unmount() }); tree = null
    }
  })
  it('is hidden when not engaged, even with a stale level, and goes away when the voice is lost', () => {
    const { ui, change } = fakeController({ enabled: true, engaged: false, level: 0.5 })
    const root = render(ui)
    expect(meters(root)).toHaveLength(0)
    change({ engaged: true })
    expect(meters(root)).toHaveLength(1)
    change({ engaged: false, available: false, reason: 'route-speaker', level: null })
    expect(meters(root)).toHaveLength(0)
  })
  it('follows the published level', () => {
    const { ui, change } = fakeController({ enabled: true, engaged: true, level: 0.1 })
    const root = render(ui)
    expect(meters(root)[0].props.db).toBeCloseTo(-20, 1)
    change({ level: 1 })
    expect(meters(root)[0].props.db).toBeCloseTo(0, 5)
  })
})

describe('Hear my voice level', () => {
  const bar = (root: ReactTestRenderer) => root.root.findAllByType(Bar).slice(-1)[0]
  it('maps the slider onto -36..+24 dB in half-dB steps, committing on release', () => {
    const { ui, calls } = fakeController({ enabled: true, gainDb: 3 })
    const root = render(ui)
    expect(bar(root).props.value).toBeCloseTo((3 + 36) / 60)
    expect(textOf(hostById(root, 'voice-monitor-gain')[0])).toBe('+3.0 dB')
    act(() => { bar(root).props.onChange(0.5) })
    act(() => { bar(root).props.onCommit(1) })
    act(() => { bar(root).props.onCommit(0) })
    act(() => { bar(root).props.onChange(0.6) })
    expect(calls.setGain).toEqual([[-6, false], [24, true], [-36, true], [0, false]])
  })
  it('follows the finger while the controller has not published yet', () => {
    const { ui } = fakeController({ enabled: true, gainDb: 0 })
    const root = render(ui)
    act(() => { bar(root).props.onChange(0.75) })
    expect(textOf(hostById(root, 'voice-monitor-gain')[0])).toBe('+9.0 dB')
    expect(bar(root).props.value).toBeCloseTo(0.75)
  })
  it('shows a negative level with a true minus and reads the published value back', () => {
    const { ui, change } = fakeController({ enabled: true, gainDb: -12 })
    const root = render(ui)
    expect(textOf(hostById(root, 'voice-monitor-gain')[0])).toBe('-12.0 dB')
    change({ gainDb: 0 })
    expect(textOf(hostById(root, 'voice-monitor-gain')[0])).toBe('0.0 dB')
  })
  it('stays live with the switch off, so the level can be set first', () => {
    const { ui, calls } = fakeController({ enabled: false, available: false, reason: 'route-speaker' })
    const root = render(ui)
    act(() => { bar(root).props.onCommit(0.6) })
    expect(calls.setGain).toEqual([[0, true]])
  })
})

describe('the sheet without the row', () => {
  const snapshotOf = (root: ReactTestRenderer): string => JSON.stringify(root.toJSON())
  const baseline = (): string => {
    const root = render()
    const out = snapshotOf(root)
    // not vacuous: this is the real sheet
    expect(hostById(root, 'song-output-mute')).toHaveLength(1)
    expect(hostById(root, 'song-output-save-state')).toHaveLength(1)
    expect(hostById(root, 'voice-monitor-row')).toHaveLength(0)
    act(() => { root.unmount() }); tree = null
    return out
  }
  it('renders exactly as before while the platform flag is off, even with a controller', () => {
    const before = baseline()
    flags.ios = false
    const { ui, calls } = fakeController({ enabled: true, engaged: true, queueMs: 20 })
    const root = render(ui)
    expect(snapshotOf(root)).toBe(before)
    expect(hostById(root, 'voice-monitor-row')).toHaveLength(0)
    expect(root.root.findAllByType(Switch)).toHaveLength(0)
    expect(calls.subscribed).toBe(0)
  })
  it('renders exactly as before with no controller, even with the flag on', () => {
    const before = baseline()
    const root = render()
    expect(snapshotOf(root)).toBe(before)
    expect(root.root.findAllByType(Switch)).toHaveLength(0)
  })
  it('keys on the running platform', () => {
    jest.replaceProperty(Platform, 'OS', 'android')
    const { ui, calls } = fakeController()
    const root = render(ui)
    expect(hostById(root, 'voice-monitor-row')).toHaveLength(0)
    expect(calls.subscribed).toBe(0)
    act(() => { root.unmount() }); tree = null
    flags.android = true
    expect(hostById(render(ui), 'voice-monitor-row')).toHaveLength(1)
  })
  it('appears under the song level when both hold', () => {
    const { ui, calls } = fakeController()
    const root = render(ui)
    expect(hostById(root, 'voice-monitor-row')).toHaveLength(1)
    expect(calls.subscribed).toBe(1)
    act(() => { root.unmount() }); tree = null
    expect(calls.subscribed).toBe(1)
  })
})

describe('translations of the new strings', () => {
  const locales = { 'es-419': es419, fil, hi, id, ja, ko, ms, 'pt-BR': ptBR, ru, th, tr, vi, 'zh-CN': zhCN, 'zh-TW': zhTW } as const
  const keys = Object.keys(en).filter(key => key.startsWith('phone.player.monitor.')) as (keyof typeof en)[]
  it('has the full key set in English', () => { expect(keys.length).toBeGreaterThanOrEqual(18) })
  it.each(Object.entries(locales))('%s translates every key instead of copying English', (_name, dict) => {
    const d = dict as Record<string, string>
    expect(keys.filter(key => !d[key] || d[key] === en[key])).toEqual([])
  })
  it('the delay line keeps its {ms} in every language', () => {
    for (const dict of Object.values(locales)) expect((dict as Record<string, string>)['phone.player.monitor.lineEngaged']).toContain('{ms}')
  })
})
