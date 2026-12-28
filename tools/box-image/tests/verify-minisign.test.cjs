const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const tools = path.resolve(__dirname, '..')

function run(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 10000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('verifies a real prehashed minisign signature and rejects all six controls', t => {
  const availability = spawnSync('minisign', ['-v'], { encoding: 'utf8' })
  if (availability.error?.code === 'ENOENT') {
    assert.notEqual(process.env.CI, 'true', 'minisign is required for verification tests in CI')
    t.skip('minisign is unavailable off CI')
    return
  }
  assert.ifError(availability.error)
  assert.equal(availability.status, 0, availability.stderr)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'box-minisign-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const version = '0.27.0-test1'
  const board = 'orangepi5plus'
  const archive = Buffer.from('archive content for signature and hash verification')
  const archiveName = `singz-box-app-${version}-${board}-arm64.tar.zst`
  const manifest = path.join(dir, 'singz-box-app.json')
  const pubkey = path.join(dir, 'test.pub')
  const seckey = path.join(dir, 'test.key')
  fs.writeFileSync(path.join(dir, archiveName), archive)
  fs.writeFileSync(manifest, JSON.stringify({
    schema: 1, kind: 'app', version, channel: 'dev', target: { arch: 'arm64', board },
    image: { name: `localhost/singz-box:${version}`, id: 'sha256:' + 'a'.repeat(64), sizeBytes: 500 },
    archive: { name: archiveName, format: 'oci-archive+zstd', sizeBytes: archive.length,
      sha256: createHash('sha256').update(archive).digest('hex') },
    requires: { hostLevel: 1 }, app: { contractMin: 1, contractMax: 2, stateSchema: 1 },
    source: { commit: 'b'.repeat(40), debName: `SingZ-Box-${version}-linux-arm64.deb`, debSha256: 'c'.repeat(64) },
    createdAt: '2026-12-23T00:00:00Z',
  }))
  // Debian/Ubuntu minisign 0.12 generates Ed25519 keys by default.
  const keyMode = /^minisign [2-9]\./.test(availability.stdout.trim()) ? ['-E'] : []
  run('minisign', ['-G', ...keyMode, '-W', '-p', pubkey, '-s', seckey])
  run('minisign', ['-S', '-s', seckey, '-m', manifest, '-t', `singz-box-update schema=1 kind=app version=${version}`])
  assert.match(run(path.join(tools, 'verify.sh'), ['--dir', dir, '--pubkey', pubkey, '--board', board]), /^Verified /)
  assert.deepEqual(run(path.join(tools, 'verify-negative.sh'), [dir, pubkey, seckey]).trim().split('\n'), [
    'manifest-byte: refused with signature-invalid',
    'different-key: refused with signature-invalid',
    'legacy-signature: refused with signature-invalid',
    'trusted-comment: refused with signature-invalid',
    'wrong-board: refused with wrong-target',
    'archive-byte: refused with archive-hash',
  ])
})
