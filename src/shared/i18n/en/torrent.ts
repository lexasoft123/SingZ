/*
 * English strings for the song-download dialog (RuTracker). Typed into `en`
 * but registered by the dialog's own lazy chunk (components/torrent-strings.ts),
 * so the renderer entry carries none of it. The titlebar's Downloads button and
 * the drop screen's button — on screen before the dialog is opened — are in
 * `app.ts` / `library.ts`.
 *
 * "RuTracker" is the site's name and never translated. File names, artist
 * names and sizes (MB) arrive as {placeholders}.
 */
export const torrent = {
  // ── dialog chrome ──
  'torrent.dialog.label': 'Download a song from RuTracker',
  'torrent.dialog.eyebrow': 'Get songs · RuTracker',
  'torrent.dialog.titleSearch': 'Find a song',
  'torrent.dialog.titleDownloads': 'Your downloads',
  'torrent.dialog.downloads': 'Downloads',
  // header button AND the account screen's title
  'torrent.dialog.account': 'RuTracker account',
  'torrent.dialog.signIn': 'Sign in',
  'torrent.dialog.working': 'Working…',
  // the one-line queue summary shown above search and account; this opens the Downloads screen
  'torrent.dialog.viewDownloads': 'View downloads',

  // ── RuTracker account ──
  'torrent.account.connectedTitle': 'Connected to RuTracker',
  'torrent.account.connectedBody': 'Search and download as usual. Sign out to switch accounts.',
  'torrent.account.signInTitle': 'Sign in to RuTracker',
  'torrent.account.signInBody': 'SingZ opens the RuTracker website in its own window. Sign in there, including any check it asks for. Your password stays with the site.',
  'torrent.account.notFinished': 'Sign-in was not finished. Try again when you are ready.',
  'torrent.account.signIn': 'Sign in to RuTracker',
  'torrent.account.signInAgain': 'Sign in again',
  'torrent.account.back': 'Back to search',
  'torrent.account.signOut': 'Sign out',
  // RuTracker asked for a browser check (Cloudflare) before it would answer: the person finishes it in a window
  'torrent.account.openCheck': 'Open the check',
  'torrent.account.checkTitle': 'RuTracker check',
  'torrent.account.checkNotFinished': 'The check was not finished. Open it again when you are ready.',
  // shown when no page could confirm the session; searching can still work
  'torrent.account.unconfirmedTitle': 'RuTracker session not confirmed',
  'torrent.account.unconfirmedBody': 'SingZ could not confirm the session just now. Searching still works if you are signed in.',

  // ── the two switches above every search ──
  'torrent.search.kindLabel': 'Search type',
  'torrent.search.kindSongs': 'Songs',
  'torrent.search.kindReleases': 'Releases',
  'torrent.search.formatLabel': 'Audio format',
  'torrent.search.formatAll': 'All formats',

  // ── Songs: artist + title ──
  'torrent.song.intro': 'Enter the artist and song. Matching tracks appear here, including songs inside albums and discographies.',
  'torrent.song.artistLabel': 'Artist',
  'torrent.song.artistPlaceholder': 'Artist, for example Joe Cocker',
  'torrent.song.titleLabel': 'Song title',
  'torrent.song.titlePlaceholder': 'Song title, for example First We Take Manhattan',
  'torrent.song.find': 'Find song',
  'torrent.song.note': 'Search checks torrent file lists. Audio downloads when you add a track to the queue.',
  'torrent.song.findingReleases': 'Finding artist releases…',
  // {checked}/{known}: releases looked into / found so far; {matches}: tracks found
  'torrent.song.progress': 'Checked {checked} of {known} loaded releases · {matches} matching tracks · most seeders first',
  'torrent.song.progressStopped': 'Search stopped. Checked {checked} of {known} loaded releases · {matches} matching tracks · most seeders first',
  'torrent.song.stop': 'Stop search',
  'torrent.song.stopping': 'Stopping search…',
  // {size}: e.g. "9.0 MB"; {n}: how many people are sharing it
  'torrent.song.sizeSeeders': '{size} · Seeders: {n}',
  // spoken name of the Add to queue button on a result; {name}: the file name
  'torrent.song.addAria': 'Add to queue: {name}',
  // replaces Add to queue on a song that is already waiting, downloading or finished
  'torrent.song.inDownloads': 'In your downloads',
  // {n}: the cap on results shown
  'torrent.song.capped': 'Showing the first {n} matches. Use a more specific song title to narrow the results.',
  'torrent.song.noMatchesMore': 'No matching tracks in the checked releases. Continue searching more releases.',
  'torrent.song.noMatchesDone': 'No matching tracks in the checked releases. Try another artist spelling or All formats.',
  'torrent.song.searchMore': 'Search more releases',

  // ── Releases: browse a release, pick a file ──
  'torrent.release.modeLabel': 'Search by',
  'torrent.release.modeFilename': 'Song filenames',
  'torrent.release.modeRelease': 'Release titles',
  'torrent.release.hintFilename': 'Find torrents containing a matching song filename, even when the album title is different.',
  'torrent.release.hintRelease': 'Search release titles by artist, album, or song.',
  'torrent.release.queryFilename': 'Song filename',
  'torrent.release.queryFilenamePlaceholder': 'Song filename, for example Sonne',
  // aria-label AND placeholder
  'torrent.release.queryRelease': 'Artist or song title',
  'torrent.release.search': 'Search',
  'torrent.release.listLabel': 'Releases, most seeders first',
  // {n}: how many releases are listed
  'torrent.release.count': 'Releases: {n}',
  'torrent.release.sorted': 'Most seeders first',
  // {indexed}: torrents in the filename index; {expected}: how many the site has
  'torrent.release.coverage': '{indexed} torrents indexed.',
  'torrent.release.coverageOf': '{indexed} of {expected} torrents indexed.',
  'torrent.release.coverageIncomplete': 'Coverage is incomplete; unindexed torrents may be missing.',
  'torrent.release.coverageSnapshot': 'Seeder counts are from the catalog snapshot.',
  'torrent.release.sizeUnknown': 'Size listed in the torrent',
  // small caption under a release's seeder count
  'torrent.release.seeders': 'seeders',
  'torrent.release.noResults': 'No releases found. Try an artist or album title.',
  'torrent.release.searchPrompt': 'Search for a release, then choose the song inside it.',
  'torrent.release.more': 'More releases',
  // eyebrow above the file list AND that list's accessible name
  'torrent.release.filesLabel': 'Choose one song',
  // {size}: the whole release, e.g. "1.2 GB"
  'torrent.release.fullSize': '{size} in the full release',
  'torrent.release.filterLabel': 'Find a song in this release',
  // {size}: the chosen song
  'torrent.release.selected': '1 song selected · {size}',
  'torrent.release.selectPrompt': 'Select one audio file.',
  'torrent.release.addToQueue': 'Add to queue',
  'torrent.release.addToQueueSize': 'Add to queue · {size}',
  'torrent.release.emptyTitle': 'An album, just your song.',
  'torrent.release.emptyBody': 'Choose a release on the left, then select the track you want.',

  // ── Downloads ──
  'torrent.downloads.intro': 'One song downloads at a time. Completed files stay here until you remove them.',
  'torrent.downloads.find': 'Find more songs',
  // {n}: songs still waiting or downloading
  'torrent.downloads.queueTitle': 'Download queue · {n}',
  'torrent.downloads.pause': 'Pause queue',
  'torrent.downloads.resume': 'Resume queue',
  // one line per song in the queue; {size}: its whole size, {percent}: 0-100, {speed}: e.g. "1.2 MB/s"
  'torrent.downloads.stateQueued': 'Waiting in the queue · {size}',
  'torrent.downloads.statePaused': 'Paused at {percent}% · {size}',
  'torrent.downloads.stateError': 'Needs attention · {size}',
  'torrent.downloads.stateVerifying': 'Finishing up · {size}',
  'torrent.downloads.progress': '{percent}% of {size}',
  'torrent.downloads.progressSpeed': '{percent}% of {size} · {speed}',
  'torrent.downloads.cancel': 'Cancel',
  'torrent.downloads.cancelAria': 'Cancel download: {name}',
  // {n}: finished songs waiting to be opened
  'torrent.downloads.readyTitle': 'Ready to open · {n}',
  'torrent.downloads.readyHint': 'Opening a song loads it into SingZ — save it from the player to keep it in your library. The downloaded original stays here until you remove it.',
  'torrent.downloads.ready': '{size} · Downloaded',
  'torrent.downloads.open': 'Open in SingZ',
  'torrent.downloads.openAria': 'Open {name} in SingZ',
  'torrent.downloads.remove': 'Remove',
  'torrent.downloads.removeAria': 'Remove download: {name}',
  'torrent.downloads.empty': 'No downloads yet. Find a song and add it to the queue.',

  // ── what went wrong, in words (the engine's and the site's own wording is English) ──
  'torrent.error.sessionExpired': 'Your RuTracker session has expired. Sign in again to keep downloading.',
  'torrent.error.challenge': 'RuTracker wants to check it’s you before it answers.',
  'torrent.error.unfamiliarPage': 'RuTracker returned a page SingZ does not recognize. Try again later.',
  'torrent.error.unreachable': 'Could not reach RuTracker. Check your connection and try again.',
  'torrent.error.redirected': 'RuTracker redirected to another site, so the request was stopped.',
  'torrent.error.unsupportedChars': 'RuTracker supports Latin and Cyrillic text. Remove unsupported characters.',
  'torrent.error.releaseChanged': 'This release changed. Search for the song again before downloading.',
  'torrent.error.noMp3': 'This release has no MP3 files. Choose another release or switch to All formats.',
  'torrent.error.selectOne': 'Select one song first.',
  'torrent.error.engineMissing': 'Song downloads are not available in this build of SingZ.',
  'torrent.error.savedDataBroken': "SingZ could not read this download's saved data. Cancel it and add the song again.",
  'torrent.error.fileMissing': 'The downloaded file is missing or incomplete. Cancel it and download the song again.',
  'torrent.error.diskSpace': 'SingZ could not write the song. Free up some disk space, then resume.',
  'torrent.error.transferFailed': 'The download stopped. Check your connection and free disk space, then resume.',
  'torrent.error.cannotStart': 'SingZ could not start this download. Try again later.',
  // {error}: the engine's or site's own message, kept in English so it can be quoted in a report
  'torrent.error.generic': 'Something went wrong: {error}'
}
