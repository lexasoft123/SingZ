'use strict'
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const { test } = require('node:test')
const unixOnly = { skip: process.platform === 'win32' ? 'Linux CEC fixture requires Unix fcntl' : false }
const fixture = path.join(__dirname, 'fixtures/box-cec-input-tests.py')
function run(args = []) {
  return spawnSync('python3', [fixture, ...args], {
    encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  })
}
test('kernel CEC follower honors adapter ownership, protocol filtering and shutdown without hardware', unixOnly, () => {
  const result = run()
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stderr, /Ran 46 tests/)
  assert.match(result.stdout, /50 cycles: helper live allocation growth=0 bytes; descriptors=1/)
  assert.match(result.stdout, /fake-kernel recovery latency: 199 ms/)
  assert.match(result.stdout, /real 200 ms poll, fake-kernel valid-address-to-key: [0-9.]+ ms/)
  assert.match(result.stdout, /multi-output discovery recovery: 200 ms/)
  assert.match(result.stdout, /50 multi-output cycles: helper live allocation growth=0 bytes; selected descriptors=1/)
})
test('foreign-initiator negative control is rejected by the behavior suite', unixOnly, () => {
  const result = run(['--negative-control'])
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /FAIL: test_frames_filter_foreign_and_malformed/)
})

test('telemetry removal negative control fails the real helper regression', unixOnly, () => {
  const result = run(['--negative-telemetry', '-k', 'bounded_prefilter'])
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /FAIL: test_bounded_prefilter_telemetry_and_topology/)
})

test('missing power-status reply negative control fails the real helper regression', unixOnly, () => {
  const result = run(['--negative-power-status', '-k', 'power_status_reply_is_solicited'])
  assert.equal(result.error, undefined)
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /FAIL: test_power_status_reply_is_solicited_exact_and_completion_is_authoritative/)
})
