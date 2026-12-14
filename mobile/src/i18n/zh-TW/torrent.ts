import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "搜尋 RuTracker",
  'torrent.phone.title': "來自 RuTracker 的歌曲",
  'torrent.phone.tab.search': "搜尋",
  'torrent.phone.tab.downloadsCount': "下載 · {n}",
  'torrent.phone.back.library': "返回曲庫",
  'torrent.phone.back.releases': "返回發行版",
  'torrent.phone.dismiss': "關閉",
  'torrent.phone.format.mp3Only': "僅 MP3",
  'torrent.phone.account.signInBody': "SingZ 會直接在此開啟 RuTracker 登入頁面。請在那裡登入，包括網站要求的任何驗證。你的密碼只留在該網站。",
  'torrent.phone.song.hint': "在專輯和全集中尋找這首曲目。在你新增之前不會下載任何內容。",
  'torrent.phone.song.checked': "已檢查 {known} 個發行版中的 {checked} 個",
  'torrent.phone.song.matches': "符合的曲目：{n}",
  'torrent.phone.release.summary': "發行版：{n} · 做種者多的在前",
  'torrent.phone.picker.meta': "完整發行版 {size} · 做種者：{n}",
  'torrent.phone.picker.onlyThis': "只會下載這個檔案，發行版中的其餘內容保持不變。",
  'torrent.phone.added.ios': "已加入下載。請保持 SingZ 開啟：App 進入背景時下載會暫停。",
  'torrent.phone.added.android': "已加入下載。SingZ 在背景時也會繼續下載。",
  'torrent.phone.background.ios': "請保持 SingZ 開啟：App 進入背景時下載會暫停。",
  'torrent.phone.background.android': "SingZ 在背景時下載會繼續。",
  'torrent.phone.ready.title': "可新增 · {n}",
  'torrent.phone.ready.hint': "「新增歌曲」會把檔案複製到 SingZ。下載會保留在這裡，直到你移除它。",
  'torrent.phone.ready.add': "新增歌曲",
  'torrent.phone.ready.addAria': "新增歌曲：{name}",
  'torrent.phone.ready.copying': "正在複製…",
  'torrent.phone.remove.title': "移除此下載？",
  'torrent.phone.remove.body': "{name} 將從這支手機中刪除。你已新增的歌曲會保留在曲庫中。",
  'torrent.phone.remove.keep': "保留",
  'torrent.phone.error.busy': "RuTracker 仍在回應上一個請求。請稍後再試。",
  'torrent.phone.error.needArtistTitle': "請輸入演出者和歌曲名稱。"
}
