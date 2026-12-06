'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { test } = require('node:test')

const cmake = readFileSync(resolve(__dirname, '../../CMakeLists.txt'), 'utf8')

test('scanned voice monitor leaf uses a checkout-independent include', () => {
  const leaf = cmake.match(/file\(WRITE "\$\{_monitor_source_leaf\}"\s*\n\s*"([^\n]*)"\)/)
  assert.ok(leaf, 'voice monitor RT leaf generation must exist')
  assert.match(leaf[1], /#include \\"native\/playback\/voice_monitor_source\.h\\"/)
  assert.doesNotMatch(leaf[1], /#include \\"\$\{/)
  assert.match(cmake, /target_include_directories\(singz_voice_monitor_source_rt PRIVATE "\$\{SINGZ_REPO_ROOT\}"\)/)
})
