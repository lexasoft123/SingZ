import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "RuTrackerで検索",
  'torrent.phone.title': "RuTrackerの曲",
  'torrent.phone.tab.search': "検索",
  'torrent.phone.tab.downloadsCount': "ダウンロード · {n}",
  'torrent.phone.back.library': "ライブラリに戻る",
  'torrent.phone.back.releases': "リリース一覧に戻る",
  'torrent.phone.dismiss': "閉じる",
  'torrent.phone.format.mp3Only': "MP3のみ",
  'torrent.phone.account.signInBody': "SingZはRuTrackerのログインページをここで開きます。そこでログインしてください。サイトから確認を求められた場合もそこで行います。パスワードはサイト側にだけ残ります。",
  'torrent.phone.song.hint': "アルバムやディスコグラフィの中からトラックを探します。追加するまで何もダウンロードされません。",
  'torrent.phone.song.checked': "{known}件のリリースのうち{checked}件を確認済み",
  'torrent.phone.song.matches': "一致したトラック：{n}",
  'torrent.phone.release.summary': "リリース：{n}件 · シーダーの多い順",
  'torrent.phone.picker.meta': "リリース全体 {size} · シーダー：{n}",
  'torrent.phone.picker.onlyThis': "このファイルだけをダウンロードします。リリースのほかのファイルはそのままです。",
  'torrent.phone.added.ios': "ダウンロードに追加しました。SingZを開いたままにしてください。アプリがバックグラウンドに移るとダウンロードは一時停止します。",
  'torrent.phone.added.android': "ダウンロードに追加しました。SingZがバックグラウンドでもダウンロードは続きます。",
  'torrent.phone.background.ios': "SingZを開いたままにしてください。アプリがバックグラウンドに移るとダウンロードは一時停止します。",
  'torrent.phone.background.android': "SingZがバックグラウンドでもダウンロードは続きます。",
  'torrent.phone.ready.title': "追加できます · {n}",
  'torrent.phone.ready.hint': "「曲を追加」はファイルをSingZにコピーします。ダウンロードは削除するまでここに残ります。",
  'torrent.phone.ready.add': "曲を追加",
  'torrent.phone.ready.addAria': "曲を追加：{name}",
  'torrent.phone.ready.copying': "コピー中…",
  'torrent.phone.remove.title': "このダウンロードを削除しますか？",
  'torrent.phone.remove.body': "{name}はこのスマートフォンから削除されます。追加済みの曲はライブラリに残ります。",
  'torrent.phone.remove.keep': "残す",
  'torrent.phone.error.busy': "RuTrackerがまだ前のリクエストに応答しています。しばらくしてからもう一度お試しください。",
  'torrent.phone.error.needArtistTitle': "アーティスト名と曲名を入力してください。"
}
