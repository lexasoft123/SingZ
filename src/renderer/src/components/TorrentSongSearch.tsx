import { useState } from 'react'
import type { TorrentFlow, TorrentViewState } from '../../../shared/torrent'
import { t } from '../i18n'
import { formatTorrentSize } from './torrent-format'

export default function TorrentSongSearch({
  flow,
  state
}: {
  flow: TorrentFlow | null
  state: TorrentViewState
}): React.JSX.Element {
  const [artist, setArtist] = useState(state.songArtist),
    [title, setTitle] = useState(state.songTitle)
  const progress = state.songProgress
  // Songs already waiting, downloading or finished: adding one twice is pointless.
  const inDownloads = new Set(state.queue.downloads.map((j) => j.release + '#' + j.index))
  return (
    <section className="torrent-song-search">
      <p>{t('torrent.song.intro')}</p>
      <form
        className="torrent-song-fields"
        onSubmit={(event) => {
          event.preventDefault()
          if (artist.trim() && title.trim() && !state.busy) void flow?.searchSong(artist, title)
        }}
      >
        <input
          data-autofocus
          aria-label={t('torrent.song.artistLabel')}
          placeholder={t('torrent.song.artistPlaceholder')}
          value={artist}
          onChange={(event) => setArtist(event.target.value)}
          disabled={state.busy}
          maxLength={195}
        />
        <input
          aria-label={t('torrent.song.titleLabel')}
          placeholder={t('torrent.song.titlePlaceholder')}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          disabled={state.busy}
          maxLength={200}
        />
        <button className="pill primary" disabled={state.busy || !artist.trim() || !title.trim()}>
          {t('torrent.song.find')}
        </button>
      </form>
      <p>{t('torrent.song.note')}</p>
      {progress && (
        <p role="status">
          {state.busy && progress.stage === 'releases'
            ? t('torrent.song.findingReleases')
            : t(progress.stopped ? 'torrent.song.progressStopped' : 'torrent.song.progress', {
                checked: progress.checked,
                known: progress.known,
                matches: state.songMatches.length
              })}
        </p>
      )}
      {state.busy && progress && progress.stage !== 'idle' && (
        <button
          className="pill ghost"
          disabled={progress.stopped}
          onClick={() => flow?.cancelSongSearch()}
        >
          {progress.stopped ? t('torrent.song.stopping') : t('torrent.song.stop')}
        </button>
      )}
      {state.songMatches.slice(0, 100).map((match) => {
        const queued = inDownloads.has(match.release.id + '#' + match.file.index)
        return (
          <article
            className="torrent-download-item"
            key={match.release.id + '-' + match.file.index}
          >
            <strong>{match.file.name}</strong>
            <p>
              {t('torrent.song.sizeSeeders', {
                size: formatTorrentSize(match.file.size),
                n: match.release.seeders
              })}
            </p>
            <p>{match.file.path}</p>
            <small>{match.release.title}</small>
            <p>
              <button
                className={'pill ' + (queued ? 'ghost' : 'primary')}
                disabled={state.busy || queued}
                aria-label={queued ? undefined : t('torrent.song.addAria', { name: match.file.name })}
                onClick={() => void flow?.queueSong(match)}
              >
                {queued ? t('torrent.song.inDownloads') : t('torrent.release.addToQueue')}
              </button>
            </p>
          </article>
        )
      })}
      {state.songMatches.length > 100 && <p>{t('torrent.song.capped', { n: 100 })}</p>}
      {!state.busy && progress && !state.songMatches.length && (
        <p>{progress.hasMore ? t('torrent.song.noMatchesMore') : t('torrent.song.noMatchesDone')}</p>
      )}
      {!state.busy && progress?.hasMore && (
        <button
          className="pill ghost"
          onClick={() => void flow?.searchSong(state.songArtist, state.songTitle, true)}
        >
          {t('torrent.song.searchMore')}
        </button>
      )}
    </section>
  )
}
