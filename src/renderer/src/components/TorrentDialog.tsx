import { useEffect, useRef, useState } from 'react'
import { Modal, SegmentedControl } from '@singz/ui'
import {
  TORRENT_FILENAME_SEARCH_ENABLED,
  TorrentFlow,
  type TorrentViewState,
  type TorrentImport
} from '../../../shared/torrent'
import { t } from '../i18n'
import { torrentQueue, useTorrentQueueSummary } from '../torrent-queue'
import { torrentSummaryText, type TorrentDialogView } from './TorrentButton'
import { describeTorrentError } from './torrent-errors'
import { formatTorrentSize } from './torrent-format'
import { useTorrentStrings } from './torrent-strings'
import './torrent.css'
import TorrentDownloads from './TorrentDownloads'
import TorrentSongSearch from './TorrentSongSearch'
import type { TorrentJob } from '../../../shared/torrent'

export default function TorrentDialog({
  onClose,
  onImport,
  initialView = 'search'
}: {
  onClose: () => void
  onImport: (file: TorrentImport) => void
  /** Downloads when the person came in through a queue that has something in it. */
  initialView?: TorrentDialogView
}): React.JSX.Element {
  useTorrentStrings()
  const ref = useRef<TorrentFlow | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<TorrentViewState | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const mounted = useRef(false)
  const consuming = useRef(false)
  const [importing, setImporting] = useState(false)
  /** The sign-in window was closed without the site ever showing a logged-in page. */
  const [signInUnfinished, setSignInUnfinished] = useState(false)
  // The queue as the app sees it: it keeps moving while the flow below is busy
  // with a long search (the flow polls only between its own requests).
  const summary = useTorrentQueueSummary()
  const close = (): void => {
    if (!consuming.current) onClose()
  }
  useEffect(() => {
    mounted.current = true
    const flow = new TorrentFlow((request) => window.singz.torrentRequest(request))
    ref.current = flow
    const off = flow.subscribe(() => setState(flow.state))
    setState(flow.state)
    void flow.initialize().then(() => {
      if (initialView === 'downloads' && mounted.current) flow.downloads()
    })
    // Hand focus back to whatever opened the dialog (when it is still on screen).
    const opener = document.activeElement
    return () => {
      mounted.current = false
      off()
      flow.dispose()
      ref.current = null
      void torrentQueue.refresh()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
    // the dialog is mounted for one visit: the view it opens on is read once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // The flow's copy of the queue is the freshest after its own actions
  // (Add to queue, Pause, Cancel): the titlebar button follows it at once.
  // Keyed on the queue object alone: a busy/error flip must not republish a
  // copy that predates the store's own polls (the flow does not poll while it
  // is busy), and the flow's empty placeholder queue (same object until a real
  // reply replaces it) must not be pushed over a non-empty store when the busy
  // flag clears on open.
  useEffect(() => {
    if (state && !state.busy && !state.error) torrentQueue.publish(state.queue)
  }, [state?.queue]) // eslint-disable-line react-hooks/exhaustive-deps
  // Put the cursor where the next thing to do is, and keep it inside the dialog
  // when the control that had it goes away (a view switch unmounts its button).
  useEffect(() => {
    if (!state || state.busy) return
    const card = root.current
    if (!card || card.contains(document.activeElement)) return
    card.querySelector<HTMLElement>('[data-autofocus]:not(:disabled)')?.focus()
  }, [state?.view, state?.searchKind, state?.busy]) // eslint-disable-line react-hooks/exhaustive-deps
  const flow = ref.current
  const selected = state?.listing?.files.find((f) => f.index === state.selected)
  const importSong = async (job?: TorrentJob): Promise<void> => {
    if (consuming.current) return
    consuming.current = true
    setImporting(true)
    const file = await ref.current?.consume(job)
    consuming.current = false
    if (!mounted.current) return
    setImporting(false)
    if (file) onImport(file)
  }
  const signIn = async (): Promise<void> => {
    setSignInUnfinished(false)
    await flow?.connect()
    const after = ref.current?.state
    if (mounted.current && after && !after.connected && !after.error) setSignInUnfinished(true)
  }
  const failure = state?.error ? describeTorrentError(state.error) : null
  const title =
    state?.view === 'account'
      ? t('torrent.dialog.account')
      : state?.view === 'download'
        ? t('torrent.dialog.titleDownloads')
        : t('torrent.dialog.titleSearch')
  const queued = state?.queue.downloads.length ?? 0
  return (
    <Modal onClose={close} cardClassName="torrent-dialog" aria-label={t('torrent.dialog.label')}>
      <div ref={root} aria-busy={!state || state.busy}>
        <header className="torrent-heading">
          <div>
            <span className="torrent-eyebrow">{t('torrent.dialog.eyebrow')}</span>
            <h2>{title}</h2>
          </div>
          <button
            className="pill ghost"
            disabled={state?.busy}
            aria-current={state?.view === 'download' ? 'page' : undefined}
            onClick={() => flow?.downloads()}
          >
            {t('torrent.dialog.downloads')}
            {queued > 0 && <span className="torrent-count"> {queued}</span>}
          </button>
          <button
            className="pill ghost"
            disabled={state?.busy}
            aria-current={state?.view === 'account' ? 'page' : undefined}
            onClick={() => flow?.account()}
          >
            {state?.connected ? t('torrent.dialog.account') : t('torrent.dialog.signIn')}
          </button>
          <button
            className="pill ghost"
            disabled={importing}
            onClick={close}
            aria-label={t('library.common.close')}
            title={t('library.common.close')}
          >
            ×
          </button>
        </header>
        {failure && (
          <div role="alert" className="torrent-error">
            {failure.text}
            {failure.signIn && (
              <button
                className="pill ghost small torrent-error-action"
                disabled={state?.busy}
                onClick={() => void signIn()}
              >
                {t('torrent.account.signInAgain')}
              </button>
            )}
          </div>
        )}
        {!state || state.busy ? (
          <p role="status" className="torrent-busy">
            {t('torrent.dialog.working')}
          </p>
        ) : null}
        {state && state.view !== 'download' && summary.kind !== 'idle' && (
          <div className="torrent-strip" data-state={summary.kind}>
            <span className="torrent-strip-text">{torrentSummaryText(summary)}</span>
            {summary.kind === 'downloading' && (
              <progress max={100} value={summary.percent} aria-label={summary.name} />
            )}
            <button
              className="pill ghost small"
              disabled={state.busy}
              onClick={() => flow?.downloads()}
            >
              {t('torrent.dialog.viewDownloads')}
            </button>
          </div>
        )}
        {state?.view === 'account' ? (
          <section className="torrent-account">
            <h3>
              {state.connected
                ? t('torrent.account.connectedTitle')
                : t('torrent.account.signInTitle')}
            </h3>
            <p>
              {state.connected
                ? t('torrent.account.connectedBody')
                : t('torrent.account.signInBody')}
            </p>
            {signInUnfinished && !state.connected && (
              <p role="status" className="torrent-note">
                {t('torrent.account.notFinished')}
              </p>
            )}
            {!state.connected && (
              <button
                className="pill primary"
                data-autofocus
                disabled={state.busy}
                onClick={() => void signIn()}
              >
                {t('torrent.account.signIn')}
              </button>
            )}
            {state.connected && (
              <>
                <button
                  className="pill primary"
                  data-autofocus
                  disabled={state.busy}
                  onClick={() => flow?.back()}
                >
                  {t('torrent.account.back')}
                </button>
                <button
                  className="pill ghost"
                  disabled={state.busy}
                  onClick={() => void signIn()}
                >
                  {t('torrent.account.signInAgain')}
                </button>
                <button
                  className="pill ghost"
                  disabled={state.busy}
                  onClick={() => void flow?.logout()}
                >
                  {t('torrent.account.signOut')}
                </button>
              </>
            )}
          </section>
        ) : state?.view === 'download' ? (
          <TorrentDownloads
            queue={state.queue}
            busy={state.busy}
            onPause={() => void flow?.control('pause')}
            onResume={() => void flow?.control('resume')}
            onRemove={(job) => void flow?.remove(job)}
            onAdd={(job) => void importSong(job)}
            onBrowse={() => flow?.browse()}
          />
        ) : (
          state && (
            <>
              <div className="torrent-search-modes">
                <SegmentedControl
                  aria-label={t('torrent.search.kindLabel')}
                  value={state.searchKind}
                  disabled={state.busy}
                  onChange={(kind) => flow?.setSearchKind(kind)}
                  options={[
                    { value: 'song', label: t('torrent.search.kindSongs') },
                    { value: 'release', label: t('torrent.search.kindReleases') }
                  ]}
                />
                <SegmentedControl
                  aria-label={t('torrent.search.formatLabel')}
                  value={state.format}
                  disabled={state.busy}
                  onChange={(format) => flow?.setFormat(format)}
                  options={[
                    { value: 'mp3', label: 'MP3' },
                    { value: 'all', label: t('torrent.search.formatAll') }
                  ]}
                />
              </div>
              {state.searchKind === 'song' ? (
                <TorrentSongSearch flow={flow} state={state} />
              ) : (
                <>
                  {TORRENT_FILENAME_SEARCH_ENABLED && (
                    <div className="torrent-search-modes">
                      <SegmentedControl
                        aria-label={t('torrent.release.modeLabel')}
                        value={state.mode}
                        disabled={state.busy}
                        onChange={(mode) => flow?.setMode(mode)}
                        options={[
                          { value: 'filename', label: t('torrent.release.modeFilename') },
                          { value: 'release', label: t('torrent.release.modeRelease') }
                        ]}
                      />
                    </div>
                  )}
                  <p>
                    {state.mode === 'filename'
                      ? t('torrent.release.hintFilename')
                      : t('torrent.release.hintRelease')}
                  </p>
                  <form
                    className="torrent-search"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void flow?.search(query)
                    }}
                  >
                    <input
                      id="torrent-search"
                      data-autofocus
                      aria-label={
                        state.mode === 'filename'
                          ? t('torrent.release.queryFilename')
                          : t('torrent.release.queryRelease')
                      }
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={
                        state.mode === 'filename'
                          ? t('torrent.release.queryFilenamePlaceholder')
                          : t('torrent.release.queryRelease')
                      }
                      maxLength={200}
                    />
                    <button className="pill primary" disabled={state.busy || !query.trim()}>
                      {t('torrent.release.search')}
                    </button>
                  </form>
                  <div className="torrent-columns">
                    <section aria-label={t('torrent.release.listLabel')}>
                      <div className="torrent-list-heading">
                        <span>{t('torrent.release.count', { n: state.releases.length })}</span>
                        <strong>↓ {t('torrent.release.sorted')}</strong>
                      </div>

                      {state.coverage && (
                        <p className="torrent-hint">
                          {state.coverage.expectedTorrents !== null
                            ? t('torrent.release.coverageOf', {
                                indexed: state.coverage.indexedTorrents,
                                expected: state.coverage.expectedTorrents
                              })
                            : t('torrent.release.coverage', {
                                indexed: state.coverage.indexedTorrents
                              })}{' '}
                          {!state.coverage.complete ? t('torrent.release.coverageIncomplete') + ' ' : ''}
                          {t('torrent.release.coverageSnapshot')}
                        </p>
                      )}
                      {state.releases.map((release) => (
                        <button
                          key={release.id}
                          className={
                            'torrent-release' + (state.release?.id === release.id ? ' selected' : '')
                          }
                          aria-pressed={state.release?.id === release.id}
                          disabled={state.busy}
                          onClick={() => {
                            setFilter(state.mode === 'filename' ? state.query : '')
                            void flow?.choose(release)
                          }}
                        >
                          <span>
                            <b>{release.title}</b>
                            <small>
                              {release.size
                                ? formatTorrentSize(release.size)
                                : t('torrent.release.sizeUnknown')}
                            </small>
                          </span>
                          <span className="torrent-seeders">
                            {release.seeders}
                            <small>{t('torrent.release.seeders')}</small>
                          </span>
                        </button>
                      ))}
                      {!state.busy && state.query && state.releases.length === 0 && (
                        <p className="torrent-empty">{t('torrent.release.noResults')}</p>
                      )}
                      {!state.query && (
                        <p className="torrent-empty">{t('torrent.release.searchPrompt')}</p>
                      )}
                      {state.hasMore && (
                        <button
                          className="pill ghost"
                          disabled={state.busy}
                          onClick={() => void flow?.search(state.query, true)}
                        >
                          {t('torrent.release.more')}
                        </button>
                      )}
                    </section>
                    <section className="torrent-files" aria-label={t('torrent.release.filesLabel')}>
                      {state.listing ? (
                        <>
                          <span className="torrent-eyebrow">{t('torrent.release.filesLabel')}</span>
                          <h3>{state.listing.name}</h3>
                          <p>
                            {t('torrent.release.fullSize', {
                              size: formatTorrentSize(state.listing.total)
                            })}
                          </p>
                          <input
                            aria-label={t('torrent.release.filterLabel')}
                            value={filter}
                            onChange={(event) => setFilter(event.target.value)}
                            placeholder={t('torrent.release.filterLabel')}
                          />
                          <div className="torrent-file-list">
                            {state.listing.files
                              .filter((file) =>
                                (file.path + ' ' + file.name)
                                  .toLocaleLowerCase()
                                  .includes(filter.toLocaleLowerCase())
                              )
                              .map((file) => (
                                <label key={file.index} className="torrent-file">
                                  <input
                                    type="radio"
                                    name="torrent-song"
                                    checked={state.selected === file.index}
                                    disabled={state.busy}
                                    onChange={() => flow?.select(file.index)}
                                  />
                                  <span>
                                    {file.name}
                                    <small>{file.path}</small>
                                  </span>
                                  <span>{formatTorrentSize(file.size)}</span>
                                </label>
                              ))}
                          </div>
                          <p>
                            {selected
                              ? t('torrent.release.selected', { size: formatTorrentSize(selected.size) })
                              : t('torrent.release.selectPrompt')}
                          </p>
                          <button
                            className="pill primary torrent-download-button"
                            disabled={state.busy || !selected}
                            onClick={() => void flow?.download()}
                          >
                            {selected
                              ? t('torrent.release.addToQueueSize', {
                                  size: formatTorrentSize(selected.size)
                                })
                              : t('torrent.release.addToQueue')}
                          </button>
                        </>
                      ) : (
                        <div className="torrent-empty">
                          <h3>{t('torrent.release.emptyTitle')}</h3>
                          <p>{t('torrent.release.emptyBody')}</p>
                        </div>
                      )}
                    </section>
                  </div>
                </>
              )}
            </>
          )
        )}
      </div>
    </Modal>
  )
}
