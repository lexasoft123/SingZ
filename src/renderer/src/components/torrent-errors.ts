import { t } from '../i18n'
import { matchTorrentError } from '../../../shared/torrent-errors'

export { KNOWN_TORRENT_ERRORS } from '../../../shared/torrent-errors'

/** What to show for a failure, and whether signing in again would fix it. */
export function describeTorrentError(message: string): { text: string; signIn: boolean } {
  const known = matchTorrentError(message)
  if (known) return { text: t(known.key), signIn: known.signIn }
  // Anything else is a technical detail from the engine or the site: keep it
  // (it is what to quote in a bug report) under a sentence in the reader's language.
  return { text: t('torrent.error.generic', { error: message }), signIn: false }
}
