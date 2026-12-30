const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const source = path.resolve(__dirname, '../..')
const setupSource = process.env.SINGZ_TEST_SETUP_SCRIPT || path.join(source, 'scripts/worktree-setup.sh')
const shellTests = process.platform === 'win32' ? { skip: 'POSIX bootstrap requires bash and POSIX provisioning links' } : {}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'singz setup '))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const main = path.join(dir, 'main'), root = path.join(dir, 'feature'), bin = path.join(dir, 'bin')
  fs.mkdirSync(main); fs.mkdirSync(bin)
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(main, 'init', '-q'); git(main, 'config', 'user.name', 'Fixture'); git(main, 'config', 'user.email', 'fixture@example.invalid')
  fs.writeFileSync(path.join(main, '.gitignore'), 'vendor\nnode_modules\n')
  git(main, 'add', '.gitignore'); git(main, '-c', 'core.hooksPath=', 'commit', '-qm', 'fixture')
  // A tiny local-only zCore submodule exercises real Gitlink initialization
  // without contacting GitHub. The consumer metadata still names the public
  // URL; a scoped local insteadOf rule redirects this fixture to its bare repo.
  const moduleSource = path.join(dir, 'zcore-source'), moduleOrigin = path.join(dir, 'zcore-origin.git')
  fs.mkdirSync(moduleSource)
  git(moduleSource, 'init', '-q'); git(moduleSource, 'config', 'user.name', 'Fixture'); git(moduleSource, 'config', 'user.email', 'fixture@example.invalid')
  fs.writeFileSync(path.join(moduleSource, 'README.md'), 'fixture zCore submodule\n')
  git(moduleSource, 'add', 'README.md'); git(moduleSource, '-c', 'core.hooksPath=', 'commit', '-qm', 'zCore fixture')
  const moduleRevision = git(moduleSource, 'rev-parse', 'HEAD')
  execFileSync('git', ['clone', '--bare', '-q', moduleSource, moduleOrigin])
  fs.writeFileSync(path.join(main, '.gitmodules'), '[submodule "third_party/zcore"]\n\tpath = third_party/zcore\n\turl = https://github.com/lexasoft123/zCore.git\n')
  git(main, 'add', '.gitmodules')
  git(main, '-c', 'core.hooksPath=', 'commit', '-qm', 'declare zCore fixture')
  git(main, 'update-index', '--add', '--cacheinfo', `160000,${moduleRevision},third_party/zcore`)
  git(main, 'config', 'protocol.file.allow', 'always')
  git(main, 'config', `url.${pathToFileURL(moduleOrigin).href}.insteadOf`, 'https://github.com/lexasoft123/zCore.git')
  git(main, '-c', 'core.hooksPath=', 'commit', '-qm', 'pin zCore fixture')
  fs.appendFileSync(path.join(main, '.gitmodules'), '[submodule "third_party/loopz"]\n\tpath = third_party/loopz\n\turl = git@github.com:lexasoft123/LoopZ.git\n')
  git(main, 'add', '.gitmodules')
  git(main, 'update-index', '--add', '--cacheinfo', `160000,${moduleRevision},third_party/loopz`)
  git(main, 'config', `url.${pathToFileURL(moduleOrigin).href}.insteadOf`, 'git@github.com:lexasoft123/LoopZ.git')
  // Retain both URL mappings; git config without --add would replace the first.
  git(main, 'config', '--add', `url.${pathToFileURL(moduleOrigin).href}.insteadOf`, 'https://github.com/lexasoft123/zCore.git')
  git(main, '-c', 'core.hooksPath=', 'commit', '-qm', 'pin LoopZ fixture')
  git(main, 'worktree', 'add', '--detach', root)
  fs.mkdirSync(path.join(root, 'third_party'), { recursive: true })
  execFileSync('git', ['clone', '--no-checkout', '-q', moduleOrigin, path.join(root, 'third_party/zcore')])
  git(path.join(root, 'third_party/zcore'), 'checkout', '--detach', moduleRevision)
  execFileSync('git', ['clone', '--no-checkout', '-q', moduleOrigin, path.join(root, 'third_party/loopz')])
  git(path.join(root, 'third_party/loopz'), 'checkout', '--detach', moduleRevision)
  fs.mkdirSync(path.join(root, 'scripts')); fs.mkdirSync(path.join(root, '.githooks')); fs.mkdirSync(path.join(root, 'mobile/android'), { recursive: true })
  for (const name of ['with-native-build-lock.mjs', 'install-git-hooks.cjs', 'check-staged-review.cjs', 'verify-zcore-submodule.py'])
    fs.copyFileSync(path.join(source, 'scripts', name), path.join(root, 'scripts', name))
  for (const name of fs.readdirSync(path.join(source, '.githooks')))
    fs.copyFileSync(path.join(source, '.githooks', name), path.join(root, '.githooks', name))
  fs.copyFileSync(setupSource, path.join(root, 'scripts/worktree-setup.sh'))
  const writeScript = (file, text) => fs.writeFileSync(file, text, { mode: 0o755 })
  writeScript(path.join(root, 'scripts/analyze-source-hash.sh'), '#!/bin/sh\necho fixture-current-hash\n')
  // Setup materializes the patched GPUI crates; the fixture records the call instead.
  writeScript(path.join(root, 'scripts/gpui-vendor.py'), "import pathlib, sys\npathlib.Path(sys.argv[0]).with_name('gpui-vendor.ran').write_text('ran')\n")
  writeScript(path.join(root, 'scripts/vendor-analyze.sh'), `#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/vendor/$1"
cat > "$root/vendor/$1/singz-analyze" <<'ANALYZER'
#!/bin/sh
printf '%s\\n' '{"sourceHash":"fixture-current-hash"}'
ANALYZER
chmod +x "$root/vendor/$1/singz-analyze"
printf '%s\\n' fixture-current-hash > "$root/vendor/$1/singz-analyze.source-hash"
`)
  // Cache identity itself is covered by engine-artifact.test.cjs. This stub
  // isolates bootstrap's decision to share or discard a producer's verdict.
  for (const [engine, binary] of [['llama', 'llama-server'], ['crispasr', 'crispasr']])
    writeScript(path.join(root, `scripts/vendor-${engine}.sh`), `#!/bin/sh\n[ "$1" = --check-cache ] || exit 1\n[ -f "$3/vendor/$2/${binary}" ] && [ "$(cat "$3/vendor/$2/${binary}.receipt.json" 2>/dev/null)" = valid ]\n`)
  writeScript(path.join(root, 'scripts/check-capture-addon.cjs'), `#!/usr/bin/env node
if (require('fs').existsSync(process.env.ADDON_MATCH_FILE || '/nonexistent')) console.log('capture addon: matches this checkout')
`)
  writeScript(path.join(bin, 'npm'), `#!/bin/sh
set -eu
echo "$* jobs=\${SINGZ_NATIVE_JOBS:-}" >> "${path.join(dir, 'npm.log')}"
[ "$1" = run ] && [ -z "\${ADDON_FAIL:-}" ] && exit 0
[ "$1" = run ] && exit 1
mkdir -p node_modules/electron
printf '%s\\n' electron > node_modules/electron/path.txt
`)
  writeScript(path.join(bin, 'cmake'), '#!/bin/sh\nexit 0\n')
  writeScript(path.join(bin, 'uname'), '#!/bin/sh\necho Darwin\n')
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
  const run = (args, extra = {}) => spawnSync('/bin/bash', [path.join(root, 'scripts/worktree-setup.sh'), ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8' })
  return { main, root, bin, dir, git, env, run }
}
test('bootstrap rejects unsupported modes before modifying dependencies or Git config', shellTests, t => {
  const f = fixture(t), result = f.run(['--typo'])
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /Usage:/)
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules')), false)
  assert.equal(spawnSync('git', ['-C', f.root, 'config', '--get', 'core.hooksPath']).status, 1)
})
test('macOS mobile setup refuses missing CocoaPods before npm ci', shellTests, t => {
  const f = fixture(t), isolated = path.join(f.dir, 'no-pod-bin')
  fs.mkdirSync(isolated)
  for (const name of ['bash', 'dirname', 'git', 'node', 'head', 'sed', 'python3']) {
    const executable = execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim()
    fs.symlinkSync(executable, path.join(isolated, name))
  }
  for (const name of ['npm', 'cmake', 'uname']) fs.copyFileSync(path.join(f.bin, name), path.join(isolated, name))
  const result = f.run([], { PATH: isolated })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /CocoaPods is required/)
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules')), false)
})

test('bootstrap refuses and preserves a dirty zCore submodule before dependency setup', shellTests, t => {
  const f = fixture(t), child = path.join(f.root, 'third_party/zcore')
  fs.writeFileSync(path.join(child, 'README.md'), 'user edit\n')
  const result = f.run(['--desktop-only'])
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /has tracked, staged, or untracked changes/)
  assert.equal(fs.readFileSync(path.join(child, 'README.md'), 'utf8'), 'user edit\n')
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules')), false)
})

test('bootstrap refuses and preserves a dirty LoopZ submodule before dependency setup', shellTests, t => {
  const f = fixture(t), child = path.join(f.root, 'third_party/loopz')
  fs.writeFileSync(path.join(child, 'README.md'), 'user LoopZ edit\n')
  const result = f.run(['--desktop-only'])
  assert.equal(result.status, 1, result.stderr + result.stdout)
  assert.match(result.stderr, /third_party\/loopz has tracked, staged, or untracked changes/)
  assert.equal(fs.readFileSync(path.join(child, 'README.md'), 'utf8'), 'user LoopZ edit\n')
  assert.equal(fs.existsSync(path.join(f.root, 'node_modules')), false)
})

test('desktop setup locks npm, installs hooks, verifies local analyzer, and snapshots only valid engines', shellTests, t => {
  const f = fixture(t), target = `${process.platform}-${process.arch}`
  const mainVendor = path.join(f.main, 'vendor', target), localVendor = path.join(f.root, 'vendor', target)
  fs.mkdirSync(mainVendor, { recursive: true })
  fs.writeFileSync(path.join(mainVendor, 'llama-server'), 'main engine')
  fs.writeFileSync(path.join(mainVendor, 'llama-server.receipt.json'), 'valid')
  fs.writeFileSync(path.join(mainVendor, 'singz-analyze'), 'main analyzer must never run')
  fs.writeFileSync(path.join(mainVendor, 'unknown-engine'), 'unvalidated')
  fs.mkdirSync(path.join(f.main, 'vendor/packs'), { recursive: true })
  let result = f.run(['--desktop-only'])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(f.git(path.join(f.root, 'third_party/zcore'), 'rev-parse', 'HEAD'), f.git(f.root, 'ls-files', '--stage', 'third_party/zcore').split(' ')[1])
  assert.equal(f.git(path.join(f.root, 'third_party/zcore'), 'status', '--porcelain', '--untracked-files=all'), '')
  assert.match(result.stdout, /Mobile was not provisioned/)
  assert.equal(fs.readFileSync(path.join(f.root, 'scripts/gpui-vendor.ran'), 'utf8'), 'ran')
  assert.equal(f.git(f.root, 'config', '--get', 'core.hooksPath'), '.githooks')
  assert.equal(fs.lstatSync(path.join(localVendor, 'llama-server')).isSymbolicLink(), false)
  assert.equal(fs.lstatSync(path.join(localVendor, 'singz-analyze')).isSymbolicLink(), false)
  assert.equal(fs.existsSync(path.join(localVendor, 'unknown-engine')), false)
  assert.equal(fs.existsSync(path.join(f.root, 'vendor/packs')), false)
  assert.equal(fs.readFileSync(path.join(mainVendor, 'singz-analyze'), 'utf8'), 'main analyzer must never run')
  fs.writeFileSync(path.join(mainVendor, 'llama-server'), 'different main revision')
  assert.equal(fs.readFileSync(path.join(localVendor, 'llama-server'), 'utf8'), 'main engine')
  result = f.run(['--desktop-only'])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.readFileSync(path.join(localVendor, 'llama-server'), 'utf8'), 'main engine')
  fs.unlinkSync(path.join(localVendor, 'llama-server'))
  fs.symlinkSync(path.join(mainVendor, 'llama-server'), path.join(localVendor, 'llama-server'))
  fs.writeFileSync(path.join(mainVendor, 'llama-server.receipt.json'), 'invalid')
  result = f.run(['--desktop-only'])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.existsSync(path.join(localVendor, 'llama-server')), false)
  fs.symlinkSync(mainVendor, path.join(f.root, 'vendor/obsolete-target'))
  fs.rmSync(path.join(f.main, 'vendor'), { recursive: true })
  result = f.run(['--desktop-only'])
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(fs.existsSync(path.join(f.root, 'vendor/obsolete-target')), false)
})

test('setup builds the capture addon (<=4 jobs), reuses a matching one, and honours the opt-out', shellTests, t => {
  const f = fixture(t), log = path.join(f.dir, 'npm.log'), calls = () => fs.readFileSync(log, 'utf8').split('\n').filter(l => l.startsWith('run capture:addon'))
  let result = f.run(['--desktop-only'], { SINGZ_NATIVE_JOBS: '8' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.deepEqual(calls(), ['run capture:addon jobs=4'])
  assert.match(result.stdout, /capture addon verified/)
  const match = path.join(f.dir, 'match')
  fs.writeFileSync(match, '')
  result = f.run(['--desktop-only'], { ADDON_MATCH_FILE: match })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(calls().length, 1)
  assert.match(result.stdout, /already matches this checkout/)
  result = f.run(['--desktop-only'], { SINGZ_SETUP_SKIP_ADDON: '1' })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.equal(calls().length, 1)
  assert.match(result.stdout, /capture addon skipped/)
  result = f.run(['--desktop-only'], { ADDON_FAIL: '1' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /rerun: npm run capture:addon/)
})

test('macOS bootstrap finds node via the Darwin PATH fallbacks (nvm fixture) when PATH lacks it', shellTests, t => {
  const f = fixture(t), isolated = path.join(f.dir, 'min-bin'), nvm = path.join(f.dir, 'nvm/versions/node/v20.0.0/bin')
  fs.mkdirSync(isolated); fs.mkdirSync(nvm, { recursive: true })
  for (const name of ['bash', 'dirname', 'git', 'head', 'sed', 'python3', 'ls', 'sort', 'tail', 'grep', 'awk', 'find', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'env', 'cat', 'basename', 'diff', 'chmod', 'tr', 'wc', 'cut', 'printf']) {
    try { fs.symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim(), path.join(isolated, name)) } catch {}
  }
  for (const name of ['npm', 'cmake', 'uname']) fs.copyFileSync(path.join(f.bin, name), path.join(isolated, name))
  fs.symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v node'], { encoding: 'utf8' }).trim(), path.join(nvm, 'node'))
  const env = { PATH: isolated, HOME: f.dir, NVM_DIR: path.join(f.dir, 'nvm') }
  const result = f.run(['--desktop-only'], env)
  assert.equal(result.status, 0, result.stderr + result.stdout)
})

// The setup's iOS mirror check must skip every zCore source the sync leaves out
// on purpose, or a fresh checkout fails setup on a file that is correctly absent.
function syncSourceExclusions(text) {
  const filter = text.match(/copyTree\(join\(src, 'src'\)[\s\S]*?\n\s*!callbackDefinitions/)
  assert.ok(filter, 'sync-singzcore.js src filter must remain present')
  return [...filter[0].matchAll(/relative !== '([^']+)'/g)].map(match => `src/${match[1]}`)
}

function setupSourceExclusions(text) {
  const filter = text.match(/const sourceFile = [\s\S]*?!callbackDefinitions/)
  assert.ok(filter, 'worktree-setup.sh sourceFile filter must remain present')
  return new Set([...filter[0].matchAll(/relative !== "([^"]+)"/g)].map(match => match[1]))
}

test('setup iOS mirror check skips every zCore source the sync deliberately leaves out', () => {
  const sync = fs.readFileSync(path.join(source, 'mobile/scripts/sync-singzcore.js'), 'utf8').replace(/\r\n/g, '\n')
  const setup = fs.readFileSync(setupSource, 'utf8').replace(/\r\n/g, '\n')
  const excluded = syncSourceExclusions(sync)
  assert.ok(excluded.includes('src/device/audio_buffer_ledger.cpp'))
  const checked = setupSourceExclusions(setup)
  for (const relative of excluded) assert.ok(checked.has(relative), `setup must skip ${relative}`)
  // Negative control: the setup filter as it was before the ledger exclusion.
  const old = setupSourceExclusions(setup.replace('relative !== "src/device/audio_buffer_ledger.cpp" &&', ''))
  assert.ok(excluded.some(relative => !old.has(relative)))
})
