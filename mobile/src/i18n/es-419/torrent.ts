import type { Translation } from '../../../../src/shared/i18n/types'
import type { torrentPhone as en } from '../en/torrent'

export const torrentPhone: Translation<typeof en> = {
  'torrent.phone.entry': "Buscar en RuTracker",
  'torrent.phone.title': "Canciones de RuTracker",
  'torrent.phone.tab.search': "Buscar",
  'torrent.phone.tab.downloadsCount': "Descargas · {n}",
  'torrent.phone.back.library': "Volver a la biblioteca",
  'torrent.phone.back.releases': "Volver a los lanzamientos",
  'torrent.phone.dismiss': "Descartar",
  'torrent.phone.format.mp3Only': "Solo MP3",
  'torrent.phone.account.signInBody': "SingZ abre aquí mismo la página de inicio de sesión de RuTracker. Inicia sesión allí, incluida cualquier verificación que te pida. Tu contraseña se queda en el sitio.",
  'torrent.phone.song.hint': "Encuentra la pista dentro de álbumes y discografías. No se descarga nada hasta que la añadas.",
  'torrent.phone.song.checked': "Revisados {checked} de {known} lanzamientos",
  'torrent.phone.song.matches': "Pistas coincidentes: {n}",
  'torrent.phone.release.summary': "Lanzamientos: {n} · primero los de más seeders",
  'torrent.phone.picker.meta': "{size} en el lanzamiento completo · Seeders: {n}",
  'torrent.phone.picker.onlyThis': "Solo se descarga este archivo. El resto del lanzamiento no se toca.",
  'torrent.phone.added.ios': "Añadido a descargas. Mantén SingZ abierto: las descargas se pausan cuando la app pasa a segundo plano.",
  'torrent.phone.added.android': "Añadido a descargas. Sigue descargando mientras SingZ está en segundo plano.",
  'torrent.phone.background.ios': "Mantén SingZ abierto: las descargas se pausan cuando la app pasa a segundo plano.",
  'torrent.phone.background.android': "Las descargas continúan mientras SingZ está en segundo plano.",
  'torrent.phone.ready.title': "Listas para añadir · {n}",
  'torrent.phone.ready.hint': "Añadir canción copia el archivo a SingZ. La descarga se queda aquí hasta que la elimines.",
  'torrent.phone.ready.add': "Añadir canción",
  'torrent.phone.ready.addAria': "Añadir canción: {name}",
  'torrent.phone.ready.copying': "Copiando…",
  'torrent.phone.remove.title': "¿Eliminar esta descarga?",
  'torrent.phone.remove.body': "{name} se eliminará de este teléfono. Las canciones que ya añadiste siguen en tu biblioteca.",
  'torrent.phone.remove.keep': "Conservar",
  'torrent.phone.error.busy': "RuTracker sigue respondiendo a la solicitud anterior. Inténtalo de nuevo en un momento.",
  'torrent.phone.error.needArtistTitle': "Escribe un artista y el título de una canción."
}
