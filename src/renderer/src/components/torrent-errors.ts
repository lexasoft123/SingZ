import { t } from '../i18n'
import type { Key } from '../i18n'

/**
 * The messages the download flow, the site scripts and the main process are
 * known to raise for a person to read, matched EXACTLY (or by prefix where the
 * text carries a build hint). Those texts are produced in code the phones share
 * (shared/torrent.ts, whose scripts are also injected into site browsers) or in
 * the native engine, so they stay English at the source and are translated
 * here, at the one place the desktop shows them. tests/unit/torrent-dialog
 * pins every entry to a literal that still exists in the source.
 */
export const KNOWN_TORRENT_ERRORS: ReadonlyArray<{
  /** Exact message, or a prefix when `prefix` is set. */
  match: string
  prefix?: boolean
  key: Key
  /** The fix is signing in again, so the banner offers that button. */
  signIn?: boolean
}> = [
  { match: 'Your RuTracker session has expired. Sign in again.', key: 'torrent.error.sessionExpired', signIn: true },
  { match: 'Your RuTracker session may have expired. Sign in again.', key: 'torrent.error.sessionExpired', signIn: true },
  { match: 'RuTracker did not return the torrent file. Sign in again or try later.', key: 'torrent.error.sessionExpired', signIn: true },
  { match: 'RuTracker returned an unfamiliar search page. Try again later.', key: 'torrent.error.unfamiliarPage' },
  { match: 'Could not reach RuTracker. Check your connection and try again.', key: 'torrent.error.unreachable' },
  { match: 'Could not load RuTracker. Check your connection and try again.', key: 'torrent.error.unreachable' },
  { match: 'RuTracker redirected to another site. The request was stopped.', key: 'torrent.error.redirected' },
  { match: 'RuTracker redirected to another site.', key: 'torrent.error.redirected' },
  { match: 'RuTracker supports Latin and Cyrillic text. Remove unsupported characters.', key: 'torrent.error.unsupportedChars' },
  { match: 'This release changed. Search for the song again before downloading.', key: 'torrent.error.releaseChanged' },
  { match: 'This release has no MP3 files. Choose another release or switch to All formats.', key: 'torrent.error.noMp3' },
  { match: 'Select one song', key: 'torrent.error.selectOne' },
  { match: 'Torrent engine is not installed.', prefix: true, key: 'torrent.error.engineMissing' },
  { match: 'The torrent addon is stale.', prefix: true, key: 'torrent.error.engineMissing' },
  // Raised by the native engine (native/torrent/torrent_engine.cpp) on a job or a resume.
  { match: 'Cannot read saved torrent data', key: 'torrent.error.savedDataBroken' },
  { match: 'Saved torrent data is too large', key: 'torrent.error.savedDataBroken' },
  { match: 'Saved torrent data is incomplete', key: 'torrent.error.savedDataBroken' },
  { match: 'Saved download does not match its torrent metadata', key: 'torrent.error.savedDataBroken' },
  { match: 'Queued torrent metadata has changed', key: 'torrent.error.savedDataBroken' },
  { match: 'The downloaded file is missing or incomplete', key: 'torrent.error.fileMissing' },
  { match: 'The downloaded song is missing or incomplete', key: 'torrent.error.fileMissing' },
  { match: 'Cannot write the song.', prefix: true, key: 'torrent.error.diskSpace' },
  { match: 'Cannot finish the download.', prefix: true, key: 'torrent.error.diskSpace' },
  { match: 'Cannot save the torrent download.', prefix: true, key: 'torrent.error.diskSpace' },
  { match: 'Torrent download failed.', prefix: true, key: 'torrent.error.transferFailed' },
  { match: 'Cannot start the selected torrent', key: 'torrent.error.cannotStart' }
]

/** What to show for a failure, and whether signing in again would fix it. */
export function describeTorrentError(message: string): { text: string; signIn: boolean } {
  const known = KNOWN_TORRENT_ERRORS.find((e) =>
    e.prefix ? message.startsWith(e.match) : message === e.match
  )
  if (known) return { text: t(known.key), signIn: known.signIn === true }
  // Anything else is a technical detail from the engine or the site: keep it
  // (it is what to quote in a bug report) under a sentence in the reader's language.
  return { text: t('torrent.error.generic', { error: message }), signIn: false }
}
