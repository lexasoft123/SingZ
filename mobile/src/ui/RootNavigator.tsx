import { useQuickStart } from './QuickStart'
import { tabModalListeners } from './tab-modal-dismissal'
import { AudioDiagnosticsScreen } from './AudioDiagnosticsScreen'
import { nativePlayback } from '../playback/native'
import { sharedVoiceMonitor } from '../playback/voice-monitor'
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, AppState, StyleSheet, View } from 'react-native'
import type { MultitrackEngine } from '../engine'
import type { RouteLatency } from '../latency'
import { log } from '../log'
import type { ProjectDoc } from '../model'
import { t } from '../i18n'
import {
  flushMetronomeForLifecycle,
  MetronomeBackgroundFailureDelivery
} from '../playback/metronome-durability'
import { releaseProject, type LoadedProject } from '../projects'
import AddSongSheet, { type AddSongRequest } from './AddSongSheet'
import { TorrentScreen, torrentsEnabled } from '../features/torrent-feature'
import type { PickedFile } from '../writer'
import CatalogScreen from './CatalogScreen'
import LogPanel from './LogPanel'
import PlayerScreen from './PlayerScreen'
import SettingsScreen from './SettingsScreen'
import WhatsNewScreen, { NEWS_SEEN_KEY } from './WhatsNewScreen'
import { RELEASE_VERSION, releaseHighlights } from '../../../src/shared/release-highlights'
import { getStoredText } from '../latency'
import { getLocale } from '../i18n'
import { Platform } from 'react-native'
import { C, NATIVE_SHEET_FIT_SUPPORTED } from './bits'
import { TEST } from './testhooks'

type RootStackParamList = {
  Catalog: undefined
  Player: undefined
  AddSong: undefined
  Torrent: undefined
  Log: undefined
  Settings: undefined
  Diagnostics: undefined
  WhatsNew: undefined
}

const Stack = createNativeStackNavigator<RootStackParamList>()

/**
 * Owns one loaded song for exactly as long as its Player route exists.
 *
 * LoadedProject contains native AudioBuffers, so it deliberately never enters
 * route params or navigation state. A cancelled native swipe leaves the route
 * mounted and therefore leaves the audio alone; a completed pop unmounts the
 * route and releases the engine before releasing the buffers.
 */
export function PlayerRoute({
  active = true,
  engine,
  project,
  route = null,
  trimMs = 0,
  onTrim = () => undefined,
  onTrainingFacts,
  onFallback = () => undefined,
  onBack,
  onClosed
}: {
  active?: boolean
  engine: MultitrackEngine
  project: LoadedProject
  route?: RouteLatency | null
  trimMs?: number
  onTrim?: (ms: number) => void
  onTrainingFacts?: (facts: {
    keyInfo: NonNullable<NonNullable<ProjectDoc['settings']>['key']> | null
    transpose: number
  }) => void
  onFallback?: (project: LoadedProject) => void
  onBack: () => void
  onClosed: (project: LoadedProject) => void
}): React.JSX.Element {
  const ownedProject = useRef(project)
  ownedProject.current = project
  // Built only while the release flag shows the switch; null, and so nothing
  // constructed and no prop passed, while it is off.
  const [voiceMonitor] = useState(() => sharedVoiceMonitor())
  // The native pre-start fallback replaces the buffer-free project in place.
  // Route ownership ends only on unmount; cleaning on every prop replacement
  // would mark the still-visible fallback player closed and release its PCM.
  useEffect(() => () => onClosed(ownedProject.current), [onClosed])
  return (
    <PlayerScreen
      active={active}
      engine={engine}
      project={project}
      route={route}
      trimMs={trimMs}
      onTrim={onTrim}
      onTrainingFacts={onTrainingFacts}
      onBack={onBack}
      onFallback={onFallback}
      voiceMonitor={voiceMonitor ?? undefined}
    />
  )
}

/**
 * Screen options for the Player route.
 *
 * The swipe-back gesture used to be switched off whenever the project carried
 * a native handle, which made the two playback backends feel like different
 * apps: the same screen, and the singer's habitual edge-swipe silently did
 * nothing. Nothing about native playback needs it off — the metronome flush
 * runs from the route's cleanup for both backends, and closePlayerProject
 * already sequences the native unload ahead of releasing legacy ownership,
 * whether the pop came from the button or from a gesture.
 */
export function playerScreenOptions(): {
  gestureEnabled: boolean
  fullScreenGestureEnabled: boolean
} {
  return { gestureEnabled: true, fullScreenGestureEnabled: false }
}

export function closePlayerProject(engine: MultitrackEngine, project: LoadedProject): void {
  const releaseLegacyOwnership = (): void => {
    engine.unload()
    releaseProject(project)
  }
  if (!project.nativePlayback) {
    releaseLegacyOwnership()
    return
  }
  void project.nativePlayback
    .unload('player route closed')
    .catch(error =>
      log(
        'native-playback',
        `player route cleanup could not prove native unload · ${String(error)}`,
        'error'
      )
    )
    .finally(releaseLegacyOwnership)
}

function AddSongRoute({
  request,
  onFinished,
  onBack
}: {
  request: AddSongRequest
  onFinished: (request: AddSongRequest, addedDir: string | null) => void
  onBack: () => void
}): React.JSX.Element {
  const finished = useRef(false)
  const finish = useCallback(
    (addedDir: string | null): void => {
      if (finished.current) return
      finished.current = true
      onFinished(request, addedDir)
    },
    [onFinished, request]
  )

  /* A native pull-down has no component button to call. Route ownership makes
     that path identical to Cancel, while the explicit completion path marks
     itself first and therefore cannot be reported twice. */
  useEffect(() => () => finish(null), [finish])

  return (
    <AddSongSheet
      src={request.src}
      sampleRate={request.sampleRate}
      onStep={request.onStep}
      onClose={addedDir => {
        finish(addedDir)
        onBack()
      }}
    />
  )
}

/**
 * Flushes the metronome journal when the player route goes — WITHOUT holding
 * the route. It used to prevent its own removal and re-dispatch the pop once
 * the flush had landed, which on a native-stack swipe is a screen that has
 * already left: the navigator pushes the player back to honour the
 * prevention and the re-dispatched pop swipes it away again — "when I swipe
 * back to the catalog, it opens once more and swipes back by itself" (a
 * phone, 2026-09-06). Nothing needs the hold: accepted metronome edits live
 * in the synchronously journaled phone entry before any flush, and the flush
 * only reconciles them into project.json, so it runs from the route's
 * cleanup instead, with the same alert on failure.
 */
function PlayerRemovalFence({
  children,
  rootMounted
}: {
  children: React.ReactNode
  rootMounted: React.RefObject<boolean>
}): React.JSX.Element {
  useEffect(
    () => () => {
      void flushMetronomeForLifecycle('player back', {
        onFailure: failure => {
          if (rootMounted.current) Alert.alert(t('phone.app.metronomeNotSaved'), failure)
        }
      })
    },
    [rootMounted]
  )
  return <>{children}</>
}

export default function RootNavigator({
  active = true,
  engine,
  route,
  trimMs,
  onTrim,
  onProjectLoaded,
  onProjectClosed,
  onTrainingFacts
}: {
  active?: boolean
  engine: MultitrackEngine
  route: RouteLatency | null
  trimMs: number
  onTrim: (ms: number) => void
  onProjectLoaded: (project: LoadedProject) => void
  onProjectClosed: () => void
  onTrainingFacts: (facts: {
    keyInfo: NonNullable<NonNullable<ProjectDoc['settings']>['key']> | null
    transpose: number
  }) => void
}): React.JSX.Element {
  const [newsPrevious, setNewsPrevious] = useState<string | undefined>(undefined)
  const [newsReady, setNewsReady] = useState<boolean | null>(null)
  useEffect(() => {
    void getStoredText(NEWS_SEEN_KEY)
      .then(previous => {
        setNewsPrevious(previous ?? undefined)
        setNewsReady(
          !!releaseHighlights(
            RELEASE_VERSION,
            previous ?? undefined,
            getLocale(),
            Platform.OS === 'ios' ? 'ios' : 'android'
          )
        )
      })
      .catch(error => {
        log('whats-new', String(error), 'error')
        setNewsReady(false)
      })
  }, [])
  const guide = useQuickStart()
  const pendingGuide = useRef(false)
  const [project, setProject] = useState<LoadedProject | null>(null)
  const [addSong, setAddSong] = useState<AddSongRequest | null>(null)
  const torrentDone = useRef<((file: PickedFile) => void) | null>(null)
  const preparingTorrentImport = useRef(false)
  const mounted = useRef(true)
  const backgroundFailureDelivery = useRef<MetronomeBackgroundFailureDelivery | null>(null)
  if (backgroundFailureDelivery.current === null)
    backgroundFailureDelivery.current = new MetronomeBackgroundFailureDelivery(
      failure => Alert.alert(t('phone.app.metronomeNotSaved'), failure),
      undefined,
      AppState.currentState === 'active'
    )

  useEffect(() => {
    mounted.current = true
    const subscription = AppState.addEventListener('change', next => {
      backgroundFailureDelivery.current?.appStateChanged(next)
      if (next === 'inactive' || next === 'background') {
        void flushMetronomeForLifecycle('background', {
          onFailure: failure => backgroundFailureDelivery.current?.report(failure)
        })
      }
    })
    return () => {
      mounted.current = false
      backgroundFailureDelivery.current?.unmount()
      subscription.remove()
      // Best-effort eager reconciliation only. Accepted phone edits already
      // live in the synchronously flushed native journal, so correctness does
      // not depend on React cleanup remaining alive to await this promise.
      void flushMetronomeForLifecycle('unmount')
    }
  }, [])

  const closeProject = useCallback(
    (closing: LoadedProject): void => {
      closePlayerProject(engine, closing)
      setProject(current => (current === closing ? null : current))
      onProjectClosed()
    },
    [engine, onProjectClosed]
  )

  const finishAddSong = useCallback((request: AddSongRequest, addedDir: string | null): void => {
    request.onClose(addedDir)
    setAddSong(current => (current === request ? null : current))
  }, [])

  if (newsReady === null) return <View style={styles.root} />
  return (
    <View style={styles.root}>
      <Stack.Navigator
        initialRouteName={newsReady ? 'WhatsNew' : 'Catalog'}
        screenOptions={{
          headerShown: false,
          contentStyle: styles.root
        }}
        screenListeners={{
          transitionEnd: event => {
            tabModalListeners.transitionEnd(event)
            // The retained screen's appearance proves the Settings controller
            // has finished dismissing. A removed route can lose its closing
            // event listener before onDisappear is delivered.
            if (!event.data.closing && pendingGuide.current) {
              pendingGuide.current = false
              guide.start(project ? 'player' : 'catalog')
            }
          },
          // Dev-only: the stack's route names with a timestamp on every
          // state change, so a driver can see a pop that came back (the
          // double swipe-back of 2026-09-06 was invisible to `__test.screen`,
          // which follows the loaded project, not the stack).
          state: event => {
            if (!TEST) return
            const routes = (
              event.data as { state: { routes: { name: string }[] } }
            ).state.routes.map(r => r.name)
            const history =
              (TEST.stackHistory as { t: number; routes: string[] }[] | undefined) ?? []
            const last = history[history.length - 1]
            if (!last || last.routes.join('>') !== routes.join('>'))
              history.push({ t: Date.now(), routes })
            TEST.stackHistory = history.slice(-40)
          }
        }}
      >
        <Stack.Screen name="Catalog">
          {({ navigation }) => (
            <CatalogScreen
              active={active}
              engine={engine}
              sampleRate={engine.sampleRate}
              onQuickStart={() => guide.start('catalog')}
              onOpenSettings={() => navigation.navigate('Settings')}
              onOpenLog={() => navigation.navigate('Log')}
              onOpenAddSong={request => {
                setAddSong(request)
                if (!preparingTorrentImport.current) navigation.navigate('AddSong')
              }}
              onCloseAddSong={() => navigation.goBack()}
              onOpenTorrent={onDownloaded => {
                torrentDone.current = onDownloaded
                navigation.navigate('Torrent')
              }}
              onLoaded={loaded => {
                setProject(loaded)
                onProjectLoaded(loaded)
                navigation.navigate('Player')
              }}
            />
          )}
        </Stack.Screen>
        {torrentsEnabled && <Stack.Screen name="Torrent" options={{ contentStyle: styles.root }}>
          {({ navigation }) => (
            <TorrentScreen
              onClose={() => {
                torrentDone.current = null
                navigation.goBack()
              }}
              onImport={file => {
                const prepare = torrentDone.current
                if (!prepare || !mounted.current) return
                torrentDone.current = null
                // Catalog prepares its normal Add song request and close callback;
                // this active route owns the single native navigation action.
                preparingTorrentImport.current = true
                try {
                  prepare(file)
                } finally {
                  preparingTorrentImport.current = false
                }
                navigation.replace('AddSong')
              }}
            />
          )}
        </Stack.Screen>}
        <Stack.Screen name="Player" options={playerScreenOptions()}>
          {({ navigation }) =>
            project == null ? (
              <View style={styles.root} />
            ) : (
              <PlayerRemovalFence rootMounted={mounted}>
                <PlayerRoute
                  active={active}
                  engine={engine}
                  project={project}
                  route={route}
                  trimMs={trimMs}
                  onTrim={onTrim}
                  onTrainingFacts={onTrainingFacts}
                  onBack={() => navigation.goBack()}
                  onClosed={closeProject}
                  onFallback={fallback => setProject(fallback)}
                />
              </PlayerRemovalFence>
            )
          }
        </Stack.Screen>
        <Stack.Screen
          name="AddSong"
          options={{
            presentation: 'formSheet',
            gestureEnabled: true,
            sheetAllowedDetents: NATIVE_SHEET_FIT_SUPPORTED ? 'fitToContents' : [0.42, 0.93],
            ...(!NATIVE_SHEET_FIT_SUPPORTED ? { sheetInitialDetentIndex: 0 } : {}),
            sheetGrabberVisible: true,
            contentStyle: styles.sheet
          }}
          listeners={{
            transitionEnd: event => {
              if (!event.data.closing) addSong?.onShown?.()
            }
          }}
        >
          {({ navigation }) =>
            addSong == null ? (
              <View style={styles.sheet} />
            ) : (
              <AddSongRoute
                request={addSong}
                onFinished={finishAddSong}
                onBack={() => navigation.goBack()}
              />
            )
          }
        </Stack.Screen>
        <Stack.Screen
          name="Log"
          options={{
            presentation: 'fullScreenModal',
            contentStyle: styles.root
          }}
        >
          {({ navigation }) => <LogPanel onClose={() => navigation.goBack()} />}
        </Stack.Screen>
        <Stack.Screen
          name="Settings"
          options={{
            presentation: 'fullScreenModal',
            contentStyle: styles.root
          }}
        >
          {({ navigation }) => (
            <SettingsScreen
              onQuickStart={() => {
                pendingGuide.current = true
                navigation.goBack()
              }}
              onClose={() => navigation.goBack()}
              onWhatsNew={() => navigation.navigate('WhatsNew')}
              onDiagnostics={() => {
                void (async () => {
                  if (
                    !(await nativePlayback.stopForOwnership(
                      'audio diagnostics requested audio ownership'
                    ))
                  )
                    return
                  engine.pause()
                  engine.cancelTrainingCues()
                  navigation.navigate('Diagnostics')
                })().catch(error => log('audio-debug', String(error), 'error'))
              }}
            />
          )}
        </Stack.Screen>
        <Stack.Screen
          name="Diagnostics"
          options={{ presentation: 'fullScreenModal', contentStyle: styles.root }}
        >
          {({ navigation }) => (
            <AudioDiagnosticsScreen
              engine={engine}
              active={active}
              onBack={() => navigation.goBack()}
            />
          )}
        </Stack.Screen>
        <Stack.Screen
          name="WhatsNew"
          options={{ presentation: 'fullScreenModal', contentStyle: styles.root }}
        >
          {({ navigation }) => (
            <WhatsNewScreen
              previous={navigation.getState().index > 0 ? undefined : newsPrevious}
              onClose={() => {
                // canGoBack also checks the parent tabs. At startup that can
                // switch to Training while leaving this root route open.
                if (navigation.getState().index > 0) navigation.goBack()
                else navigation.replace('Catalog')
              }}
            />
          )}
        </Stack.Screen>
      </Stack.Navigator>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: 'transparent' },
  sheet: { flex: 1, backgroundColor: C.sheet }
})
