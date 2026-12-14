import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "Maghanap sa RuTracker",
  'torrent.phone.title': "Mga kanta mula sa RuTracker",
  'torrent.phone.tab.search': "Hanapin",
  'torrent.phone.tab.downloadsCount': "Mga download · {n}",
  'torrent.phone.back.library': "Bumalik sa librarya",
  'torrent.phone.back.releases': "Bumalik sa mga release",
  'torrent.phone.dismiss': "Isara",
  'torrent.phone.format.mp3Only': "MP3 lang",
  'torrent.phone.account.signInBody': "Binubuksan ng SingZ ang sign-in page ng RuTracker mismo rito. Mag-sign in doon, kasama ang anumang check na hihilingin nito. Nasa site lang ang password mo.",
  'torrent.phone.song.hint': "Hinahanap ang track sa loob ng mga album at diskograpiya. Walang ida-download hangga't hindi mo idinaragdag.",
  'torrent.phone.song.checked': "Nasuri ang {checked} sa {known} release",
  'torrent.phone.song.matches': "Mga katugmang track: {n}",
  'torrent.phone.release.summary': "Mga release: {n} · pinakamaraming seeder muna",
  'torrent.phone.picker.meta': "{size} sa buong release · Mga seeder: {n}",
  'torrent.phone.picker.onlyThis': "Ang file na ito lang ang ida-download. Hindi gagalawin ang iba pa sa release.",
  'torrent.phone.added.ios': "Naidagdag sa mga download. Panatilihing bukas ang SingZ: nagpa-pause ang mga download kapag nasa background ang app.",
  'torrent.phone.added.android': "Naidagdag sa mga download. Magpapatuloy itong mag-download habang nasa background ang SingZ.",
  'torrent.phone.background.ios': "Panatilihing bukas ang SingZ: nagpa-pause ang mga download kapag nasa background ang app.",
  'torrent.phone.background.android': "Nagpapatuloy ang mga download habang nasa background ang SingZ.",
  'torrent.phone.ready.title': "Handa nang idagdag · {n}",
  'torrent.phone.ready.hint': "Kinokopya ng Magdagdag ng kanta ang file sa SingZ. Mananatili rito ang download hangga't hindi mo inaalis.",
  'torrent.phone.ready.add': "Magdagdag ng kanta",
  'torrent.phone.ready.addAria': "Magdagdag ng kanta: {name}",
  'torrent.phone.ready.copying': "Kinokopya…",
  'torrent.phone.remove.title': "Alisin ang download na ito?",
  'torrent.phone.remove.body': "Made-delete ang {name} sa teleponong ito. Mananatili sa librarya ang mga kantang naidagdag mo na.",
  'torrent.phone.remove.keep': "Panatilihin",
  'torrent.phone.error.busy': "Sumasagot pa ang RuTracker sa nakaraang request. Subukan ulit mamaya.",
  'torrent.phone.error.needArtistTitle': "Maglagay ng artist at pamagat ng kanta."
}
