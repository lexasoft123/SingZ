import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, AppState, Keyboard, Platform, ScrollView, StyleSheet, View } from 'react-native'
import { useNavigation, usePreventRemove } from '@react-navigation/native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { GlassHeader, HeaderAction, useNativeTheme } from '@singz/ui/native'
import {
  TorrentFlow,
  type TorrentImport,
  type TorrentJob,
  type TorrentRelease,
  type TorrentRequest,
  type TorrentResult,
  type TorrentTransport,
  type TorrentViewState
} from '../../../src/shared/torrent'
import type { TorrentFindMatch } from '../../../src/shared/torrent-find'
import { TorrentFindSession, type TorrentFindSessionState } from '../../../src/shared/torrent-find-session'
import { serializeSiteRequests } from '../../../src/shared/torrent-song-session'
import { useLocale } from '../i18n'
import { torrentBackgroundKey, torrentTransport } from '../torrent'
import { Seg } from './bits'
import { TEST } from './testhooks'
import { KIT } from './tokens'
import TorrentAccount from './TorrentAccount'
import { TorrentFilePicker, TorrentFilePickerFooter } from './TorrentFilePicker'
import TorrentDownloads from './TorrentDownloads'
import { KitNotice, KitPanel, PersonGlyph } from './TorrentKit'
import { TorrentFindForm, TorrentFindResults } from './TorrentFind'
import { jobKey, queuedKeys } from './TorrentModel'
import { describeTorrentError, tt } from './TorrentStrings'
import type { TorrentFixtureScenario } from './TorrentFixture'

type Tab = 'search' | 'downloads'
type Page = 'main' | 'account'

/** A session nobody has asked the site about for this long is checked again (quietly) when the screen is open. */
const KEEP_ALIVE_MS = 10 * 60 * 1000
/**
 * How often the screen looks at that clock. Shorter than the threshold: the proof is stamped when an
 * answer arrives, a few seconds after the timer started, so a timer exactly as long would find 9 min
 * 57 s on its first tick, skip, and look again only 10 minutes later.
 */
const KEEP_ALIVE_POLL_MS = 60 * 1000
/** Requests whose success proves the session, as a check does. */
const SITE_OPS: ReadonlySet<string> = new Set(['search', 'searches', 'files', 'filesMany'])

/**
 * Reports every request that proves the session. A successful search or file
 * list means a page answered as a signed-in one, so the dot turns green without
 * another check, and the keep-alive timer counts it as a visit.
 */
function observeSite(
  transport: TorrentTransport,
  proved: (request: TorrentRequest, result: TorrentResult) => void
): TorrentTransport {
  return async request => {
    const result = await transport(request)
    proved(request, result)
    return result
  }
}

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
    findRef = useRef<TorrentFindSession | null>(null),
    // Opening the screen starts the clock: until a request proves the session, the first
    // look-again is ten minutes away, not at the first poll.
    lastProof = useRef(Date.now()),
    // A check that ended signed out finished, and cleared the stopped search's error so the
    // sign-in card leads: the sign-in that follows carries that search on.
    resumeAfterSignIn = useRef(false),
    mounted = useRef(false)
  const [state, setState] = useState<TorrentViewState | null>(null)
  const [findState, setFindState] = useState<TorrentFindSessionState | null>(null)
  const [ready, setReady] = useState(false)
  const [tab, setTab] = useState<Tab>('search')
  const [page, setPage] = useState<Page>('main')
  const [query, setQuery] = useState(''),
    [filter, setFilter] = useState('')
  const [adding, setAdding] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState<'added' | null>(null)
  const [dismissedError, setDismissedError] = useState<string | null>(null)
  const [unfinished, setUnfinished] = useState<'signIn' | 'check' | null>(null)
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
    let site: TorrentTransport = torrentTransport
    if (__DEV__ && TEST?.torrentFixture) {
      const fixture = require('./TorrentFixture') as typeof import('./TorrentFixture')
      // Wrapped like the real transport, so tests and screenshots exercise the same FIFO.
      site = serializeSiteRequests(
        fixture.createFixtureTransport(TEST.torrentFixture as TorrentFixtureScenario)
      )
    }
    return observeSite(site, (request, result) => {
      if (!result.ok) return
      const verified =
        request.op === 'verify' && (result.data as { state?: string } | null)?.state === 'signed-in'
      if (!verified && !SITE_OPS.has(request.op)) return
      lastProof.current = Date.now()
      // a page answered as a signed-in one: the dot need not wait for a check
      if (!verified) flowRef.current?.markSite('signed-in')
    })
  }, [])

  useEffect(() => {
    mounted.current = true
    const flow = new TorrentFlow(transport, 'mp3')
    const find = new TorrentFindSession(transport)
    flowRef.current = flow
    findRef.current = find
    const offFlow = flow.subscribe(() => setState(flow.state))
    const offFind = find.subscribe(() => setFindState(find.state))
    setState(flow.state)
    setFindState(find.state)
    void flow.initialize().then(() => {
      if (!mounted.current) return
      setReady(true)
      // The dot says what a page proved, not what the cookies remember: ask the
      // site once now. It is also the request that gives the site browser a
      // RuTracker page, so the first search does not pay that navigation.
      if (flow.state.connected) void flow.verify()
      if (__DEV__ && TEST?.torrentFixture && TEST.torrentFixtureScript !== false) {
        const fixture = require('./TorrentFixture') as typeof import('./TorrentFixture')
        void fixture.fixtureScript(TEST.torrentFixture as TorrentFixtureScenario)({
          flow,
          find,
          setTab,
          setQuery,
          importSong: job => void importRef.current(job)
        })
      }
    })
    return () => {
      mounted.current = false
      offFlow()
      offFind()
      flow.dispose()
      find.dispose()
      flowRef.current = null
      findRef.current = null
    }
  }, [transport])

  // Keep the session honest while the screen is open: a quiet check when the
  // app comes back to the foreground and every ten minutes, but only when no
  // request has proved the session in that time (an active person never costs
  // an extra request). A quiet check takes no slot and never navigates.
  useEffect(() => {
    if (!ready) return undefined
    let asking = false
    const check = (): void => {
      const f = flowRef.current
      // The opening check still out (the dot says "checking") is the proof being asked for:
      // a quiet one beside it would supersede its answer.
      if (asking || !f?.state.connected || f.state.site === 'checking') return
      if (Date.now() - lastProof.current < KEEP_ALIVE_MS) return
      asking = true
      void f.verify(true).finally(() => {
        asking = false
      })
    }
    const timer = setInterval(check, KEEP_ALIVE_POLL_MS)
    const sub = AppState.addEventListener('change', next => {
      if (next === 'active') check()
    })
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [ready])

  const flow = flowRef.current,
    find = findRef.current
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
    setUnfinished(null)
    // A search that stopped on the lapsed session goes on once the person is back in
    // (the failed request counted nothing), as it does after a passed check.
    const stopped = findRef.current?.state.error
    const resume = resumeAfterSignIn.current || (!!stopped && !!describeTorrentError(stopped).signIn)
    findRef.current?.stop() // free the single site slot
    await f.connect('signIn', tt('torrent.account.signInTitle'))
    const after = flowRef.current?.state
    if (!mounted.current || !after) return
    if (after.connected && !after.error) {
      setDismissedError(null)
      findRef.current?.clearError()
      resumeAfterSignIn.current = false
      if (resume) void findRef.current?.more()
    } else if (!after.connected && !after.error) setUnfinished('signIn')
  }
  // RuTracker asked for a browser check before it would answer: the same page,
  // in the sheet. A check that ends signed in clears the error and carries on
  // with the search that stopped (the failed request counted nothing).
  const openCheck = async (): Promise<void> => {
    const f = flowRef.current
    if (!f) return
    setUnfinished(null)
    const resume = !!findRef.current?.state.error
    findRef.current?.stop()
    await f.connect('check', tt('torrent.account.checkTitle'))
    const after = flowRef.current?.state
    if (!mounted.current || !after) return
    if (after.site === 'signed-in' && !after.error) {
      setDismissedError(null)
      findRef.current?.clearError()
      if (resume) void findRef.current?.more()
    } else if (after.site === 'signed-out' && !after.error) {
      // The check ran to its end and the page it ended on says the cookie lapsed meanwhile:
      // nothing is left unfinished, the sign-in card leads, and the search that stopped
      // goes on after the sign-in.
      setDismissedError(null)
      findRef.current?.clearError()
      resumeAfterSignIn.current = resume
    } else if (!after.error) setUnfinished('check')
  }
  const signOut = (): void => {
    resumeAfterSignIn.current = false
    findRef.current?.reset()
    void flowRef.current?.logout()
  }
  const selectTab = (next: Tab): void => {
    setTab(next)
    setNotice(null)
  }
  // The keyboard's Search key reaches this too, past the button's own disabled
  // state: an empty field must not become a site request (MP3 mode would send
  // ' mp3'), and a running batch is not restarted by Enter.
  const search = (): void => {
    Keyboard.dismiss()
    if (!query.trim() || findState?.searching) return
    setUnfinished(null)
    resumeAfterSignIn.current = false
    if (find && state) void find.search(query, state.format)
  }
  // The whole release, from the file list the finder already read: no site request.
  const openRelease = (release: TorrentRelease): void => {
    const listing = find?.listing(release.id)
    if (!listing) return
    Keyboard.dismiss()
    setFilter('')
    flow?.openListing(release, listing)
  }
  const selectFile = (index: number): void => {
    Keyboard.dismiss()
    flow?.select(index)
  }
  // Adding takes no busy lock and sends no site request (the engine kept the
  // release's torrent when its file list was read), so polling, Pause, Remove
  // and other adds stay live while a search runs.
  const addMatch = async (match: TorrentFindMatch): Promise<void> => {
    const f = flowRef.current
    if (!f) return
    Keyboard.dismiss()
    const key = jobKey(match.release.id, match.file.index)
    setAdding(prev => new Set(prev).add(key))
    const added = await f.addMatch(match)
    if (!mounted.current) return
    setAdding(prev => {
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    if (added) setNotice('added')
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
    resumeAfterSignIn.current = false
    find?.reset()
    flow?.setFormat(state.format === 'mp3' ? 'all' : 'mp3')
  }

  const connected = !!state?.connected
  const signInJobError = state?.queue.downloads.find(
    j => j.error && describeTorrentError(j.error).signIn
  )?.error
  const rawError = state?.error ?? findState?.error ?? signInJobError ?? null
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
            back: tt('torrent.phone.back.results')
          }
        : { title: tt('torrent.phone.title'), back: tt('torrent.phone.back.library') }
  // The dot says what a page proved. Red only when one showed the session is
  // gone (or there is no sign-in at all); green once a page confirmed it; dim
  // while that is unknown, being checked, or waiting on RuTracker's check.
  const site = state?.site ?? 'unknown'
  const sessionGone = !connected || site === 'signed-out' || !!described?.signIn
  const dotColor = sessionGone ? theme.danger : site === 'signed-in' ? KIT.success : theme.dim
  const siteWord = sessionGone
    ? tt('torrent.phone.site.signedOut')
    : site === 'signed-in'
      ? tt('torrent.phone.site.signedIn')
      : site === 'checking'
        ? tt('torrent.phone.site.checking')
        : tt('torrent.phone.site.unconfirmed')
  const accountLabel = `${tt('torrent.dialog.account')}, ${siteWord}`
  const accountAction =
    page === 'main' && !pickerOpen ? (
      <HeaderAction
        label={accountLabel}
        onPress={() => setPage('account')}
        disabled={importLocked}
      >
        <PersonGlyph color={theme.accent} />
        <View style={[s.dot, { backgroundColor: dotColor }]} />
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
    if (described && rawError !== dismissedError) {
      // RuTracker's check is not a failure of the session: an info banner with
      // the way through, not a red "sign in again".
      // A check that closed on a page that proved nothing leaves the stopped search's
      // banner standing, now saying so: the search is not asked again until the person
      // opens the check once more.
      if (described.check)
        return (
          <KitNotice
            tone="info"
            text={unfinished === 'check' ? tt('torrent.account.checkNotFinished') : described.text}
            action={{
              label: tt('torrent.account.openCheck'),
              onPress: () => void openCheck(),
              disabled: !!state?.busy
            }}
            onDismiss={() => setDismissedError(rawError)}
            dismissLabel={tt('torrent.phone.dismiss')}
          />
        )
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
    }
    if (unfinished === 'signIn' && !connected)
      return <KitNotice tone="info" text={tt('torrent.account.notFinished')} />
    if (unfinished === 'check' && site !== 'signed-in')
      return <KitNotice tone="info" text={tt('torrent.account.checkNotFinished')} />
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
    if (!state || !findState) return null
    if (!connected)
      return (
        <TorrentAccount
          connected={false}
          site={site}
          busy={state.busy}
          onSignIn={() => void signIn()}
          onSignOut={signOut}
          onCheck={() => void openCheck()}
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
    // One card, one field: the finder works out whether the words name an
    // artist, a track or an album.
    return (
      <View style={s.search}>
        <KitPanel>
          <TorrentFindForm
            find={findState}
            query={query}
            format={state.format}
            onQuery={setQuery}
            onSearch={search}
            onStop={() => find?.stop()}
            onToggleFormat={toggleFormat}
            formatDisabled={state.busy || findState.searching}
          />
        </KitPanel>
        <TorrentFindResults
          find={findState}
          onMore={() => void find?.more()}
          onOpen={openRelease}
          onAdd={match => void addMatch(match)}
          queued={queued}
          adding={adding}
        />
      </View>
    )
  }

  const body = (): React.ReactNode => {
    if (!state || !findState || !ready)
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
            site={site}
            busy={state.busy}
            onSignIn={() => void signIn()}
            onSignOut={signOut}
            onCheck={() => void openCheck()}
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
  search: { gap: 12 },
  center: { paddingVertical: 48, alignItems: 'center' },
  locked: { opacity: 0.35 },
  dot: { width: 9, height: 9, borderRadius: 5, position: 'absolute', top: 6, right: 6 }
})
