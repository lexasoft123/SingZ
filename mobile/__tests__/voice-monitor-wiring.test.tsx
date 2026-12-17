import React from 'react'
import ReactTestRenderer from 'react-test-renderer'
import { AppState, NativeModules, View } from 'react-native'
import type { MultitrackEngine } from '../src/engine'
import { t } from '../src/i18n'
import type {
  LoadedProject,
  NativePlaybackHandle,
  NativePlaybackViewState
} from '../src/projects'
import type { VoiceMonitorForPlayer, VoiceMonitorSong } from '../src/playback/voice-monitor'

// The stage stack is rendered directly below; supply its navigation lifecycle.
jest.mock('@react-navigation/native', () => ({
  ...jest.requireActual('@react-navigation/native'),
  useIsFocused: () => true,
  useNavigation: () => ({ addListener: () => () => {}, getParent: () => undefined })
}))

jest.mock('@react-navigation/native-stack', () => {
  const React = require('react')
  const navigation = {
    canGoBack: () => false,
    goBack: jest.fn(),
    navigate: jest.fn()
  }
  return {
    createNativeStackNavigator: () => ({
      Navigator: ({ children }: { children: React.ReactNode }) => <>{children}</>,
      Screen: ({
        name,
        children
      }: {
        name: string
        children?: ((args: { navigation: typeof navigation }) => React.ReactNode) | React.ReactNode
      }) =>
        name === 'Stage' && typeof children === 'function'
          ? children({ navigation })
          : null
    })
  }
})

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 })
}))

jest.mock('react-native-reanimated', () => {
  const React = require('react')
  const { View, ScrollView } = require('react-native')
  return {
    __esModule: true,
    default: { View, ScrollView },
    runOnUI: (work: (...args: unknown[]) => unknown) => work,
    scrollTo: jest.fn(),
    useAnimatedRef: () => React.useRef(null),
    useReducedMotion: () => false,
    useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
    useFrameCallback: () => React.useRef({ setActive: jest.fn() }).current,
    useScrollOffset: jest.fn(),
    useSharedValue: (value: unknown) => React.useRef({ value }).current
  }
})

jest.mock('../src/ui/SkiaLyrics', () => ({
  __esModule: true,
  default: () => null,
  layoutColumn: () => ({ boxes: [], height: 0 }),
  useLyricFonts: () => null
}))

jest.mock('../src/ui/CatalogScreen', () => () => null)

// The Lock Screen controller, absent unless a test installs one.
const mockNowPlaying: { controller: unknown } = { controller: null }
jest.mock('../src/playback/now-playing', () => ({
  ...jest.requireActual('../src/playback/now-playing'),
  nowPlaying: () => mockNowPlaying.controller
}))

// The release flag, switched per test. `mock`-prefixed so the factory may read it.
const mockFlag = { ios: false }
jest.mock('../src/playback/voice-monitor-availability', () => ({
  voiceMonitorAvailability: { ios: false, android: false },
  voiceMonitorShown: (platform: string) => platform === 'ios' && mockFlag.ios
}))

import PlayerScreen from '../src/ui/PlayerScreen'
import { PlayerRoute } from '../src/ui/RootNavigator'
import {
  VoiceMonitorController,
  releaseVoiceMonitorForMic,
  sharedVoiceMonitor
} from '../src/playback/voice-monitor'

function nativeHarness(): {
  project: LoadedProject
  handle: NativePlaybackHandle
  publish: (patch: Partial<NativePlaybackViewState>) => void
} {
  let state: NativePlaybackViewState = {
    phase: 'prepared',
    generation: 11,
    positionSec: 1,
    renderedPositionSec: 1,
    durationSec: 12,
    displayLatencySec: 0,
    audibleFrames: 0,
    countInStatus: null,
    regionState: null,
    terminalReason: 'none',
    error: null
  }
  const listeners = new Set<() => void>()
  const publish = (patch: Partial<NativePlaybackViewState>): void => {
    state = { ...state, ...patch }
    listeners.forEach(listener => listener())
  }
  const handle: NativePlaybackHandle = {
    kind: 'ios-native',
    lanes: [{ id: 'vocals', label: 'Vocals', color: '#e64b3c', custom: false, totalFrames: 576_000 }],
    transportControls: true,
    mixerControls: true,
    snapshot: () => state,
    swapsInPlace: () => false,
    clock: () => ({
      renderedSec: state.renderedPositionSec,
      playing: state.phase === 'playing',
      preRoll: false,
      floorSec: null,
      live: false,
      countIn: state.countInStatus
    }),
    setDisplayTrim: jest.fn(),
    lanePeaks: jest.fn(async () => null),
    subscribe: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: jest.fn(async () => {
      publish({ phase: 'playing' })
      return { kind: 'started' as const }
    }),
    pause: jest.fn(async () => {
      publish({ phase: 'paused' })
    }),
    seek: jest.fn(async () => undefined),
    setLoop: jest.fn(async () => undefined),
    clearLoop: jest.fn(async () => undefined),
    reanchorTransport: jest.fn(async () => undefined),
    setLaneControl: jest.fn(async () => undefined),
    setMasterGain: jest.fn(async () => undefined),
    previewClick: jest.fn(async () => undefined),
    setPitchTempo: jest.fn(async () => undefined),
    setTraining: jest.fn(async () => undefined),
    stop: jest.fn(async () => undefined),
    unload: jest.fn(async () => undefined)
  }
  return {
    handle,
    publish,
    project: {
      name: 'Native song',
      doc: {
        version: 2,
        name: 'Native song',
        songFile: 'song.flac',
        savedAt: '',
        settings: { transpose: 0, tracks: {} }
      },
      lyrics: null,
      stems: [],
      nativePlayback: handle
    }
  }
}

const legacyEngine = {} as MultitrackEngine

function playButton(tree: ReactTestRenderer.ReactTestRenderer): ReactTestRenderer.ReactTestInstance {
  const label = t('phone.player.transport.play')
  const found = tree.root.findAll(
    node => typeof node.props.onPress === 'function' && node.props.accessibilityLabel === label
  )
  expect(found.length).toBeGreaterThan(0)
  return found[0]
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) await Promise.resolve()
}

function fakeVoiceMonitor(order: string[]): VoiceMonitorForPlayer & {
  songs: VoiceMonitorSong[]
  detach: jest.Mock
} {
  const songs: VoiceMonitorSong[] = []
  const detach = jest.fn(() => {
    order.push('detach')
  })
  const view = {
    enabled: false,
    engaged: false,
    available: true,
    reason: '' as const,
    gainDb: 0,
    queueMs: null,
    level: null
  }
  return {
    songs,
    detach,
    snapshot: () => view,
    subscribe: () => () => undefined,
    setEnabled: jest.fn(async () => undefined),
    setGain: jest.fn(),
    openSettings: jest.fn(),
    attach: jest.fn((song: VoiceMonitorSong) => {
      order.push('attach')
      songs.push(song)
      return detach
    }),
    beforePlay: jest.fn(async () => {
      order.push('beforePlay')
    }),
    afterStop: jest.fn(async () => {
      order.push('afterStop')
    }),
    setForeground: jest.fn((active: boolean) => {
      order.push(`foreground:${active}`)
    }),
    setTabShown: jest.fn((shown: boolean) => {
      order.push(`tab:${shown}`)
    })
  }
}

afterEach(() => {
  mockFlag.ios = false
})

describe('the release flag: Play is today\'s path', () => {
  it('with the flag off the Player route builds no controller, reads no module and Play calls nothing new', async () => {
    const reads = jest.fn(() => undefined)
    const descriptor = Object.getOwnPropertyDescriptor(NativeModules, 'VoiceMonitor')
    Object.defineProperty(NativeModules, 'VoiceMonitor', { configurable: true, get: reads })
    const hooks = (['attach', 'beforePlay', 'afterStop', 'setForeground', 'setTabShown', 'releaseForMic'] as const).map(name =>
      jest.spyOn(VoiceMonitorController.prototype, name)
    )
    const h = nativeHarness()
    let tree!: ReactTestRenderer.ReactTestRenderer
    try {
      await ReactTestRenderer.act(async () => {
        tree = ReactTestRenderer.create(
          <View>
            <PlayerRoute
              active
              engine={legacyEngine}
              project={h.project}
              route={null}
              trimMs={0}
              onTrim={jest.fn()}
              onBack={jest.fn()}
              onClosed={jest.fn()}
            />
          </View>
        )
        await Promise.resolve()
      })
      expect(sharedVoiceMonitor('ios')).toBeNull()
      ReactTestRenderer.act(() => {
        playButton(tree).props.onPress()
      })
      await ReactTestRenderer.act(async () => {
        await flush()
      })
      expect(h.handle.start).toHaveBeenCalledTimes(1)
      await ReactTestRenderer.act(async () => {
        h.publish({ phase: 'paused' })
        await flush()
      })
      await expect(releaseVoiceMonitorForMic()).resolves.toBeUndefined()
      for (const hook of hooks) expect(hook).not.toHaveBeenCalled()
      expect(reads).not.toHaveBeenCalled()
    } finally {
      hooks.forEach(hook => hook.mockRestore())
      if (descriptor) Object.defineProperty(NativeModules, 'VoiceMonitor', descriptor)
      else delete (NativeModules as Record<string, unknown>).VoiceMonitor
      await ReactTestRenderer.act(async () => {
        tree?.unmount()
      })
    }
  })

  it('with the flag on the Player route hands the screen the one controller, and Play goes through it', async () => {
    mockFlag.ios = true
    const h = nativeHarness()
    let tree!: ReactTestRenderer.ReactTestRenderer
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(
        <View>
          <PlayerRoute
            active
            engine={legacyEngine}
            project={h.project}
            route={null}
            trimMs={0}
            onTrim={jest.fn()}
            onBack={jest.fn()}
            onClosed={jest.fn()}
          />
        </View>
      )
      await Promise.resolve()
    })
    expect(sharedVoiceMonitor('ios')).not.toBeNull()
    const beforePlay = jest.spyOn(VoiceMonitorController.prototype, 'beforePlay')
    ReactTestRenderer.act(() => {
      playButton(tree).props.onPress()
    })
    await ReactTestRenderer.act(async () => {
      await flush()
    })
    expect(beforePlay).toHaveBeenCalledTimes(1)
    expect(h.handle.start).toHaveBeenCalledTimes(1)
    beforePlay.mockRestore()
    await ReactTestRenderer.act(async () => {
      tree.unmount()
    })
  })
})

describe('PlayerScreen and the voice monitor hooks', () => {
  async function mount(
    monitor: VoiceMonitorForPlayer | undefined,
    h = nativeHarness(),
    props: { active?: boolean } = {}
  ) {
    let tree!: ReactTestRenderer.ReactTestRenderer
    const element = (active: boolean) => (
      <View>
        <PlayerScreen
          active={active}
          engine={legacyEngine}
          project={h.project}
          route={null}
          trimMs={0}
          onTrim={jest.fn()}
          onBack={jest.fn()}
          voiceMonitor={monitor}
        />
      </View>
    )
    await ReactTestRenderer.act(async () => {
      tree = ReactTestRenderer.create(element(props.active ?? true))
      await Promise.resolve()
    })
    return { tree, h, rerender: (active: boolean) => ReactTestRenderer.act(async () => tree.update(element(active))) }
  }

  it('attaches the song, and detaches it when the Player closes', async () => {
    const order: string[] = []
    const monitor = fakeVoiceMonitor(order)
    const { tree } = await mount(monitor)
    expect(monitor.attach).toHaveBeenCalledTimes(1)
    expect(monitor.songs[0].backend.kind).toBe('ios-native')
    expect(monitor.detach).not.toHaveBeenCalled()
    await ReactTestRenderer.act(async () => {
      tree.unmount()
    })
    expect(monitor.detach).toHaveBeenCalledTimes(1)
  })

  it('Play waits for beforePlay, then starts; stopping calls afterStop once', async () => {
    const order: string[] = []
    const monitor = fakeVoiceMonitor(order)
    const { tree, h } = await mount(monitor)
    let release!: () => void
    ;(monitor.beforePlay as jest.Mock).mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          order.push('beforePlay')
          release = resolve
        })
    )
    ReactTestRenderer.act(() => {
      playButton(tree).props.onPress()
    })
    await ReactTestRenderer.act(async () => {
      await flush()
    })
    expect(monitor.beforePlay).toHaveBeenCalledTimes(1)
    expect(h.handle.start).not.toHaveBeenCalled()
    await ReactTestRenderer.act(async () => {
      release()
      await flush()
    })
    expect(h.handle.start).toHaveBeenCalledTimes(1)
    expect(monitor.afterStop).not.toHaveBeenCalled()
    await ReactTestRenderer.act(async () => {
      h.publish({ phase: 'paused' })
      await flush()
    })
    expect(monitor.afterStop).toHaveBeenCalledTimes(1)
    await ReactTestRenderer.act(async () => {
      tree.unmount()
    })
  })

  it('carries the app state and the tab separately: a tab switch is not the app going to the background', async () => {
    const order: string[] = []
    const monitor = fakeVoiceMonitor(order)
    const handlers = new Set<(state: string) => void>()
    const appState = (state: string): void => handlers.forEach(handler => handler(state))
    const remove = jest.fn()
    // Replaced and put back by hand: the preset's AppState is itself a mock, and
    // a spy's restore would reset it to a function that returns nothing.
    const originalListener = AppState.addEventListener
    ;(AppState as { addEventListener: unknown }).addEventListener = jest.fn(
      (_type: string, handler: (state: string) => void) => {
        handlers.add(handler)
        return { remove: () => { handlers.delete(handler); remove() } }
      }
    )
    const original = AppState.currentState
    ;(AppState as { currentState: string }).currentState = 'active'
    try {
      const { tree, rerender } = await mount(monitor)
      expect(monitor.setForeground).toHaveBeenLastCalledWith(true)
      expect(monitor.setTabShown).toHaveBeenLastCalledWith(true)
      await ReactTestRenderer.act(async () => {
        appState('background')
      })
      expect(monitor.setForeground).toHaveBeenLastCalledWith(false)
      await ReactTestRenderer.act(async () => {
        appState('active')
      })
      expect(monitor.setForeground).toHaveBeenLastCalledWith(true)
      // the Songs tab hidden with the app in front: the tab, not the app state
      const foregrounds = (monitor.setForeground as jest.Mock).mock.calls.length
      await rerender(false)
      expect(monitor.setTabShown).toHaveBeenLastCalledWith(false)
      expect(monitor.setForeground).toHaveBeenLastCalledWith(true)
      expect((monitor.setForeground as jest.Mock).mock.calls.length).toBe(foregrounds)
      await rerender(true)
      expect(monitor.setTabShown).toHaveBeenLastCalledWith(true)
      expect(monitor.setForeground).toHaveBeenLastCalledWith(true)
      await ReactTestRenderer.act(async () => {
        tree.unmount()
      })
      expect(remove).toHaveBeenCalled()
    } finally {
      ;(AppState as { currentState: string }).currentState = original
      ;(AppState as { addEventListener: unknown }).addEventListener = originalListener
    }
  })

  it('the Lock Screen Play and toggle go through beforePlay too; a pause does not', async () => {
    const order: string[] = []
    const monitor = fakeVoiceMonitor(order)
    let target!: { actions: { play(): unknown; toggle(): unknown; pause(): unknown } }
    mockNowPlaying.controller = {
      keepsPlayingInBackground: false,
      attach: jest.fn((next: typeof target) => {
        target = next
        return () => undefined
      })
    }
    try {
      const { tree, h } = await mount(monitor)
      ;(h.handle.start as jest.Mock).mockImplementation(async () => {
        order.push('start')
        h.publish({ phase: 'playing' })
        return { kind: 'started' as const }
      })
      await ReactTestRenderer.act(async () => {
        target.actions.play()
        await flush()
      })
      expect(order.filter(step => step === 'beforePlay' || step === 'start')).toEqual(['beforePlay', 'start'])
      // pausing a playing song is not a Play: no session change is asked for
      order.length = 0
      await ReactTestRenderer.act(async () => {
        target.actions.toggle()
        await flush()
      })
      expect(order).not.toContain('beforePlay')
      await ReactTestRenderer.act(async () => {
        h.publish({ phase: 'paused' })
        await flush()
      })
      order.length = 0
      await ReactTestRenderer.act(async () => {
        target.actions.toggle()
        await flush()
      })
      expect(order.filter(step => step === 'beforePlay' || step === 'start')).toEqual(['beforePlay', 'start'])
      await ReactTestRenderer.act(async () => {
        tree.unmount()
      })
    } finally {
      mockNowPlaying.controller = null
    }
  })

  it('without a controller the screen attaches and calls nothing', async () => {
    const { tree, h } = await mount(undefined)
    ReactTestRenderer.act(() => {
      playButton(tree).props.onPress()
    })
    await ReactTestRenderer.act(async () => {
      await flush()
    })
    expect(h.handle.start).toHaveBeenCalledTimes(1)
    await ReactTestRenderer.act(async () => {
      tree.unmount()
    })
  })
})
