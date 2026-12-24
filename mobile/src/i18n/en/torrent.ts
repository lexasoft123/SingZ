/* English — the phone's own RuTracker strings. Registered only by ui/TorrentStrings.ts, never by the eager dictionary. */
export const torrentPhone = {
  'torrent.phone.entry': 'Search RuTracker',
  'torrent.phone.title': 'Songs from RuTracker',
  'torrent.phone.tab.search': 'Search',
  'torrent.phone.tab.downloadsCount': 'Downloads · {n}',
  'torrent.phone.back.library': 'Back to library',
  'torrent.phone.back.results': 'Back to results',
  'torrent.phone.dismiss': 'Dismiss',
  'torrent.phone.format.mp3Only': 'MP3 only',
  'torrent.phone.account.signInBody': 'SingZ opens the RuTracker sign-in page right here. Sign in there, including any check it asks for. Your password stays with the site.',
  'torrent.phone.song.checked': 'Checked {checked} of {known} releases',
  'torrent.phone.song.matches': 'Matching tracks: {n}',
  'torrent.phone.find.label': 'Artist, track or album',
  'torrent.phone.find.hint': 'Type an artist, a track or an album. SingZ looks inside the releases whose titles match, so add the artist to reach tracks in albums and discographies. Nothing downloads until you add it.',
  'torrent.phone.find.findingReleases': 'Asking RuTracker for releases…',
  // {n}: how many file lists are being read at once
  'torrent.phone.find.readingFiles': 'Reading the file lists of {n} releases…',
  'torrent.phone.find.slowNote': 'RuTracker can be slow to answer. This may take a while.',
  // {checked}/{known}: releases looked into / found so far; {matches}: files found
  'torrent.phone.find.summary': 'Checked {checked} of {known} releases found so far · Matching files: {matches}',
  'torrent.phone.find.summaryStopped': 'Search stopped. Checked {checked} of {known} releases found so far · Matching files: {matches}',
  // {n}: releases that could not be read twice and were set aside
  'torrent.phone.find.unreadable': 'Could not read {n} releases.',
  'torrent.phone.find.more': 'Check more releases',
  // {n}: releases in the next broader search; {scope}: the words it asked for
  'torrent.phone.find.moreScope': 'Also check the {n} releases titled “{scope}”',
  'torrent.phone.find.none': 'No matching files in the releases checked so far.',
  'torrent.phone.find.noneScope': 'No matching files in releases titled “{scope}”.',
  'torrent.phone.find.noneDone': 'No matching files. RuTracker searches release titles only, so a track is found when its artist or album is in your search. Try “artist - track”.',
  'torrent.phone.find.noneDoneMp3': 'No matching MP3 files. RuTracker searches release titles only, so a track is found when its artist or album is in your search. Try “artist - track”, or turn off MP3 only.',
  'torrent.phone.find.noReleases': 'No release on RuTracker has these words in its title. Try the artist alone, or “artist - track”.',
  // {n}: matching files in one release
  'torrent.phone.find.releaseFiles': 'Matching files: {n}',
  'torrent.phone.find.showAll': 'Show all {n} matching files',
  // {n}: the cap on files shown
  'torrent.phone.find.capped': 'Showing the first {n} files. Add a word to narrow the search.',
  // spoken names: {title}: the release; {name}: the file; {album}: its album folder
  'torrent.phone.find.browseAria': 'Browse the whole release: {title}',
  'torrent.phone.find.addAria': 'Add to queue: {name}, {album}',
  // the account button's spoken state, after "RuTracker account"
  'torrent.phone.site.signedIn': 'signed in',
  'torrent.phone.site.signedOut': 'signed out',
  'torrent.phone.site.checking': 'checking the session',
  'torrent.phone.site.unconfirmed': 'session not confirmed',
  'torrent.phone.picker.meta': '{size} in the full release · Seeders: {n}',
  'torrent.phone.picker.onlyThis': 'Only this file downloads. The rest of the release stays untouched.',
  'torrent.phone.added.ios': 'Added to downloads. Keep SingZ open: downloads pause when the app goes to the background.',
  'torrent.phone.added.android': 'Added to downloads. It keeps downloading while SingZ is in the background.',
  'torrent.phone.background.ios': 'Keep SingZ open: downloads pause when the app goes to the background.',
  'torrent.phone.background.android': 'Downloads continue while SingZ is in the background.',
  'torrent.phone.ready.title': 'Ready to add · {n}',
  'torrent.phone.ready.hint': 'Add song copies the file into SingZ. The download stays here until you remove it.',
  'torrent.phone.ready.add': 'Add song',
  'torrent.phone.ready.addAria': 'Add song: {name}',
  'torrent.phone.ready.copying': 'Copying…',
  'torrent.phone.remove.title': 'Remove this download?',
  'torrent.phone.remove.body': '{name} will be deleted from this phone. Songs you already added stay in your library.',
  'torrent.phone.remove.keep': 'Keep',
  'torrent.phone.error.busy': 'RuTracker is still answering the previous request. Try again in a moment.',
  'torrent.phone.error.needQuery': 'Type an artist, a track or an album.'
} as const satisfies Record<string, string>
