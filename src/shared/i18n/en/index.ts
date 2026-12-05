import { common } from './common'
import { app } from './app'
import { settings } from './settings'
import { training } from './training'
import { lyrics } from './lyrics'
import { player } from './player'
import { library } from './library'
import { main } from './main'
import type { voice } from './voice'
import type { box } from './box'
import type { nativeOffer } from './native-offer'
import type { torrent } from './torrent'

const base = { ...common, ...app, ...settings, ...training, ...lyrics, ...player, ...library, ...main }

// Box and native-offer keys are typed here but registered by the Box/main consumers, keeping
// Desktop's eager English dictionary unchanged.
// Voice keys are typed here but registered by the lazy Voice strip chunk
// (components/voice-strings.ts), keeping the eager English dictionary under the
// renderer entry budget (scripts/check-renderer-split.mjs). The song-download
// dialog's keys are the same: registered by components/torrent-strings.ts.
export const en = base as typeof base & typeof box & typeof voice & typeof torrent & typeof nativeOffer
