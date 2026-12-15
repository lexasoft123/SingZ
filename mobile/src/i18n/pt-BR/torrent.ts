import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "Pesquisar no RuTracker",
  'torrent.phone.title': "Músicas do RuTracker",
  'torrent.phone.tab.search': "Pesquisar",
  'torrent.phone.tab.downloadsCount': "Downloads · {n}",
  'torrent.phone.back.library': "Voltar à biblioteca",
  'torrent.phone.back.releases': "Voltar aos lançamentos",
  'torrent.phone.dismiss': "Dispensar",
  'torrent.phone.format.mp3Only': "Somente MP3",
  'torrent.phone.account.signInBody': "O SingZ abre a página de login do RuTracker aqui mesmo. Entre lá, incluindo qualquer verificação que ela pedir. Sua senha fica com o site.",
  'torrent.phone.song.hint': "Encontra a faixa dentro de álbuns e discografias. Nada é baixado até você adicioná-la.",
  'torrent.phone.song.checked': "{checked} de {known} lançamentos verificados",
  'torrent.phone.song.matches': "Faixas correspondentes: {n}",
  'torrent.phone.release.summary': "Lançamentos: {n} · mais seeders primeiro",
  'torrent.phone.picker.meta': "{size} no lançamento completo · Seeders: {n}",
  'torrent.phone.picker.onlyThis': "Só este arquivo é baixado. O resto do lançamento fica intacto.",
  'torrent.phone.added.ios': "Adicionado aos downloads. Mantenha o SingZ aberto: os downloads pausam quando o app vai para segundo plano.",
  'torrent.phone.added.android': "Adicionado aos downloads. Continua baixando com o SingZ em segundo plano.",
  'torrent.phone.background.ios': "Mantenha o SingZ aberto: os downloads pausam quando o app vai para segundo plano.",
  'torrent.phone.background.android': "Os downloads continuam com o SingZ em segundo plano.",
  'torrent.phone.ready.title': "Prontas para adicionar · {n}",
  'torrent.phone.ready.hint': "Adicionar música copia o arquivo para o SingZ. O download fica aqui até você removê-lo.",
  'torrent.phone.ready.add': "Adicionar música",
  'torrent.phone.ready.addAria': "Adicionar música: {name}",
  'torrent.phone.ready.copying': "Copiando…",
  'torrent.phone.remove.title': "Remover este download?",
  'torrent.phone.remove.body': "{name} será apagado deste telefone. As músicas que você já adicionou continuam na biblioteca.",
  'torrent.phone.remove.keep': "Manter",
  'torrent.phone.error.busy': "O RuTracker ainda está respondendo à solicitação anterior. Tente de novo daqui a pouco.",
  'torrent.phone.error.needArtistTitle': "Informe um artista e o título de uma música."
}
