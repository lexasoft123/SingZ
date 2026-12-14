import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "RuTracker'da ara",
  'torrent.phone.title': "RuTracker şarkıları",
  'torrent.phone.tab.search': "Ara",
  'torrent.phone.tab.downloadsCount': "İndirilenler · {n}",
  'torrent.phone.back.library': "Kütüphaneye dön",
  'torrent.phone.back.releases': "Yayınlara dön",
  'torrent.phone.dismiss': "Kapat",
  'torrent.phone.format.mp3Only': "Yalnızca MP3",
  'torrent.phone.account.signInBody': "SingZ, RuTracker oturum açma sayfasını tam burada açar. Orada oturum açın; istenirse doğrulamayı da tamamlayın. Parolanız sitede kalır.",
  'torrent.phone.song.hint': "Parçayı albümlerin ve diskografilerin içinde bulur. Siz eklemeden hiçbir şey indirilmez.",
  'torrent.phone.song.checked': "{known} yayından {checked} tanesi denetlendi",
  'torrent.phone.song.matches': "Eşleşen parça: {n}",
  'torrent.phone.release.summary': "Yayın: {n} · en çok seeder olan önce",
  'torrent.phone.picker.meta': "Tam yayında {size} · Seeder: {n}",
  'torrent.phone.picker.onlyThis': "Yalnızca bu dosya indirilir. Yayının geri kalanına dokunulmaz.",
  'torrent.phone.added.ios': "İndirilenlere eklendi. SingZ'i açık tutun: uygulama arka plana geçince indirmeler duraklar.",
  'torrent.phone.added.android': "İndirilenlere eklendi. SingZ arka plandayken de inmeye devam eder.",
  'torrent.phone.background.ios': "SingZ'i açık tutun: uygulama arka plana geçince indirmeler duraklar.",
  'torrent.phone.background.android': "SingZ arka plandayken indirmeler devam eder.",
  'torrent.phone.ready.title': "Eklenmeye hazır · {n}",
  'torrent.phone.ready.hint': "Şarkı ekle, dosyayı SingZ'e kopyalar. İndirme, siz kaldırana kadar burada durur.",
  'torrent.phone.ready.add': "Şarkı ekle",
  'torrent.phone.ready.addAria': "Şarkı ekle: {name}",
  'torrent.phone.ready.copying': "Kopyalanıyor…",
  'torrent.phone.remove.title': "Bu indirme kaldırılsın mı?",
  'torrent.phone.remove.body': "{name} bu telefondan silinecek. Daha önce eklediğiniz şarkılar kütüphanenizde kalır.",
  'torrent.phone.remove.keep': "Tut",
  'torrent.phone.error.busy': "RuTracker hâlâ önceki isteğe yanıt veriyor. Birazdan tekrar deneyin.",
  'torrent.phone.error.needArtistTitle': "Bir sanatçı ve şarkı adı girin."
}
