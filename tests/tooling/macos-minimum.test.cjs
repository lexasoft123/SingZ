'use strict'
// One file built without a deployment target needs the macOS of the machine that
// built it, and with it the whole app: a preview built on 27.3 asked for 27.3.
const { test } = require('node:test')
const assert = require('node:assert')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const read = (path) => readFileSync(join(__dirname, '../..', path), 'utf8')
const MINIMUM = '14.0'

test('the packager and the helper build agree on the oldest macOS', () => {
  for (const path of ['scripts/package-gpui-macos.py', 'scripts/build-gpui-native.py']) {
    assert.match(read(path), new RegExp(`^MACOS_MINIMUM = '${MINIMUM.replace('.', '\\.')}'$`, 'm'), path)
  }
  assert.match(read('scripts/build-gpui-native.py'), /-DCMAKE_OSX_DEPLOYMENT_TARGET=\{MACOS_MINIMUM\}/)
})

test('both engines are built for that macOS on both architectures', () => {
  for (const name of ['vendor-llama.sh', 'vendor-crispasr.sh']) {
    const lines = read(`scripts/${name}`).split('\n').filter((line) => /^\s*darwin-(arm64|x64)\) EXTRA=/.test(line))
    assert.strictEqual(lines.length, 2, name)
    for (const line of lines) assert.ok(line.includes(` -DCMAKE_OSX_DEPLOYMENT_TARGET=${MINIMUM} `), line.trim())
  }
})
