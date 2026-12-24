const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { test } = require('node:test')

test('all generated torrent browser scripts match the shared source', () => {
  const root = resolve(__dirname, '../..')
  const result = spawnSync(process.execPath, ['scripts/sync-torrent-scripts.cjs', '--check'],
                           { cwd: root, encoding: 'utf8', timeout: 10_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const gpui = readFileSync(resolve(root, 'native/torrent/gpui/site_scripts.h'), 'utf8')
  assert.match(gpui, /const szO=origin,/)
  assert.match(gpui, /const szO=location\.origin,/)
  assert.match(gpui, /ctl=globalThis\.singzMetadataAbort=new AbortController/)
  assert.match(gpui, /redirect:'error',signal:ctl\.signal/)
  assert.doesNotMatch(gpui, /https:\/\/rutracker\.org/)
})
