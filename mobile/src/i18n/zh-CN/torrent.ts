import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "搜索 RuTracker",
  'torrent.phone.title': "来自 RuTracker 的歌曲",
  'torrent.phone.tab.search': "搜索",
  'torrent.phone.tab.downloadsCount': "下载 · {n}",
  'torrent.phone.back.library': "返回曲库",
  'torrent.phone.back.releases': "返回发行版",
  'torrent.phone.dismiss': "关闭",
  'torrent.phone.format.mp3Only': "仅 MP3",
  'torrent.phone.account.signInBody': "SingZ 会直接在此打开 RuTracker 登录页面。请在那里登录，包括网站要求的任何验证。你的密码只留在该网站。",
  'torrent.phone.song.hint': "在专辑和全集中查找这首曲目。在你添加之前不会下载任何内容。",
  'torrent.phone.song.checked': "已检查 {known} 个发行版中的 {checked} 个",
  'torrent.phone.song.matches': "匹配曲目：{n}",
  'torrent.phone.release.summary': "发行版：{n} · 做种者多的在前",
  'torrent.phone.picker.meta': "完整发行版 {size} · 做种者：{n}",
  'torrent.phone.picker.onlyThis': "只会下载这个文件，发行版中的其余内容保持不变。",
  'torrent.phone.added.ios': "已加入下载。请保持 SingZ 打开：应用进入后台时下载会暂停。",
  'torrent.phone.added.android': "已加入下载。SingZ 在后台时也会继续下载。",
  'torrent.phone.background.ios': "请保持 SingZ 打开：应用进入后台时下载会暂停。",
  'torrent.phone.background.android': "SingZ 在后台时下载会继续。",
  'torrent.phone.ready.title': "可添加 · {n}",
  'torrent.phone.ready.hint': "“添加歌曲”会把文件复制到 SingZ。下载会保留在这里，直到你移除它。",
  'torrent.phone.ready.add': "添加歌曲",
  'torrent.phone.ready.addAria': "添加歌曲：{name}",
  'torrent.phone.ready.copying': "正在复制…",
  'torrent.phone.remove.title': "移除此下载？",
  'torrent.phone.remove.body': "{name} 将从这部手机中删除。你已添加的歌曲会保留在曲库中。",
  'torrent.phone.remove.keep': "保留",
  'torrent.phone.error.busy': "RuTracker 仍在响应上一个请求。请稍后再试。",
  'torrent.phone.error.needArtistTitle': "请输入艺术家和歌曲名称。"
}
