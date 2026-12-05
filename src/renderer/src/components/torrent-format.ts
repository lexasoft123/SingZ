import { formatLocale } from '../i18n'

const oneDecimal = (n: number): string =>
  n.toLocaleString(formatLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })

/**
 * A byte count for a song-sized file: 9.0 MB, 412 KB. The unit letters are the
 * same technical notation the rest of the app uses ("about {mb} MB"); only the
 * decimal separator follows the chosen language.
 */
export function formatTorrentSize(bytes: number): string {
  if (bytes >= 1e9) return `${oneDecimal(bytes / 1e9)} GB`
  if (bytes >= 1e6) return `${oneDecimal(bytes / 1e6)} MB`
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`
}

/** Transfer rate, e.g. "1.2 MB/s". */
export const formatTorrentSpeed = (bytesPerSecond: number): string =>
  `${formatTorrentSize(bytesPerSecond)}/s`
