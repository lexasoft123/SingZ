/*
 * The two songs the voice-monitor device driver plays, staged from the same
 * looped sample stems the player-session suite uses (player-session/seed.cjs),
 * in a staging root of their own so a player-session run elsewhere on this Mac
 * cannot rewrite them mid-run.
 *
 *  - "Voice Monitor six": six lanes, 2:02 (the monitor's M1 song, looped by a
 *    region for the ten minutes).
 *  - "Voice Monitor sixteen": the same six lanes plus ten added lanes (custom
 *    tracks, each a copy of one stem) = 16 lanes, for M3 at a changed tempo.
 *
 * Both are SILENT by construction: the song master is stored at 0 in the project
 * document, so the song opens muted and a reopen cannot bring the sound back
 * (the backend takes its master from the document), whatever the driver does
 * afterwards. The metronome click starts off, as in the suite's seed.
 *
 * Required BY the driver, not a driver: it arms nothing.
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { STEM_IDS } = require('../player-session/seed.cjs')

const SIX = 'Voice Monitor six'
const SIXTEEN = 'Voice Monitor sixteen'
const EXTRA_LANES = 10

function writeDoc(dir, edit) {
  const file = path.join(dir, 'project.json')
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  edit(doc)
  fs.writeFileSync(file, JSON.stringify(doc))
}

/** Returns `[{ name, dir, seconds, lanes }]` for the six-lane and sixteen-lane songs. */
function stageMonitorSongs(mobileRoot, outDir) {
  fs.mkdirSync(outDir, { recursive: true })
  // The stage root of seed.cjs is `os.tmpdir()/singz-player-session`; point it at ours.
  process.env.TMPDIR = path.join(outDir, 'tmp')
  fs.mkdirSync(process.env.TMPDIR, { recursive: true })
  const { stageSongs } = require('../player-session/seed.cjs')
  const [base] = stageSongs(mobileRoot)

  const six = path.join(outDir, SIX)
  fs.rmSync(six, { recursive: true, force: true })
  fs.cpSync(base.dir, six, { recursive: true })
  writeDoc(six, (doc) => {
    doc.name = SIX
    doc.settings.masterVolume = 0
  })

  const sixteen = path.join(outDir, SIXTEEN)
  fs.rmSync(sixteen, { recursive: true, force: true })
  fs.cpSync(base.dir, sixteen, { recursive: true })
  writeDoc(sixteen, (doc) => {
    doc.name = SIXTEEN
    doc.settings.masterVolume = 0
    doc.settings.custom = []
    for (let i = 0; i < EXTRA_LANES; i++) {
      const id = `custom-lane-${i + 1}`
      const file = `stems/${id}.flac`
      fs.copyFileSync(path.join(sixteen, 'stems', `${STEM_IDS[i % STEM_IDS.length]}.flac`), path.join(sixteen, file))
      doc.settings.custom.push({ id, label: `Lane ${i + 7}`, color: '#9ad5ff', file })
      doc.settings.tracks[id] = { muted: false, solo: false, volume: 0.6 }
    }
  })

  return [
    { name: SIX, dir: six, seconds: base.seconds, lanes: 6 },
    { name: SIXTEEN, dir: sixteen, seconds: base.seconds, lanes: 6 + EXTRA_LANES }
  ]
}

module.exports = { stageMonitorSongs, SIX, SIXTEEN, EXTRA_LANES }
