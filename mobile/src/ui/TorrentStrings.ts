/*
 * The RuTracker screen's words. Shared dialog keys (src/shared/i18n/<locale>/torrent.ts) plus the
 * phone's own `torrent.phone.*` keys (i18n/<locale>/torrent.ts), registered into the same i18n core
 * the rest of the phone uses. Reachable only through features/torrent-feature.tsx (build fence).
 * Call tt() during render; never freeze a string at module level.
 */
import { i18nLookup, i18nRegister } from '../gen/training-lib'
import type { Vars } from '../../../src/shared/i18n/rules'
import { torrent as enShared } from '../../../src/shared/i18n/en/torrent'
import { torrentPhone as enPhone } from '../i18n/en/torrent'
import { torrent as es419Shared } from '../../../src/shared/i18n/es-419/torrent'
import { torrentPhone as es419Phone } from '../i18n/es-419/torrent'
import { torrent as ptBRShared } from '../../../src/shared/i18n/pt-BR/torrent'
import { torrentPhone as ptBRPhone } from '../i18n/pt-BR/torrent'
import { torrent as trShared } from '../../../src/shared/i18n/tr/torrent'
import { torrentPhone as trPhone } from '../i18n/tr/torrent'
import { torrent as ruShared } from '../../../src/shared/i18n/ru/torrent'
import { torrentPhone as ruPhone } from '../i18n/ru/torrent'
import { torrent as zhCNShared } from '../../../src/shared/i18n/zh-CN/torrent'
import { torrentPhone as zhCNPhone } from '../i18n/zh-CN/torrent'
import { torrent as hiShared } from '../../../src/shared/i18n/hi/torrent'
import { torrentPhone as hiPhone } from '../i18n/hi/torrent'
import { torrent as jaShared } from '../../../src/shared/i18n/ja/torrent'
import { torrentPhone as jaPhone } from '../i18n/ja/torrent'
import { torrent as koShared } from '../../../src/shared/i18n/ko/torrent'
import { torrentPhone as koPhone } from '../i18n/ko/torrent'
import { torrent as thShared } from '../../../src/shared/i18n/th/torrent'
import { torrentPhone as thPhone } from '../i18n/th/torrent'
import { torrent as idShared } from '../../../src/shared/i18n/id/torrent'
import { torrentPhone as idPhone } from '../i18n/id/torrent'
import { torrent as viShared } from '../../../src/shared/i18n/vi/torrent'
import { torrentPhone as viPhone } from '../i18n/vi/torrent'
import { torrent as filShared } from '../../../src/shared/i18n/fil/torrent'
import { torrentPhone as filPhone } from '../i18n/fil/torrent'
import { torrent as msShared } from '../../../src/shared/i18n/ms/torrent'
import { torrentPhone as msPhone } from '../i18n/ms/torrent'
import { torrent as zhTWShared } from '../../../src/shared/i18n/zh-TW/torrent'
import { torrentPhone as zhTWPhone } from '../i18n/zh-TW/torrent'
import { matchTorrentError } from '../../../src/shared/torrent-errors'

i18nRegister('en', { ...enShared, ...enPhone })
i18nRegister('es-419', { ...es419Shared, ...es419Phone })
i18nRegister('pt-BR', { ...ptBRShared, ...ptBRPhone })
i18nRegister('tr', { ...trShared, ...trPhone })
i18nRegister('ru', { ...ruShared, ...ruPhone })
i18nRegister('zh-CN', { ...zhCNShared, ...zhCNPhone })
i18nRegister('hi', { ...hiShared, ...hiPhone })
i18nRegister('ja', { ...jaShared, ...jaPhone })
i18nRegister('ko', { ...koShared, ...koPhone })
i18nRegister('th', { ...thShared, ...thPhone })
i18nRegister('id', { ...idShared, ...idPhone })
i18nRegister('vi', { ...viShared, ...viPhone })
i18nRegister('fil', { ...filShared, ...filPhone })
i18nRegister('ms', { ...msShared, ...msPhone })
i18nRegister('zh-TW', { ...zhTWShared, ...zhTWPhone })

export type TorrentKey = keyof typeof enShared | keyof typeof enPhone
export const tt = (key: TorrentKey, vars?: Vars): string => i18nLookup(key, vars)

/** Phone-raised messages the shared table cannot pin (native modules, the finder's constructor). */
export const PHONE_TORRENT_ERRORS: ReadonlyArray<{ match: string; prefix?: boolean; key: keyof typeof enPhone }> = [
  { match: 'Another RuTracker request is in progress', key: 'torrent.phone.error.busy' },
  { match: 'Enter an artist, track or album', prefix: true, key: 'torrent.phone.error.needQuery' }
]

/** A raw engine/site message as words the user can act on. `signIn` offers "Sign in again"; `check` offers "Open the check". */
export function describeTorrentError(message: string): { text: string; signIn: boolean; check?: true } {
  const known = matchTorrentError(message)
  if (known) return { text: tt(known.key), signIn: known.signIn, ...(known.action === 'check' ? { check: true as const } : {}) }
  const phone = PHONE_TORRENT_ERRORS.find((e) => (e.prefix ? message.startsWith(e.match) : message === e.match))
  if (phone) return { text: tt(phone.key), signIn: false }
  return { text: tt('torrent.error.generic', { error: message }), signIn: false }
}
