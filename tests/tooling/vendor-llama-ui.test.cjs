// vendor-llama.sh must build llama-server WITHOUT llama.cpp's web-UI asset
// download. The producer fetches the pinned tag with `--depth 1`, so llama.cpp's
// commit-count build number is 1 and its UI step asks Hugging Face for UI
// version "b1", which does not exist; the fallback "latest" does not match the
// file list the pinned sources validate, and the build dies at configure/asset
// time. This runs the real producer script against fake git/cmake executables
// (no network, compiler, or checkout outside the fixture) and records exactly
// what it configures.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, rmSync, existsSync } = require('node:fs')
const { join, resolve, delimiter } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')

const repository = resolve(__dirname, '../..')
const target = process.platform + '-' + process.arch
const posixOnly = { skip: process.platform === 'win32' ? 'Producer fixtures use POSIX shell tools' : false }
const sha = 'a'.repeat(40)

// What llama.cpp's scripts/ui-assets.cmake leaves in <build>/tools/ui when it
// provisions assets (download, extract, npm staging, gzip, embed stamps).
const STALE_UI_STATE = [
  'dist/index.html', 'dist/bundle.js', 'dist.tar.gz', 'dist.tar.gz.sha256',
  '.ui-stamp', '.ui-embed.sha256', 'ui-src/package.json', 'ui-gzip/_gzip/index.html',
]
// Generator output that sits next to it and must NOT be deleted.
const UNRELATED = 'cmake_install.cmake'

function runProducer(t, { ref, mutate } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'singz-llama-ui-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const root = join(directory, 'checkout')
  mkdirSync(join(root, 'scripts'), { recursive: true })
  for (const file of ['engine-artifact.cjs', 'vendor-llama.sh', 'assert-portable-binary.sh'])
    copyFileSync(join(repository, 'scripts', file), join(root, 'scripts', file))
  // Portability is tested elsewhere; the fake engine is not a Mach-O.
  writeFileSync(join(root, 'scripts/assert-portable-binary.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  if (mutate) {
    const file = join(root, 'scripts/vendor-llama.sh')
    const before = readFileSync(file, 'utf8')
    const after = mutate(before)
    assert.notEqual(after, before, 'the negative-control mutation must change the producer')
    writeFileSync(file, after, { mode: 0o755 })
  }

  // A build tree an earlier (failed) run provisioned, as CI's cached .engines-src has.
  const uiDir = join(root, '.engines-src/llama.cpp', `build-${target}`, 'tools/ui')
  for (const name of [...STALE_UI_STATE, UNRELATED]) {
    mkdirSync(join(uiDir, name, '..'), { recursive: true })
    writeFileSync(join(uiDir, name), 'stale')
  }

  const bin = join(directory, 'tools')
  mkdirSync(bin)
  const log = join(directory, 'tools.log')
  writeFileSync(join(bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2)
require('node:fs').appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(['git', ...args]) + '\\n')
if (args.includes('rev-parse')) console.log(process.env.FIXTURE_COMMIT)
`, { mode: 0o755 })
  writeFileSync(join(bin, 'cmake'), `#!${process.execPath}
const fs = require('node:fs'); const path = require('node:path'); const args = process.argv.slice(2)
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(['cmake', ...args]) + '\\n')
if (args.includes('-B')) {
  const present = JSON.parse(process.env.FIXTURE_STALE).filter((f) => fs.existsSync(path.join(process.env.FIXTURE_UI_DIR, f)))
  fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify(['stale-ui-state-at-configure', ...present]) + '\\n')
  fs.mkdirSync(args[args.indexOf('-B') + 1], { recursive: true })
} else {
  const dir = args[args.indexOf('--build') + 1]
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'bin', args[args.indexOf('--target') + 1]), 'fixture llama-server')
}
`, { mode: 0o755 })

  const env = {
    ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, TMPDIR: directory,
    FIXTURE_LOG: log, FIXTURE_UI_DIR: uiDir, FIXTURE_STALE: JSON.stringify(STALE_UI_STATE),
    FIXTURE_COMMIT: /^[a-f0-9]{40}$/.test(ref || '') ? ref : sha,
    SINGZ_LLAMA_REF: ref || 'b11026',
  }
  delete env.SINGZ_NATIVE_JOBS
  delete env.HF_UI_VERSION
  delete env.HF_WEBUI_VERSION
  const result = spawnSync('bash', [join(root, 'scripts/vendor-llama.sh'), target], { env, encoding: 'utf8' })
  const commands = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : []
  return {
    result, commands, uiDir,
    configure: commands.find((c) => c[0] === 'cmake' && c.includes('-B')),
    staleAtConfigure: (commands.find((c) => c[0] === 'stale-ui-state-at-configure') || ['', 'not-configured']).slice(1),
  }
}

// The two checks that decide the bug. Each is also run against a producer with
// the fix removed, so a check that passes vacuously is caught.
function assertUiProvisioningDisabled(run) {
  assert.ok(run.configure, 'the producer never configured llama.cpp')
  assert.ok(run.configure.includes('-DLLAMA_BUILD_UI=OFF'), 'npm UI build is not disabled')
  assert.ok(run.configure.includes('-DLLAMA_USE_PREBUILT_UI=OFF'), 'the Hugging Face UI download is not disabled')
}
function assertStaleUiStateCleared(run) {
  assert.deepEqual(run.staleAtConfigure, [], 'downloaded UI state survived into the configure step')
}

test('llama-server is configured with no web-UI download, whatever the pin looks like', posixOnly, (t) => {
  // A b<N> tag, a commit SHA and a branch name: nothing may derive a UI version
  // from the pin, and the outcome cannot depend on its shape.
  for (const ref of ['b11026', sha, 'master']) {
    const run = runProducer(t, { ref })
    assert.equal(run.result.status, 0, `${ref}: ${run.result.stderr}`)
    assertUiProvisioningDisabled(run)
    const flat = run.commands.flat().join('\n')
    assert.doesNotMatch(flat, /HF_UI_VERSION|LLAMA_UI_HF_BUCKET|LLAMA_BUILD_NUMBER/, `${ref}: no UI version may be pinned or derived`)
    // The shallow fetch the build number comes from is still what the pin uses.
    assert.ok(run.commands.some((c) => c[0] === 'git' && c.includes('fetch') && c.includes('--depth') && c.at(-1) === ref), ref)
  }
})

test('a build tree provisioned by an earlier run loses its downloaded UI before configure', posixOnly, (t) => {
  const run = runProducer(t)
  assert.equal(run.result.status, 0, run.result.stderr)
  assertStaleUiStateCleared(run)
  assert.equal(existsSync(join(run.uiDir, UNRELATED)), true, 'only the UI provisioning outputs may be removed')
})

test('negative control: the old producer (no UI options, no cleanup) fails both checks', posixOnly, (t) => {
  const withoutOptions = runProducer(t, {
    mutate: (text) => text.replace(' -DLLAMA_BUILD_UI=OFF -DLLAMA_USE_PREBUILT_UI=OFF', ''),
  })
  assert.equal(withoutOptions.result.status, 0, withoutOptions.result.stderr)
  assert.throws(() => assertUiProvisioningDisabled(withoutOptions), /not disabled/)

  const withoutCleanup = runProducer(t, {
    mutate: (text) => text.replace(/^rm -rf "\$UI_BUILD\/dist"[\s\S]*?\.ui-embed\.sha256"\n/m, ''),
  })
  assert.equal(withoutCleanup.result.status, 0, withoutCleanup.result.stderr)
  assert.throws(() => assertStaleUiStateCleared(withoutCleanup), /survived into the configure step/)
  assert.ok(withoutCleanup.staleAtConfigure.includes('dist/index.html'))
})
