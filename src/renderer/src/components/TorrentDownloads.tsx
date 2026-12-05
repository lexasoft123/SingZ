import type { TorrentJob, TorrentQueue } from '../../../shared/torrent'
import { t } from '../i18n'
import { torrentJobPercent } from '../torrent-queue'
import { describeTorrentError } from './torrent-errors'
import { formatTorrentSize, formatTorrentSpeed } from './torrent-format'

function jobStatus(job: TorrentJob): string {
  const size = formatTorrentSize(job.size)
  const percent = torrentJobPercent(job)
  switch (job.state) {
    case 'queued':
      return t('torrent.downloads.stateQueued', { size })
    case 'paused':
      return t('torrent.downloads.statePaused', { percent, size })
    case 'error':
      return t('torrent.downloads.stateError', { size })
    case 'verifying':
      return t('torrent.downloads.stateVerifying', { size })
    default:
      return job.speed > 0
        ? t('torrent.downloads.progressSpeed', { percent, size, speed: formatTorrentSpeed(job.speed) })
        : t('torrent.downloads.progress', { percent, size })
  }
}

export default function TorrentDownloads({
  queue,
  busy,
  onPause,
  onResume,
  onRemove,
  onAdd,
  onBrowse
}: {
  queue: TorrentQueue
  busy: boolean
  onPause: () => void
  onResume: () => void
  onRemove: (job: TorrentJob) => void
  onAdd: (job: TorrentJob) => void
  onBrowse: () => void
}): React.JSX.Element {
  const waiting = queue.downloads.filter((j) => j.state !== 'complete'),
    ready = queue.downloads.filter((j) => j.state === 'complete')
  return (
    <section className="torrent-account">
      <p>{t('torrent.downloads.intro')}</p>
      <button
        className="pill ghost"
        data-autofocus={ready.length === 0 ? true : undefined}
        disabled={busy}
        onClick={onBrowse}
      >
        {t('torrent.downloads.find')}
      </button>
      {waiting.length > 0 && (
        <>
          <h3>{t('torrent.downloads.queueTitle', { n: waiting.length })}</h3>
          <button
            className="pill primary"
            disabled={busy}
            onClick={queue.paused ? onResume : onPause}
          >
            {queue.paused ? t('torrent.downloads.resume') : t('torrent.downloads.pause')}
          </button>
          {waiting.map((j) => (
            <article className="torrent-download-item" key={j.release + '-' + j.index}>
              <strong>{j.name}</strong>
              <p>{jobStatus(j)}</p>
              {(j.state === 'downloading' || j.state === 'verifying' || j.state === 'paused') && (
                <progress max={100} value={torrentJobPercent(j)} aria-label={j.name} />
              )}
              {j.error && <p role="alert">{describeTorrentError(j.error).text}</p>}
              <button
                className="pill ghost"
                disabled={busy}
                aria-label={t('torrent.downloads.cancelAria', { name: j.name })}
                onClick={() => onRemove(j)}
              >
                {t('torrent.downloads.cancel')}
              </button>
            </article>
          ))}
        </>
      )}
      {ready.length > 0 && (
        <>
          <h3>{t('torrent.downloads.readyTitle', { n: ready.length })}</h3>
          <p>{t('torrent.downloads.readyHint')}</p>
          {ready.map((j, i) => (
            <article className="torrent-download-item" key={j.release + '-' + j.index}>
              <strong>{j.name}</strong>
              <p>{t('torrent.downloads.ready', { size: formatTorrentSize(j.size) })}</p>
              <button
                className="pill primary"
                data-autofocus={i === 0 ? true : undefined}
                disabled={busy}
                aria-label={t('torrent.downloads.openAria', { name: j.name })}
                onClick={() => onAdd(j)}
              >
                {t('torrent.downloads.open')}
              </button>
              <button
                className="pill ghost"
                disabled={busy}
                aria-label={t('torrent.downloads.removeAria', { name: j.name })}
                onClick={() => onRemove(j)}
              >
                {t('torrent.downloads.remove')}
              </button>
            </article>
          ))}
        </>
      )}
      {!queue.downloads.length && <p>{t('torrent.downloads.empty')}</p>}
    </section>
  )
}
