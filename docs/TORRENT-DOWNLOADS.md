# RuTracker song downloads

Desktop reaches song downloads from two places: the **Get songs** button in the
title bar, present on every screen (a song open, the drop screen, Training), and
**Download from RuTracker…** on the drop screen. Once the queue has anything in
it the title-bar button becomes **Downloads** with a badge (percent, Paused, the
number of finished songs ready to open, or `!`) and a thin progress line, and a
finished song raises a toast; clicking it opens the dialog on the Downloads
screen. Every other screen of the dialog also carries a one-line queue summary
with its progress bar. The queue is read by `src/renderer/src/torrent-queue.ts`:
one `queue` request shortly after launch (the queue is persisted, so a restart
can find paused or finished songs), then polls only while a song transfers; a
build without the engine stays silent.

The mobile catalog opens **Search RuTracker**. On both, sign in in the real site
browser (including any CAPTCHA), search releases ordered by
seeders descending, open a release and choose one audio file. The interface
shows release size separately from the selected song size. It does not display
or rank by leechers. Completed audio enters the existing Add song flow; on
desktop that is **Open in SingZ** on the Downloads screen, which loads a copy as
a loose song (save it from the player to put it in the library; the original
stays under Ready to open until removed).

The phone screen (`mobile/src/ui/TorrentScreen.tsx`) has Search and Downloads
tabs under a glass header whose account button carries the site state (see
[Site session and Cloudflare](#site-session-and-cloudflare)) and opens the
account page. Like Player and Train's pages, it paints no fill of its own: the
app's scene gradient shows through, and the search form (one field for an
artist, track or album, the MP3 only chip and the search action) sits in one
glass card as on Train. A request that needs the site session reports an
expired session as a banner with **Sign in again**, and a Cloudflare check as a
banner with **Open the check**, not a dead end; the account page always offers
sign-in. A search runs beside the rest of the screen: Downloads, Pause and
adding a found song stay live while it reads releases, because adding a match
takes no busy lock and site requests (searches, file lists, connect, verify,
sign-out) queue in order on the native site slot (`serializeSiteRequests` in
`src/shared/torrent-song-session.ts`). The screen speaks the phone's language:
the desktop dialog's `torrent.*` strings plus its own `torrent.phone.*` ones,
registered by `mobile/src/ui/TorrentStrings.ts` so that store builds, which
drop the feature module, carry none of them. Error texts come from the table
the desktop shares (`src/shared/torrent-errors.ts`).

Phones default to MP3 release searches; turning MP3 only off includes lossless
audio. Desktop exposes the same choice and defaults to All formats. MP3 adds the
format keyword to the site search while preserving seeders-descending order.
Opening a release checks its actual metadata and offers only .mp3 files in
MP3 mode. A release title is not treated as proof of its contents; a release
without MP3 files gets an explicit message instead of offering FLAC.
This searches release titles; catalog-wide filename search remains gated below.

The downloader uses C++ libtorrent-rasterbar, linked statically with OpenSSL;
there is no Go runtime or daemon. Shared TypeScript owns the screen state,
CP1251 search encoding and site extraction scripts. Electron uses a stable
N-API addon; iOS uses a local Objective-C++ pod; Android uses JNI. Website
credentials stay in the platform browser session. On iOS, Cloudflare challenge
frames at `challenges.cloudflare.com` and `about:blank`/`about:srcdoc` are
allowed as embedded frames; main-page navigation remains on RuTracker. Passwords are not stored in
SingZ settings or passed to the torrent engine.

## One-field search on phones

The phone has one search field and no modes (`src/shared/torrent-find.ts`,
`src/shared/torrent-find-session.ts`, `mobile/src/ui/TorrentFind.tsx`). Type an
artist, a track, an album or any mix ("Creedence Bad Moon Rising",
"Кино группа крови"; `artist - track` splits at the dash). RuTracker searches
release titles only, and a whole artist-plus-track query usually matches none,
so the finder asks a ladder of title scopes at once — all words, then the first
two, then the first — in one `searches` batch of up to three queries. It reads
the matching releases' file lists in waves of five, at most two waves per
pass (`filesMany` takes up to ten, five fetched at a time in the page), and keeps every audio file whose path (release
title, folders and file name together) contains every query word. Exact matches
come first.

Results are grouped into one card per release: its title, size and seeders,
and how many files matched; tapping the header opens the release's file picker
without another site request. Each row shows the cleaned track title, the album
it belongs to, and a context line for the folders around it, so versions of
one song are told apart: generic folders such as `CD 1`, `Disc 2`, `MP3` or
`320 kbps` are skipped when choosing the album label, and the disc stays in the
row (`1969 - Green River · CD 1`, with an edition such as `20-Bit K2, JAPAN` in
the context line). Six rows show per release with **Show all**; at most 200
rows are kept. Progress names the stage (finding releases, reading files), a
note appears after five slow seconds, and **Search more** names the next scope.
A release whose file list fails twice is set aside and disclosed. Adding a row
rechecks that the queued file still has the same name and size.

Every RuTracker request costs about 20 s before the site answers. Batching is
what keeps a search usable: three title searches take about 20 s together, and
five file lists about 20 s together where they took about 100 s one by one
(measured on desktop, signed in, 2026-12-15).

## Direct artist and song search (desktop)

Songs is the default search mode in the desktop dialog. Enter an artist and a
song title, then Find song. SingZ searches artist releases in seeder order and
reads their actual torrent metadata; matching audio basenames appear as
individual result cards with file size, album/path, source release and seeders.
Add to queue rechecks that the file still has the same index, name, path and size
before starting its selective download. No song payload is fetched during search.

Each batch checks up to ten releases. Progress states how many loaded releases
were checked; Stop search finishes the in-flight request and starts no next
request. Search more releases continues the remaining artist releases and site
pages. Failed metadata stays at the cursor so Continue retries it; an unavailable
file list is not treated as a successful search with no matches. At most two
site pages are fetched per batch, preventing endless duplicate-page loops.

This is artist-scoped discovery, not a claim to have indexed every RuTracker
file. It handles tracks inside discographies even when release titles omit the
song. Matching uses complete Unicode-normalized words in audio basenames,
ignoring case, accents and punctuation; folder-only matches are excluded. MP3
mode filters actual extensions. Up to 100 result cards are displayed; larger
result sets explicitly ask for a more specific title. Releases mode preserves
the existing manual release/file picker.

Live acceptance: Joe Cocker / First We Take Manhattan returns seven verified
MP3 files in topic 5859639, including file 1582 in ORIGINAL CD/1999 - No Ordinary
World (8,957,887 bytes). The implementation contains no artist/topic special case.

## Native GPUI desktop

The GPUI app uses `singz-gpui-site` for sign-in, search and metadata and
`singz-gpui-torrent` for the queue. On macOS, the site helper uses a named
WebKit data store, which requires macOS 14 or later. SingZ keeps the store
identifier in its downloads root. WebKit keeps the session data and removes the
store on sign-out. Windows uses a WebView2 profile. The app log omits search
text and release titles.

The title bar and library both open the downloads dialog. A retained queue is
checked after the first frame and restored paused after a restart. A late queue
reply during completion shows **Finishing** with the song name. Opening a Ready
song sends a private copy through the player's usual file-opening path. The
retained original stays in Ready until you remove it. Downloaded audio uses disk
space in the queue, and opening it makes an additional temporary copy.

On first use alongside Electron, GPUI can adopt a one-time copy of the queue,
metadata and completed imports. It waits for the staged copy before opening
either helper. Electron's original stays in place. Incomplete songs from the
Electron queue restart from zero, and each app manages its own queue after the
copy. Windows WebView2 and GPUI release packaging are covered separately in
[ADR 0020](adr/0020-gpui-song-downloads.md). Linux shows downloads as unsupported.

The native-mac downloads driver uses synthetic WebKit pages and a loopback-only
seeder with real WAV files. It drives the hidden GPUI window and checks sign-in,
search, the **Open the check** button, file selection, pause, cancel, restart recovery, and Ready-to-player
handoff. Its arguments and deadline are listed in the
[native-mac verifier lane](../.claude/agents/e2e-verifier.md#platform-native-mac-gpui-native-app-local-mac).
The account-owner live check remains a separate release step.

## Build

Requirements: Python 3.12+, CMake, a C++17 toolchain, Perl and make. Windows
uses native MSWin32 Perl (such as Strawberry) and the x64 Visual Studio C++
toolchain. The SDK producer discovers both and prepares its child environment.
It resolves executable paths against that prepared PATH before launching them:
[Python’s Windows process launcher](https://docs.python.org/3/library/subprocess.html#popen-constructor)
does not use a supplied child PATH to locate bare tool names such as `nmake`. These are build tools only. See [OpenSSL's Windows prerequisites](https://raw.githubusercontent.com/openssl/openssl/openssl-3.5.9/NOTES-WINDOWS.md).
Android needs the pinned NDK
27.1.12297006; set ANDROID_NDK_HOME, or ANDROID_HOME to its SDK parent. iOS
requires Xcode. Dependency archives are pinned and SHA256 checked. SDKs and
build outputs are ignored; do not copy another worktree's torrent binaries.

```sh
# Desktop (defaults to host OS/architecture)
python3 scripts/vendor-torrent.py
node scripts/build-torrent-addon.cjs
npm run build

# Cross-architecture macOS example
python3 scripts/vendor-torrent.py darwin-x64
node scripts/build-torrent-addon.cjs darwin-x64

# iOS: device + Apple Silicon Simulator XCFramework, before pod install
python3 scripts/build-torrent-ios.py
(cd mobile/ios && LANG=en_US.UTF-8 pod install)

# Android shipping ABIs; use android-arm64-v8a for an ARM64 emulator too
python3 scripts/vendor-torrent.py android-armeabi-v7a
python3 scripts/vendor-torrent.py android-arm64-v8a
(cd mobile/android && ./gradlew :app:assembleDebug)
```

`npm run dist` builds each requested desktop SDK/addon before packaging.
Android workflows provision the shipping-ABI SDKs explicitly. iOS store Release
workflows omit the torrent SDK and verify its exclusion from the built app.
A full worktree setup builds the iOS XCFramework for Debug/AdHoc before
integrating pods. Normal app builds
do not fetch torrent dependencies. Windows builds disable OpenSSL assembly
to avoid a NASM dependency. The vendored Mozilla CA snapshot supplies HTTPS
trust roots on phones while certificate and hostname verification stay on.
Notices ship with the addon, pod and APK.

Account restoration recognizes the current `bb_session` and legacy `bb_data`
cookies from the browser store; clearance cookies alone never indicate a
RuTracker login. The account panel shows Back to search and Sign out for a
connected session. `mobile/scripts/test-torrent-session.sh` exercises the iOS
cookie policy; the TypeScript unit suite covers reopening and logout.

## Site session and Cloudflare

A cookie only says a session may exist. Each page the site browser reads is
classified as signed in, signed out, a Cloudflare check, or unknown
(`szClassify` in `src/shared/torrent.ts`), and only a signed-out page is
reported as an expired session. The phone's account dot is green only when the
site confirmed the session, red only when it proved signed out, and dim while
unconfirmed. The screen asks the site (`verify`) when it opens and, quietly,
when no request has succeeded for ten minutes while it stays open; nothing runs
in the background.

Cloudflare gates paths, not the site. Measured on 2026-12-15: `login.php`,
`tracker.php`, `viewtopic.php` and `dl.php` answer a client without
`cf_clearance` with a 403 and `cf-mitigated: challenge` in about 0.3 s, while
`index.php` is never challenged. A session without a valid clearance therefore
fails every search and download while the main page says signed in. So every
recovery navigation, `verify` and the check sheet use the **gate**, bare
`/forum/tracker.php` (`RUTRACKER_GATE_URL`), never `index.php`:

- Requests run as in-page fetches on the page the hidden site browser holds;
  it navigates when it holds no usable page or once after a challenged fetch.
  GPUI also uses that recovery when a held-page fetch reports an unreachable
  site, since a refused login redirect can look like a network failure.
  Navigations are judged as soon as the page commits, with a 75 s budget and
  15 s of grace for a check that solves itself.
- A navigation that ends signed out answers the expired failure at once
  (`RUTRACKER_GATE_SCRIPT`); no body runs.
- A check that needs the person shows **Open the check**. The check sheet keeps
  the challenge page or loads the gate, and closes only on a page from a gated
  path (`passed` in `RUTRACKER_PAGE_SCRIPT`). Done on a page that proves
  nothing reports the check as not finished, and the stopped search is not
  repeated. In GPUI, the button appears on the challenge error and stays
  available if the check window closes unfinished. The Windows GPUI helper
  opens a fresh gate page because it blocks network requests while idle.
- The sign-in sheet starts at `login.php`, itself gated, so signing in also
  passes the check. On the iOS simulator, WKWebView does not pass the check by
  itself; it ends at an interactive "Verify you are human".
- On desktop, a sheet that loads no new page for five minutes
  (`SHEET_IDLE_MS`) closes as unfinished. The clock restarts on every page, so
  the time to type a password or solve the check counts per page, not from when
  the sheet opened. No sheet stays open longer than 30 minutes (`SHEET_MAX_MS`),
  even on a page that keeps reloading itself.

The decision logic lives in pure drivers tested against path-gated fake sites
with a virtual clock: `mobile/ios/SingzTorrent/SiteWait.h`
(`mobile/scripts/test-torrent-site-wait.sh`, with `--controls` for the
negative controls), `mobile/android/.../TorrentSiteWait.kt`
(`TorrentSiteWaitTest`), `src/main/torrent-site-wait.ts`
(`tests/unit/torrent-site-wait.test.ts`), and the shared WebKit and WebView2
driver `native/torrent/gpui/site_wait.h` (`gpui_site_wait` in CTest).
Each includes the `index-loop`
control: the same driver pointed at `index.php` never reaches results.

## Lifecycle and storage

Inspection only fetches torrent metadata. Every payload filename is mapped to
an internal numeric filename; all unselected files have zero priority.
Libtorrent may still fetch boundary pieces shared with the chosen file.
The downloaded song is hash verified before export. Symlink entries, unsafe
portable filenames, metadata above 16 MiB and selected files above 5 GiB are
rejected. Up to 200 songs can be retained across the queue and completed downloads.
One song downloads at a time; completing it starts the next queued song.
The Downloads tab remains available while browsing for more songs.

Pause saves resume data and pauses the entire queue. A restarted app restores
unfinished work paused; Resume continues it. Cancel removes only the selected
queued or active song; other queued songs remain. On iOS, backgrounding pauses
work; downloads need the app in the foreground. Android uses a dataSync
foreground service with a progress notification and Pause action. Notification
permission is requested at the initiating tap; denying it does not deny the
download. OS process termination can interrupt either platform; reopen and
resume the durable job. A Resume that cannot start anything (for example the
saved torrent data is unreadable) reports the error and leaves the queue
paused, so every screen keeps offering Resume and none claims a live download.
The desktop titlebar entry applies the same rule to whatever state it is given:
a paused song with nothing moving behind it reads as Paused and is not polled.

Mobile jobs live outside `singz-projects`, under durable private
`torrent-downloads`. On import, a completed file is copied to the existing
`singz-projects/imports/<uuid>` staging area. The original remains in Ready to add
until the user explicitly removes it, including after closing or cancelling Add
song. Repeated handoffs create independent disposable copies. iOS storage is
excluded from backup. Desktop jobs live in userData/torrent-downloads and use
allowlisted copies in userData/torrent-imports (discarded on next launch).
The native queue is atomically persisted in queue.bencode, with a bounded v1
job migration and recovery of v1 exported originals using their saved metadata.
A malformed queue returns an error rather than crashing.

The libtorrent SDK is always Release. Its exported Debug assertion definition
is removed for consumers because it changes public C++ object layouts. This
is required even when the surrounding Android application is Debug.

## Verification

Unit coverage exercises request boundaries, Cyrillic encoding, seeder sorting,
selection, pagination, recovery and late-result disposal. The native integration
test runs a real local TCP seeder, selective transfer, pause/restart/resume,
byte verification, unselected-file exclusion, queue advancement, repeated
handoff, malformed persisted records, legacy recovery and targeted removal:

```sh
cmake -S native/torrent -B .engines-src/torrent/tests \
  -DCMAKE_BUILD_TYPE=Debug -DSINGZ_TORRENT_TESTS=ON \
  -DCMAKE_PREFIX_PATH="$PWD/vendor/torrent/darwin-arm64" \
  -DOPENSSL_ROOT_DIR="$PWD/vendor/torrent/darwin-arm64" \
  -DOPENSSL_USE_STATIC_LIBS=ON
cmake --build .engines-src/torrent/tests --parallel 4
ctest --test-dir .engines-src/torrent/tests --output-on-failure
```

The phone screen's states have Jest coverage (`mobile/__tests__/torrent-*.test.*`,
including gates that the views use `@singz/ui/native` and translated strings).
To look at one on a simulator without the site or the engine, a Debug build with
torrents enabled takes a fixture: over the debugger, set
`globalThis.__test.torrentFixture` to a scenario of `mobile/src/ui/TorrentFixture.ts`
(signed-out, expired, challenge, challenge-unfinished, challenge-signed-out,
verify-signed-out, unconfirmed, idle, find-searching, find-results, find-empty,
find-album, find-artist, find-versions, picker, queue, failed, ready,
importing) and call
`globalThis.__test.openTorrent()` from the catalog. Release builds never load
the fixture.

Run `mobile/scripts/test-torrent-navigation.sh` on macOS for the iOS navigation
allowlist regression cases (including Cloudflare frames and blocked external
main-page/popup navigation).

The test-only peer connector is excluded from production builds. Device E2E
uses fixture provider responses and the real native downloader, then drives
the existing Add song handoff. Live RuTracker authentication/search requires
a user's own site session. On 2026-12-15 the desktop driver was verified live
with a real account (sign-in, verify, batched searches and file lists through
the gate), and the iOS driver live as a guest (verify, the signed-out rule and
the sign-in sheet meeting Cloudflare's check); a signed-in phone run and
Android against the live site remain unverified.


## Search by filename across torrents

`services/torrent-index` is the metadata index and read-only HTTP service. It
searches actual audio basenames, groups matching files by release, and sorts
releases by seeders descending. An album title does not have to contain the
search term. Both apps can display matching file previews and catalog coverage.

This requires a separately populated catalog of topic IDs and verified torrent
metadata. The service has not been deployed and no RuTracker-wide metadata
corpus has been imported. Release-title search remains the default. The
filename tab is hidden until the verified catalog is published and
`TORRENT_FILENAME_SEARCH_ENABLED` is enabled; the client never silently uses
title search or claims a partial catalog covers all RuTracker torrents. See
[the service instructions](../services/torrent-index/README.md).
