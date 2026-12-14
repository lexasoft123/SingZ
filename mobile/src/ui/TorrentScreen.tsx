import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Keyboard, Platform, ScrollView, StyleSheet, View } from 'react-native'
import { useNavigation, usePreventRemove } from '@react-navigation/native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { GlassHeader, HeaderAction, useNativeTheme } from '@singz/ui/native'
import {
  TorrentFlow,
  type TorrentImport,
  type TorrentJob,
  type TorrentRelease,
  type TorrentTransport,
  type TorrentViewState
} from '../../../src/shared/torrent'
import type { TorrentSongMatch } from '../../../src/shared/torrent-song-search'
import {
  TorrentSongSession,
  serializeSiteRequests,
  type TorrentSongSessionState
} from '../../../src/shared/torrent-song-session'
import { useLocale } from '../i18n'
import { torrentBackgroundKey, torrentTransport } from '../torrent'
import { Seg } from './bits'
import { TEST } from './testhooks'
import { KIT } from './tokens'
import TorrentAccount from './TorrentAccount'
import { TorrentFilePicker, TorrentFilePickerFooter } from './TorrentFilePicker'
import TorrentDownloads from './TorrentDownloads'
import { KitChip, KitNotice, KitPanel, PersonGlyph } from './TorrentKit'
import { jobKey, queuedKeys } from './TorrentModel'
import { TorrentReleaseForm, TorrentReleaseResults } from './TorrentReleaseSearch'
import { TorrentSongForm, TorrentSongResults } from './TorrentSongSearch'
import { describeTorrentError, tt } from './TorrentStrings'
import type { TorrentFixtureScenario } from './TorrentFixture'

type Tab = 'search' | 'downloads'
type Page = 'main' | 'account'
type Kind = 'song' | 'release'

export default function TorrentScreen({
  onClose,
  onImport
}: {
  onClose: () => void
  onImport: (file: TorrentImport) => void
}): React.JSX.Element {
  useLocale()
  const theme = useNativeTheme()
  const insets = useSafeAreaInsets()
  const navigation = useNavigation()
  const consuming = useRef(false)
  const [importing, setImporting] = useState(false)
  const [imported, setImported] = useState<TorrentImport | null>(null)
  const [importingKey, setImportingKey] = useState<string | null>(null)
  const onImportRef = useRef(onImport)
  onImportRef.current = onImport
  const importLocked = importing && imported === null

  const flowRef = useRef<TorrentFlow | null>(null),
    songsRef = useRef<TorrentSongSession | null>(null),
    mounted = useRef(false)
  const [state, setState] = useState<TorrentViewState | null>(null)
  const [songState, setSongState] = useState<TorrentSongSessionState | null>(null)
  const [ready, setReady] = useState(false)
  const [tab, setTab] = useState<Tab>('search')
  const [page, setPage] = useState<Page>('main')
  const [kind, setKind] = useState<Kind>('song')
  const [artist, setArtist] = useState(''),
    [title, setTitle] = useState(''),
    [query, setQuery] = useState(''),
    [filter, setFilter] = useState('')
  const [adding, setAdding] = useState<string | null>(null)
  const [notice, setNotice] = useState<'added' | null>(null)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [signInUnfinished, setSignInUnfinished] = useState(false)
  const importRef = useRef<(job?: TorrentJob) => Promise<void>>(async () => {})

  const pickerOpen =
    state?.view === 'files' && !!state.listing && tab === 'search' && page === 'main'
  usePreventRemove(importLocked || page === 'account' || pickerOpen, () => {
    if (importLocked) return
    if (page === 'account') setPage('main')
    else if (pickerOpen) flowRef.current?.back()
  })
  useEffect(() => {
    navigation.setOptions({ gestureEnabled: !importLocked })
  }, [navigation, importLocked])
  // Like AddSongSheet, unlock native removal before replacing the route.
  useEffect(() => {
    if (imported) onImportRef.current(imported)
  }, [imported])

  const transport = useMemo<TorrentTransport>(() => {
    if (__DEV__ && TEST?.torrentFixture) {
      const fixture = require('./TorrentFixture') as typeof import('./TorrentFixture')
      // Wrapped like the real transport, so tests and screenshots exercise the same FIFO.
      return serializeSiteRequests(
        fixture.createFixtureTransport(TEST.torrentFixture as TorrentFixtureScenario)
      )
    }
    return torrentTransport
  }, [])

  useEffect(() => {
    mounted.current = true
    const flow = new TorrentFlow(transport, 'mp3')
    const songs = new TorrentSongSession(transport)
    flowRef.current = flow
    songsRef.current = songs
    const offFlow = flow.subscribe(() => setState(flow.state))
    const offSongs = songs.subscribe(() => setSongState(songs.state))
    setState(flow.state)
    setSongState(songs.state)
    void flow.initialize().then(() => {
      if (!mounted.current) return
      setReady(true)
      if (__DEV__ && TEST?.torrentFixture && TEST.torrentFixtureScript !== false) {
        const fixture = require('./TorrentFixture') as typeof import('./TorrentFixture')
        void fixture.fixtureScript(TEST.torrentFixture as TorrentFixtureScenario)({
          flow,
          songs,
          setTab,
          setKind,
          setArtist,
          setTitle,
          setQuery,
          importSong: job => void importRef.current(job)
        })
      }
    })
    return () => {
      mounted.current = false
      offFlow()
      offSongs()
      flow.dispose()
      songs.dispose()
      flowRef.current = null
      songsRef.current = null
    }
  }, [transport])

  const flow = flowRef.current,
    songs = songsRef.current
  const queued = useMemo(() => (state ? queuedKeys(state.queue) : new Set<string>()), [state])

  const importSong = async (job?: TorrentJob): Promise<void> => {
    if (consuming.current) return
    consuming.current = true
    setImporting(true)
    setImportingKey(job ? jobKey(job.release, job.index) : null)
    const file = await flowRef.current?.consume(job)
    consuming.current = false
    if (!mounted.current) return
    if (file) setImported(file)
    else {
      setImporting(false)
      setImportingKey(null)
    }
  }
  importRef.current = importSong

  const signIn = async (): Promise<void> => {
    const f = flowRef.current
    if (!f) return
    setSignInUnfinished(false)
    songsRef.current?.stop() // free the single site slot
    await f.connect()
    const after = flowRef.current?.state
    if (!mounted.current || !after) return
    if (after.connected && !after.error) {
      setDismissedError(null)
      songsRef.current?.clearError()
    } else if (!after.connected && !after.error) setSignInUnfinished(true)
  }
  const signOut = (): void => {
    songsRef.current?.reset()
    void flowRef.current?.logout()
  }
  const selectTab = (next: Tab): void => {
    setTab(next)
    setNotice(null)
  }
  // The keyboard's Search key reaches these too, past the buttons' own
  // disabled states: an empty field must not become a site request (MP3 mode
  // would send ' mp3'), and a running batch is not restarted by Enter.
  const searchSongs = (): void => {
    Keyboard.dismiss()
    if (!artist.trim() || !title.trim() || songState?.searching) return
    if (songs && state) void songs.search(artist, title, state.format)
  }
  const searchReleases = (): void => {
    Keyboard.dismiss()
    if (!query.trim() || state?.busy) return
    void flow?.search(query)
  }
  const chooseRelease = (release: TorrentRelease): void => {
    Keyboard.dismiss()
    setFilter('')
    void flow?.choose(release)
  }
  const selectFile = (index: number): void => {
    Keyboard.dismiss()
    flow?.select(index)
  }
  const addMatch = async (match: TorrentSongMatch): Promise<void> => {
    const f = flowRef.current
    if (!f || f.state.busy) return
    Keyboard.dismiss()
    setAdding(jobKey(match.release.id, match.file.index))
    await f.queueSong(match) // waits its turn behind the search's in-flight site request
    if (!mounted.current) return
    setAdding(null)
    if (!f.state.error) setNotice('added')
  }
  const addFromPicker = async (): Promise<void> => {
    const f = flowRef.current
    if (!f) return
    Keyboard.dismiss()
    await f.download()
    if (mounted.current && !f.state.error) setNotice('added')
  }
  const toggleFormat = (): void => {
    if (!state) return
    songs?.reset()
    flow?.setFormat(state.format === 'mp3' ? 'all' : 'mp3')
  }

  const connected = !!state?.connected
  const signInJobError = state?.queue.downloads.find(
    j => j.error && describeTorrentError(j.error).signIn
  )?.error
  const rawError = state?.error ?? songState?.error ?? signInJobError ?? null
  const described = rawError ? describeTorrentError(rawError) : null
  // A dismissal covers one occurrence: every request clears the error first,
  // so the same failure coming back after a retry is shown again.
  useEffect(() => {
    if (!rawError) setDismissedError(null)
  }, [rawError])

  const back = (): void => {
    if (consuming.current || importLocked) return
    if (page === 'account') setPage('main')
    else if (pickerOpen) flow?.back()
    else onClose()
  }
  const header =
    page === 'account'
      ? { title: tt('torrent.dialog.account'), back: tt('torrent.account.back') }
      : pickerOpen
        ? {
            title: tt('torrent.release.filesLabel'),
            subtitle: state?.listing?.name,
            back: tt('torrent.phone.back.releases')
          }
        : { title: tt('torrent.phone.title'), back: tt('torrent.phone.back.library') }
  const accountAction =
    page === 'main' && !pickerOpen ? (
      <HeaderAction
        label={tt('torrent.dialog.account')}
        onPress={() => setPage('account')}
        disabled={importLocked}
      >
        <PersonGlyph color={theme.accent} />
        <View
          style={[
            s.dot,
            {
              backgroundColor:
                connected && !described?.signIn ? KIT.success : theme.danger
            }
          ]}
        />
      </HeaderAction>
    ) : undefined

  const downloadsLabel =
    state && state.queue.downloads.length > 0
      ? tt('torrent.phone.tab.downloadsCount', { n: state.queue.downloads.length })
      : tt('torrent.dialog.downloads')
  const tabs = (
    <View
      pointerEvents={importLocked ? 'none' : 'auto'}
      style={importLocked ? s.locked : undefined}
    >
      <Seg
        segments={[
          { key: 'search', label: tt('torrent.phone.tab.search') },
          { key: 'downloads', label: downloadsLabel }
        ]}
        active={tab}
        onSelect={key => selectTab(key as Tab)}
      />
    </View>
  )

  const notices = (): React.ReactNode => {
    if (described && rawError !== dismissedError)
      return (
        <KitNotice
          tone="danger"
          text={described.text}
          {...(described.signIn
            ? {
                action: {
                  label: tt('torrent.account.signInAgain'),
                  onPress: () => void signIn(),
                  disabled: !!state?.busy
                }
              }
            : {
                onDismiss: () => setDismissedError(rawError),
                dismissLabel: tt('torrent.phone.dismiss')
              })}
        />
      )
    if (signInUnfinished && !connected)
      return <KitNotice tone="info" text={tt('torrent.account.notFinished')} />
    if (notice === 'added' && tab === 'search')
      return (
        <KitNotice
          tone="info"
          text={tt(torrentBackgroundKey('added'))}
          action={{
            label: tt('torrent.dialog.viewDownloads'),
            onPress: () => selectTab('downloads')
          }}
        />
      )
    return null
  }

  const searchBody = (): React.ReactNode => {
    if (!state || !songState) return null
    if (!connected)
      return (
        <TorrentAccount
          connected={false}
          busy={state.busy}
          onSignIn={() => void signIn()}
          onSignOut={signOut}
        />
      )
    if (pickerOpen)
      return (
        <TorrentFilePicker
          state={state}
          filter={filter}
          onFilter={setFilter}
          queued={queued}
          onSelect={selectFile}
        />
      )
    const chips = (
      <View
        accessibilityRole="toolbar"
        accessibilityLabel={tt('torrent.search.kindLabel')}
        style={s.chips}
      >
        <KitChip
          label={tt('torrent.search.kindSongs')}
          selected={kind === 'song'}
          onPress={() => setKind('song')}
        />
        <KitChip
          label={tt('torrent.search.kindReleases')}
          selected={kind === 'release'}
          onPress={() => setKind('release')}
        />
        <View style={s.grow} />
        <KitChip
          label={tt('torrent.phone.format.mp3Only')}
          selected={state.format === 'mp3'}
          disabled={state.busy}
          onPress={toggleFormat}
        />
      </View>
    )
    // One card for both modes: only the form inside it swaps, so the chip row
    // keeps its identity (and screen-reader focus) when the mode changes.
    return (
      <View style={s.search}>
        <KitPanel>
          {chips}
          {kind === 'song' ? (
            <TorrentSongForm
              songs={songState}
              artist={artist}
              title={title}
              onArtist={setArtist}
              onTitle={setTitle}
              onSearch={searchSongs}
              onStop={() => songs?.stop()}
            />
          ) : (
            <TorrentReleaseForm state={state} query={query} onQuery={setQuery} onSearch={searchReleases} />
          )}
        </KitPanel>
        {kind === 'song' ? (
          <TorrentSongResults
            songs={songState}
            onMore={() => void songs?.more()}
            queued={queued}
            adding={adding}
            addDisabled={state.busy}
            onAdd={match => void addMatch(match)}
          />
        ) : (
          <TorrentReleaseResults
            state={state}
            onMore={() => void flow?.search(state.query, true)}
            onChoose={chooseRelease}
          />
        )}
      </View>
    )
  }

  const body = (): React.ReactNode => {
    if (!state || !songState || !ready)
      return (
        <View style={s.center}>
          <ActivityIndicator color={theme.accent} accessibilityLabel={tt('torrent.dialog.working')} />
        </View>
      )
    if (page === 'account')
      return (
        <>
          {/* a failed sign-in or sign-out started here; the page's own
              button is the sign-in, so the notice only reports */}
          {described && rawError !== dismissedError && (
            <KitNotice
              tone="danger"
              text={described.text}
              onDismiss={() => setDismissedError(rawError)}
              dismissLabel={tt('torrent.phone.dismiss')}
            />
          )}
          <TorrentAccount
            connected={connected}
            busy={state.busy}
            onSignIn={() => void signIn()}
            onSignOut={signOut}
          />
        </>
      )
    return (
      <>
        {pickerOpen ? null : tabs}
        {notices()}
        {tab === 'downloads' ? (
          <TorrentDownloads
            queue={state.queue}
            busy={state.busy}
            importingKey={importingKey}
            onPause={() => void flow?.control('pause')}
            onResume={() => void flow?.control('resume')}
            onRemove={job => void flow?.remove(job)}
            onAdd={job => void importSong(job)}
          />
        ) : (
          searchBody()
        )}
      </>
    )
  }

  return (
    <View
      accessibilityState={{ busy: importLocked }}
      style={[s.root, { paddingTop: insets.top + 8 }]}
    >
      <View style={s.column}>
        <GlassHeader
          title={header.title}
          subtitle={'subtitle' in header ? header.subtitle : undefined}
          onBack={back}
          backLabel={header.back}
          trailing={accountAction}
        />
      </View>
      <ScrollView
        contentContainerStyle={s.content}
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
      >
        {body()}
      </ScrollView>
      {pickerOpen && state && <TorrentFilePickerFooter state={state} onAdd={() => void addFromPicker()} />}
    </View>
  )
}

const s = StyleSheet.create({
  // Transparent: the scene gradient behind every route shows through, as on
  // Catalog and Train. An opaque fill here made this the one flat-black page.
  root: { flex: 1, backgroundColor: 'transparent' },
  column: { width: '100%', maxWidth: 780, alignSelf: 'center', paddingHorizontal: 20 },
  content: {
    width: '100%',
    maxWidth: 780,
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 32,
    gap: 16
  },
  // Wraps: in es-419, pt-BR or fil the three chips outgrow a small phone's card.
  chips: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  search: { gap: 12 },
  grow: { flex: 1 },
  center: { paddingVertical: 48, alignItems: 'center' },
  locked: { opacity: 0.35 },
  dot: { width: 9, height: 9, borderRadius: 5, position: 'absolute', top: 6, right: 6 }
})
