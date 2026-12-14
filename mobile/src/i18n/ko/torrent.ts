import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "RuTracker에서 검색",
  'torrent.phone.title': "RuTracker의 노래",
  'torrent.phone.tab.search': "검색",
  'torrent.phone.tab.downloadsCount': "다운로드 · {n}",
  'torrent.phone.back.library': "라이브러리로 돌아가기",
  'torrent.phone.back.releases': "릴리스로 돌아가기",
  'torrent.phone.dismiss': "닫기",
  'torrent.phone.format.mp3Only': "MP3만",
  'torrent.phone.account.signInBody': "SingZ가 RuTracker 로그인 페이지를 바로 여기서 엽니다. 거기서 로그인하고, 사이트가 요구하는 확인 절차도 진행하세요. 비밀번호는 사이트에만 남습니다.",
  'torrent.phone.song.hint': "앨범과 디스코그래피 안에서 트랙을 찾습니다. 추가하기 전에는 아무것도 다운로드되지 않습니다.",
  'torrent.phone.song.checked': "릴리스 {known}개 중 {checked}개 확인함",
  'torrent.phone.song.matches': "일치하는 트랙: {n}",
  'torrent.phone.release.summary': "릴리스: {n}개 · 시더 많은 순",
  'torrent.phone.picker.meta': "전체 릴리스 {size} · 시더: {n}",
  'torrent.phone.picker.onlyThis': "이 파일만 다운로드됩니다. 릴리스의 나머지는 그대로 둡니다.",
  'torrent.phone.added.ios': "다운로드에 추가했습니다. SingZ를 열어 두세요. 앱이 백그라운드로 가면 다운로드가 일시정지됩니다.",
  'torrent.phone.added.android': "다운로드에 추가했습니다. SingZ가 백그라운드에 있어도 계속 다운로드됩니다.",
  'torrent.phone.background.ios': "SingZ를 열어 두세요. 앱이 백그라운드로 가면 다운로드가 일시정지됩니다.",
  'torrent.phone.background.android': "SingZ가 백그라운드에 있어도 다운로드가 계속됩니다.",
  'torrent.phone.ready.title': "추가할 준비됨 · {n}",
  'torrent.phone.ready.hint': "노래 추가는 파일을 SingZ로 복사합니다. 다운로드는 삭제하기 전까지 여기에 남습니다.",
  'torrent.phone.ready.add': "노래 추가",
  'torrent.phone.ready.addAria': "노래 추가: {name}",
  'torrent.phone.ready.copying': "복사 중…",
  'torrent.phone.remove.title': "이 다운로드를 삭제할까요?",
  'torrent.phone.remove.body': "{name}이(가) 이 휴대폰에서 삭제됩니다. 이미 추가한 노래는 라이브러리에 남습니다.",
  'torrent.phone.remove.keep': "유지",
  'torrent.phone.error.busy': "RuTracker가 아직 이전 요청에 응답하는 중입니다. 잠시 후 다시 시도하세요.",
  'torrent.phone.error.needArtistTitle': "아티스트와 노래 제목을 입력하세요."
}
