import { useEffect, useRef } from 'react'
import { t, useLocale } from '../i18n'
import { torrentQueue, useTorrentQueueSummary, type TorrentQueueSummary } from '../torrent-queue'

/** Which screen of the download dialog a click should land on. */
export type TorrentDialogView = 'search' | 'downloads'

/** One line saying what the queue is doing — the button's tooltip and the dialog's strip. */
export function torrentSummaryText(summary: TorrentQueueSummary): string {
  switch (summary.kind) {
    case 'downloading':
      return t('app.titlebar.downloadingTitle', { name: summary.name, percent: summary.percent })
    case 'paused':
      return t('app.titlebar.downloadsPausedTitle')
    case 'ready':
      return t('app.titlebar.downloadsReadyTitle', { n: summary.ready })
    case 'attention':
      return t('app.titlebar.downloadsAttentionTitle')
    default:
      return t('app.titlebar.getSongsTitle')
  }
}

/**
 * The titlebar's door to song downloads. Always there — with a song open,
 * on the drop screen, in Training — so finding a song never depends on which
 * screen you happen to be on. Idle it says "Get songs"; once the queue has
 * anything in it, it turns into "Downloads" with the state as a badge.
 * Presentational: the live queue arrives as `summary`.
 */
export function TorrentButton({
  summary,
  onOpen
}: {
  summary: TorrentQueueSummary
  onOpen: (view: TorrentDialogView) => void
}): React.JSX.Element {
  const idle = summary.kind === 'idle'
  const text = torrentSummaryText(summary)
  const badge =
    summary.kind === 'downloading'
      ? `${summary.percent}%`
      : summary.kind === 'paused'
        ? t('app.titlebar.downloadsPaused')
        : summary.kind === 'ready'
          ? String(summary.ready)
          : summary.kind === 'attention'
            ? '!'
            : null
  return (
    <button
      type="button"
      className="pill ghost small torrent-btn"
      data-state={summary.kind}
      title={text}
      // The label is hidden at narrow widths; the name must not fall back to the long tooltip.
      aria-label={idle ? t('app.titlebar.getSongs') : text}
      onClick={() => onOpen(idle ? 'search' : 'downloads')}
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <path d="M8 2v7.5M4.8 6.8 8 10l3.2-3.2M2.5 11.5v1a1.5 1.5 0 0 0 1.5 1.5h8a1.5 1.5 0 0 0 1.5-1.5v-1" />
      </svg>
      <span className="torrent-btn-label">
        {idle ? t('app.titlebar.getSongs') : t('app.titlebar.downloads')}
      </span>
      {badge && <span className="torrent-btn-badge">{badge}</span>}
      {summary.kind === 'downloading' && (
        <span className="torrent-btn-bar" style={{ width: `${summary.percent}%` }} aria-hidden />
      )}
    </button>
  )
}

/**
 * The button wired to the live queue. A leaf on purpose: the queue changes
 * every poll while a song downloads, and only this button should re-render
 * for it — not the 4,000-line App above it.
 */
export default function TorrentEntry({
  onOpen,
  onFinished
}: {
  onOpen: (view: TorrentDialogView) => void
  /** A song finished downloading while the app was open; `name` is its file name. */
  onFinished?: (name: string) => void
}): React.JSX.Element {
  useLocale()
  const summary = useTorrentQueueSummary()
  const notify = useRef(onFinished)
  notify.current = onFinished
  useEffect(() => torrentQueue.onFinished((job) => notify.current?.(job.name)), [])
  return <TorrentButton summary={summary} onOpen={onOpen} />
}
