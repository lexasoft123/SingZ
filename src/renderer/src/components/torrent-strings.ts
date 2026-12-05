/*
 * The song-download dialog's strings, registered when its chunk loads rather
 * than with the eager dictionaries (the renderer entry has a size budget).
 * English is registered at import; the current language is fetched on demand.
 * Only the titlebar button and the drop screen's button — which are on screen
 * before the dialog is ever opened — live in the eager `app` / `library` files.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { register } from '../../../shared/i18n/core'
import { torrent as en } from '../../../shared/i18n/en/torrent'
import { getLocale, subscribeLocale } from '../../../shared/i18n/core'
import type { Locale } from '../../../shared/i18n/rules'

register('en', en)

const dict = (m: Promise<{ torrent: Record<string, string> }>): Promise<Record<string, string>> => m.then((x) => x.torrent)
const LOADERS: Record<Exclude<Locale, 'en'>, () => Promise<Record<string, string>>> = {
  'es-419': () => dict(import('../../../shared/i18n/es-419/torrent')),
  'pt-BR': () => dict(import('../../../shared/i18n/pt-BR/torrent')),
  tr: () => dict(import('../../../shared/i18n/tr/torrent')),
  ru: () => dict(import('../../../shared/i18n/ru/torrent')),
  'zh-CN': () => dict(import('../../../shared/i18n/zh-CN/torrent')),
  hi: () => dict(import('../../../shared/i18n/hi/torrent')),
  ja: () => dict(import('../../../shared/i18n/ja/torrent')),
  ko: () => dict(import('../../../shared/i18n/ko/torrent')),
  th: () => dict(import('../../../shared/i18n/th/torrent')),
  id: () => dict(import('../../../shared/i18n/id/torrent')),
  vi: () => dict(import('../../../shared/i18n/vi/torrent')),
  fil: () => dict(import('../../../shared/i18n/fil/torrent')),
  ms: () => dict(import('../../../shared/i18n/ms/torrent')),
  'zh-TW': () => dict(import('../../../shared/i18n/zh-TW/torrent'))
}

const loaded = new Set<Locale>(['en'])

/** Register the download dialog's strings for a language; resolves true when it newly loaded. */
export async function loadTorrentStrings(locale: Locale): Promise<boolean> {
  if (loaded.has(locale) || locale === 'en') return false
  register(locale, await LOADERS[locale]())
  loaded.add(locale)
  return true
}

/** Call in the download dialog: loads the current language and re-renders when it arrives. */
export function useTorrentStrings(): void {
  const locale = useSyncExternalStore(subscribeLocale, getLocale, getLocale)
  const [, bump] = useState(0)
  useEffect(() => {
    let live = true
    void loadTorrentStrings(locale)
      .then((fresh) => {
        if (live && fresh) bump((n) => n + 1)
      })
      .catch(() => undefined) // English fallback stays on screen
    return () => {
      live = false
    }
  }, [locale])
}
