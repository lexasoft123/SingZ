import { NativeModules, Platform } from 'react-native'
import {
  ruTrackerSearchURL,
  type TorrentRequest,
  type TorrentResult,
  type TorrentSearchesData,
  type TorrentSiteDiag,
  type TorrentTransport,
  type TorrentVerifyData
} from '../../src/shared/torrent'
import { serializeSiteRequests } from '../../src/shared/torrent-song-session'
import { log } from './log'
import { searchTorrentFilenames } from '../../src/shared/torrent-filenames'
import { requestForegroundNotification } from './foreground-notification'
const native = NativeModules.SingzTorrent as { request(input: string): Promise<string> } | undefined
export async function torrentRequest(request: TorrentRequest): Promise<TorrentResult> {
  if (request.op === 'search' && request.mode === 'filename') {
    try {
      return { ok: true, data: await searchTorrentFilenames(request.query, request.offset) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Filename search failed' }
    }
  }
  if (!native)
    return {
      ok: false,
      error: 'The torrent engine is missing from this build. Rebuild and install the native app.'
    }
  try {
    if (request.op === 'search') log('torrent', `Search releases: ${request.query}`)
    if (request.op === 'searches')
      log('torrent', `Search releases: ${request.queries.map((q) => q.query).join(' | ')}`)
    if (request.op === 'files') log('torrent', `Reading file list: release ${request.release}`)
    if (request.op === 'filesMany')
      log('torrent', `Reading file lists: releases ${request.releases.join(', ')}`)
    if (request.op === 'start' || request.op === 'resume')
      await requestForegroundNotification('torrent')
    // The site browsers fetch a title query from the address built here, never from the words.
    const payload =
      request.op === 'search'
        ? { ...request, url: ruTrackerSearchURL(request.query, request.offset) }
        : request.op === 'searches'
          ? {
              ...request,
              queries: request.queries.map((q) => ({
                ...q,
                url: ruTrackerSearchURL(q.query, q.offset)
              }))
            }
          : request
    const result = JSON.parse(await native.request(JSON.stringify(payload))) as TorrentResult
    if (['search', 'searches', 'files', 'filesMany', 'verify'].includes(request.op))
      log(
        'torrent',
        result.ok ? `${request.op} completed` : `${request.op} failed: ${result.error}`,
        result.ok ? 'info' : 'warn'
      )
    // What the site browser saw on a page it could not use: markers, path and title, never page content.
    for (const diag of diagnostics(request, result))
      log('torrent', `${request.op} page diagnostic: ${JSON.stringify(diag)}`, 'warn')
    if (request.op === 'connect' && result.ok) {
      const { state, blocked } = result.data as { state?: string; blocked?: string[] }
      log('torrent', `connect ended ${state ?? 'without a state'}`)
      if (blocked?.length) log('torrent', `connect refused navigations to: ${blocked.join(', ')}`, 'warn')
    }
    if (['start', 'pause', 'resume', 'cancel', 'consume'].includes(request.op))
      log(
        'torrent',
        request.op + (result.ok ? ' completed' : ' failed'),
        result.ok ? 'info' : 'error'
      )
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Torrent operation failed'
    log('torrent', `${request.op} failed: ${message}`, 'warn')
    return { ok: false, error: message }
  }
}
/** The page diagnostics a result carries: a failed query of a batch, a verify that could not tell, a failed single request. */
function diagnostics(request: TorrentRequest, result: TorrentResult): TorrentSiteDiag[] {
  const found: Array<TorrentSiteDiag | undefined> = []
  if (!result.ok) found.push((result as { diag?: TorrentSiteDiag }).diag)
  else if (request.op === 'verify') {
    const data = result.data as TorrentVerifyData
    if (data.state === 'unknown' || data.state === 'challenge') found.push(data.diag)
  } else if (request.op === 'searches')
    for (const item of (result.data as TorrentSearchesData).results)
      if (!item.ok) found.push(item.diag)
  return found.filter((diag): diag is TorrentSiteDiag => !!diag)
}
/** Catalog key for the background-download note; the screen translates it. */
export function torrentBackgroundKey(
  where: 'queue' | 'added'
):
  | 'torrent.phone.background.ios'
  | 'torrent.phone.background.android'
  | 'torrent.phone.added.ios'
  | 'torrent.phone.added.android' {
  const os = Platform.OS === 'ios' ? 'ios' : 'android'
  return where === 'queue' ? `torrent.phone.background.${os}` : `torrent.phone.added.${os}`
}
/** The transport screens use: the site's single request slot is serialized. */
export const torrentTransport: TorrentTransport = serializeSiteRequests(torrentRequest)
