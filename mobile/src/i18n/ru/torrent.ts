/* Русский — the phone's own RuTracker strings, typed against English. */
import type { torrentPhone as en } from '../en/torrent'
import type { Translation } from '../../../../src/shared/i18n/types'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': 'Поиск на RuTracker',
  'torrent.phone.title': 'Песни с RuTracker',
  'torrent.phone.tab.search': 'Поиск',
  'torrent.phone.tab.downloadsCount': 'Загрузки · {n}',
  'torrent.phone.back.library': 'Назад в библиотеку',
  'torrent.phone.back.releases': 'Назад к релизам',
  'torrent.phone.dismiss': 'Скрыть',
  'torrent.phone.format.mp3Only': 'Только MP3',
  'torrent.phone.account.signInBody': 'SingZ откроет страницу входа RuTracker прямо здесь. Войдите там и пройдите проверки, если сайт их попросит. Пароль остаётся у сайта.',
  'torrent.phone.song.hint': 'Находит трек внутри альбомов и дискографий. Ничего не скачивается, пока вы его не добавите.',
  'torrent.phone.song.checked': 'Проверено {checked} из {known} релизов',
  'torrent.phone.song.matches': 'Подходящих треков: {n}',
  'torrent.phone.release.summary': 'Релизов: {n} · сначала с наибольшим числом сидеров',
  'torrent.phone.picker.meta': 'Весь релиз: {size} · Сидеры: {n}',
  'torrent.phone.picker.onlyThis': 'Скачается только этот файл. Остальное в релизе не трогаем.',
  'torrent.phone.added.ios': 'Добавлено в загрузки. Не закрывайте SingZ: в фоне загрузки ставятся на паузу.',
  'torrent.phone.added.android': 'Добавлено в загрузки. Скачивание продолжится, даже когда SingZ в фоне.',
  'torrent.phone.background.ios': 'Не закрывайте SingZ: в фоне загрузки ставятся на паузу.',
  'torrent.phone.background.android': 'Загрузки продолжаются, пока SingZ в фоне.',
  'torrent.phone.ready.title': 'Готово к добавлению · {n}',
  'torrent.phone.ready.hint': '«Добавить песню» копирует файл в SingZ. Загрузка остаётся здесь, пока вы её не удалите.',
  'torrent.phone.ready.add': 'Добавить песню',
  'torrent.phone.ready.addAria': 'Добавить песню: {name}',
  'torrent.phone.ready.copying': 'Копируем…',
  'torrent.phone.remove.title': 'Удалить эту загрузку?',
  'torrent.phone.remove.body': 'Файл {name} будет удалён с телефона. Уже добавленные песни останутся в библиотеке.',
  'torrent.phone.remove.keep': 'Оставить',
  'torrent.phone.error.busy': 'RuTracker ещё отвечает на предыдущий запрос. Повторите чуть позже.',
  'torrent.phone.error.needArtistTitle': 'Введите исполнителя и название песни.'
}
