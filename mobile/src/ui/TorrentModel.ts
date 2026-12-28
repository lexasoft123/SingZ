/* Pure helpers for the RuTracker screen: no React, no native modules. */
import type { TorrentJob, TorrentQueue } from '../../../src/shared/torrent'
import { getLocale } from '../i18n'
import { tt } from './TorrentStrings'

export const jobKey = (release: string, index: number): string => release + '#' + index

/** Keys of every file already in the queue (any state), for "In your downloads". */
export function queuedKeys(queue: TorrentQueue): Set<string> {
  return new Set(queue.downloads.map((j) => jobKey(j.release, j.index)))
}

/** 0-100, never NaN. */
export function torrentJobPercent(job: Pick<TorrentJob, 'done' | 'size'>): number {
  if (!(job.size > 0) || !(job.done > 0)) return 0
  return Math.min(100, Math.floor((job.done / job.size) * 100))
}

const oneDecimal = (n: number): string =>
  n.toLocaleString(getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/** 9.0 MB, 412 KB, 1.2 GB. Unit letters are technical notation; the decimal separator follows the language. */
export function formatTorrentSize(bytes: number): string {
  if (bytes >= 1e9) return `${oneDecimal(bytes / 1e9)} GB`
  if (bytes >= 1e6) return `${oneDecimal(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

export const formatTorrentSpeed = (bytesPerSecond: number): string => `${formatTorrentSize(bytesPerSecond)}/s`

/** The one-line state under a download row. Same rules as the desktop's jobStatus. */
export function jobStatusText(job: TorrentJob): string {
  const size = formatTorrentSize(job.size)
  const percent = torrentJobPercent(job)
  switch (job.state) {
    case 'queued':
      return tt('torrent.downloads.stateQueued', { size })
    case 'paused':
      return tt('torrent.downloads.statePaused', { percent, size })
    case 'error':
      return tt('torrent.downloads.stateError', { size })
    case 'verifying':
      return tt('torrent.downloads.stateVerifying', { size })
    default:
      return job.speed > 0
        ? tt('torrent.downloads.progressSpeed', { percent, size, speed: formatTorrentSpeed(job.speed) })
        : tt('torrent.downloads.progress', { percent, size })
  }
}
